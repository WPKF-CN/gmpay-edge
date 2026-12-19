import { DomainError } from "#/lib/domain-error";
import type { ReadDatabase } from "#/server/read-replica";

const TASK_LEASE_MS = 30 * 60_000;
export const FAILURE_BACKOFF_BASE_MS = 60_000;
export const FAILURE_BACKOFF_MAX_MS = 60 * 60_000;
export const FAILURE_AUDIT_INTERVAL_MS = 60 * 60_000;
const DAY_MS = 86_400_000;

export class OperationTaskAlreadyRunningError extends DomainError {
	constructor(
		readonly task: string,
		readonly attemptId: string,
		readonly activeRunId: string | null,
	) {
		super("already_running", 409, "This operation task is already running");
		this.name = "OperationTaskAlreadyRunningError";
	}
}

type TaskTrigger = "manual" | "scheduled";

type TrackedTaskInput = {
	task: string;
	trigger: TaskTrigger;
	schedule?: string | null;
	now?: number;
	invocationId?: string;
};

type ClaimedTask = {
	last_invocation_id: string;
	last_audit_at: number | null;
	last_audit_error_code: string | null;
	consecutive_failures: number;
};

type TaskStateSnapshot = {
	next_due_at: number;
	lease_until: number | null;
	last_invocation_id: string | null;
};

type TaskExecutionOptions = TrackedTaskInput & {
	durableInvocationId: string;
	respectSchedule: boolean;
	successIntervalMs: number;
};

/**
 * Failures back off 1, 2, 4, 8, 16, 32 and then 60 minutes so an exhausted
 * downstream budget cannot turn into one retry per cron tick.
 */
export function taskFailureBackoffMs(consecutiveFailures: number) {
	const exponent = Math.max(0, Math.min(consecutiveFailures - 1, 6));
	return Math.min(
		FAILURE_BACKOFF_MAX_MS,
		FAILURE_BACKOFF_BASE_MS * 2 ** exponent,
	);
}

/**
 * Manual task execution. It ignores the scheduled backoff window but still
 * refuses to overlap an active lease for the same task.
 */
export async function runTrackedTask<T>(
	db: D1Database,
	input: TrackedTaskInput,
	run: () => Promise<T>,
): Promise<T> {
	const outcome = await executeTask(
		db,
		{
			...input,
			durableInvocationId: crypto.randomUUID(),
			respectSchedule: false,
			successIntervalMs: 0,
		},
		run,
	);
	if (!outcome.ran) {
		throw new OperationTaskAlreadyRunningError(
			input.task,
			crypto.randomUUID(),
			outcome.reason === "running" ? outcome.activeRunId : null,
		);
	}
	return outcome.result;
}

export type ScheduledTaskOutcome<T> =
	| { ran: true; result: T }
	| { ran: false; reason: "not_due" | "running"; activeRunId?: string | null };

/**
 * Scheduled task execution. A task that is inside its failure backoff window
 * returns without writing, which keeps idle cron ticks at zero D1 writes.
 */
export async function runScheduledTask<T>(
	db: D1Database,
	input: Omit<TrackedTaskInput, "trigger"> & { successIntervalMs: number },
	run: () => Promise<T>,
): Promise<ScheduledTaskOutcome<T>> {
	const outcome = await executeTask(
		db,
		{
			...input,
			trigger: "scheduled",
			durableInvocationId: crypto.randomUUID(),
			respectSchedule: true,
		},
		run,
	);
	if (!outcome.ran && outcome.reason === "running") {
		logTaskRun({
			event: "operation_task_skipped",
			task: input.task,
			trigger: "scheduled",
			invocationId: input.invocationId ?? null,
			startedAt: input.now ?? Date.now(),
			status: "skipped",
			errorCode: "already_running",
			activeRunId: outcome.activeRunId ?? null,
		});
	}
	return outcome;
}

type ExecutionOutcome<T> =
	| { ran: true; result: T }
	| { ran: false; reason: "not_due" }
	| { ran: false; reason: "running"; activeRunId: string | null };

async function executeTask<T>(
	db: D1Database,
	input: TaskExecutionOptions,
	run: () => Promise<T>,
): Promise<ExecutionOutcome<T>> {
	const startedAt = input.now ?? Date.now();
	const leaseUntil = startedAt + TASK_LEASE_MS;
	const dayKey = Math.floor(startedAt / DAY_MS);
	const manualFlag = input.respectSchedule ? 0 : 1;
	const claimed = await db
		.prepare(
			`INSERT INTO scheduler_task_state
			 (task, next_due_at, lease_until, last_invocation_id, last_trigger,
			  last_status, last_started_at, day_key, succeeded_today, failed_today)
			 VALUES (?, 0, ?, ?, ?, 'running', ?, ?, 0, 0)
			 ON CONFLICT(task) DO UPDATE SET
				lease_until = excluded.lease_until,
				last_invocation_id = excluded.last_invocation_id,
				last_trigger = excluded.last_trigger,
				last_status = 'running',
				last_started_at = excluded.last_started_at,
				day_key = excluded.day_key,
				succeeded_today = CASE
				 WHEN scheduler_task_state.day_key = excluded.day_key
				 THEN scheduler_task_state.succeeded_today ELSE 0 END,
				failed_today = CASE
				 WHEN scheduler_task_state.day_key = excluded.day_key
				 THEN scheduler_task_state.failed_today ELSE 0 END
			 WHERE (scheduler_task_state.lease_until IS NULL
			        OR scheduler_task_state.lease_until <= ?)
			   AND (? = 1 OR scheduler_task_state.next_due_at <= ?)
			 RETURNING last_invocation_id, last_audit_at,
			           last_audit_error_code, consecutive_failures`,
		)
		.bind(
			input.task,
			leaseUntil,
			input.durableInvocationId,
			input.trigger,
			startedAt,
			dayKey,
			startedAt,
			manualFlag,
			startedAt,
		)
		.first<ClaimedTask>();

	if (!claimed) {
		const current = await db
			.prepare(
				`SELECT next_due_at, lease_until, last_invocation_id
				 FROM scheduler_task_state WHERE task = ? LIMIT 1`,
			)
			.bind(input.task)
			.first<TaskStateSnapshot>();
		if (
			current?.lease_until !== null &&
			current?.lease_until !== undefined &&
			current.lease_until > startedAt
		) {
			return {
				ran: false,
				reason: "running",
				activeRunId: current.last_invocation_id,
			};
		}
		return { ran: false, reason: "not_due" };
	}

	logTaskRun({
		event: "operation_task_started",
		taskRunId: input.durableInvocationId,
		task: input.task,
		trigger: input.trigger,
		invocationId: input.invocationId ?? null,
		startedAt,
		status: "running",
	});

	try {
		const result = await run();
		const completedAt = Date.now();
		const durationMs = Math.max(0, completedAt - startedAt);
		const nextDueAt =
			input.trigger === "manual"
				? completedAt
				: startedAt + Math.max(0, input.successIntervalMs);
		await db
			.prepare(
				`UPDATE scheduler_task_state
				 SET lease_until = NULL,
				     last_status = 'succeeded',
				     last_error_code = NULL,
				     last_completed_at = ?,
				     last_duration_ms = ?,
				     consecutive_failures = 0,
				     succeeded_today = succeeded_today + 1,
				     next_due_at = ?
				 WHERE task = ? AND last_invocation_id = ?
				   AND last_status = 'running'`,
			)
			.bind(
				completedAt,
				durationMs,
				nextDueAt,
				input.task,
				input.durableInvocationId,
			)
			.run();
		logTaskRun({
			event: "operation_task_completed",
			taskRunId: input.durableInvocationId,
			task: input.task,
			trigger: input.trigger,
			invocationId: input.invocationId ?? null,
			startedAt,
			completedAt,
			durationMs,
			status: "succeeded",
			nextDueAt,
		});
		return { ran: true, result };
	} catch (error) {
		const completedAt = Date.now();
		const durationMs = Math.max(0, completedAt - startedAt);
		const errorCode = taskErrorCode(error);
		const consecutiveFailures = claimed.consecutive_failures + 1;
		const backoffMs = taskFailureBackoffMs(consecutiveFailures);
		const nextDueAt = startedAt + backoffMs;
		const lastAuditAt = claimed.last_audit_at ?? null;
		const shouldAudit =
			input.trigger === "scheduled" &&
			(lastAuditAt === null ||
				completedAt - lastAuditAt >= FAILURE_AUDIT_INTERVAL_MS ||
				claimed.last_audit_error_code !== errorCode);
		await db
			.prepare(
				`UPDATE scheduler_task_state
				 SET lease_until = NULL,
				     last_status = 'failed',
				     last_error_code = ?,
				     last_completed_at = ?,
				     last_duration_ms = ?,
				     consecutive_failures = ?,
				     failed_today = failed_today + 1,
				     next_due_at = ?,
				     last_audit_at = CASE WHEN ? = 1 THEN ? ELSE last_audit_at END,
				     last_audit_error_code = CASE WHEN ? = 1 THEN ?
				       ELSE last_audit_error_code END
				 WHERE task = ? AND last_invocation_id = ?
				   AND last_status = 'running'`,
			)
			.bind(
				errorCode,
				completedAt,
				durationMs,
				consecutiveFailures,
				nextDueAt,
				shouldAudit ? 1 : 0,
				completedAt,
				shouldAudit ? 1 : 0,
				errorCode,
				input.task,
				input.durableInvocationId,
			)
			.run();
		if (shouldAudit) {
			await db
				.prepare(
					`INSERT INTO audit_logs
					 (id, action, target_type, target_id, after, created_at)
					 VALUES (?, 'maintenance.task_failed', 'cron', NULL, ?, ?)`,
				)
				.bind(
					crypto.randomUUID(),
					JSON.stringify({
						invocationId: input.invocationId ?? null,
						task: input.task,
						errorCode,
						consecutiveFailures,
						nextDueAt,
					}),
					completedAt,
				)
				.run();
		}
		logTaskRun({
			event: "operation_task_completed",
			taskRunId: input.durableInvocationId,
			task: input.task,
			trigger: input.trigger,
			invocationId: input.invocationId ?? null,
			startedAt,
			completedAt,
			durationMs,
			status: "failed",
			errorCode,
			consecutiveFailures,
			nextDueAt,
		});
		throw error;
	}
}

export type LatestOperationTaskRun = {
	id: string | null;
	task: string;
	trigger: TaskTrigger | null;
	schedule: string | null;
	status: "idle" | "running" | "succeeded" | "failed";
	started_at: number | null;
	completed_at: number | null;
	duration_ms: number | null;
	error_code: string | null;
	next_due_at: number | null;
};

/**
 * Reads the single state row per requested task; no history table is scanned.
 */
export async function loadLatestOperationTaskRuns(
	db: ReadDatabase,
	tasks: readonly string[],
) {
	const rows = await db
		.prepare(
			`SELECT task,
			        COALESCE(last_invocation_id, task) AS id,
			        last_trigger AS trigger,
			        NULL AS schedule,
			        last_status AS status,
			        last_started_at AS started_at,
			        last_completed_at AS completed_at,
			        last_duration_ms AS duration_ms,
			        last_error_code AS error_code,
			        next_due_at
			 FROM scheduler_task_state
			 WHERE task IN (SELECT value FROM json_each(?))
			   AND last_status <> 'idle'
			 ORDER BY task`,
		)
		.bind(JSON.stringify(tasks))
		.all<LatestOperationTaskRun>();
	return rows.results;
}

function logTaskRun(event: Record<string, unknown>) {
	console.info(JSON.stringify(event));
}

function taskErrorCode(error: unknown) {
	if (error instanceof OperationTaskAlreadyRunningError) return error.code;
	if (error instanceof Error && error.name === "TimeoutError") return "timeout";
	if (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		typeof error.code === "string"
	)
		return error.code;
	return "task_failed";
}
