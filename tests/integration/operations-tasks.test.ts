import { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	type OperationsTask,
	runOperationsTask,
} from "#/features/operations/server/run-task";
import {
	loadLatestOperationTaskRuns,
	runTrackedTask,
} from "#/features/operations/server/task-runs";
import { applyMigrations } from "./migrations";

describe("manual operations tasks", () => {
	let miniflare: Miniflare;
	let db: D1Database;

	beforeAll(async () => {
		miniflare = new Miniflare({
			modules: true,
			script: "export default { fetch() { return new Response('ok') } }",
			d1Databases: { DB: "gmpay-edge-operations-tasks" },
		});
		db = await miniflare.getD1Database("DB");
		await applyMigrations(db);
		await db
			.prepare(
				"INSERT INTO users (id, name, email, email_verified, enabled, created_at, updated_at) VALUES ('actor', 'Root', 'root@example.com', 1, 1, 1, 1)",
			)
			.run();
	});

	afterAll(async () => miniflare.dispose());

	it("routes only the selected bounded task and audits its structured result", async () => {
		const expire = vi.fn().mockResolvedValue(2);
		const recoverWebhooks = vi.fn().mockResolvedValue({ queued: 3, failed: 0 });
		const refreshRpc = vi
			.fn()
			.mockResolvedValue({ checked: 4, healthy: 3, unhealthy: 1 });
		const refreshRates = vi.fn().mockResolvedValue({
			configured: 5,
			updated: 5,
			failed: 0,
			failures: [],
		});
		const reconcilePaymentDefaults = vi.fn().mockResolvedValue({
			rails: 0,
			assets: 1,
			connections: 1,
			exchangeRates: 1,
			rateSyncSettings: 2,
		});
		const dependencies = {
			expire,
			recoverWebhooks,
			refreshRpc,
			refreshRates,
			reconcilePaymentDefaults,
		};
		const queue = { send: vi.fn() } as unknown as Queue;
		const env = { DB: db, WEBHOOK_QUEUE: queue } as Env;
		const expectations: Array<{
			task: OperationsTask;
			result: Record<string, unknown>;
		}> = [
			{ task: "order_expiration", result: { expired: 2 } },
			{ task: "webhook_outbox", result: { queued: 3, failed: 0 } },
			{
				task: "rpc_health",
				result: { checked: 4, healthy: 3, unhealthy: 1 },
			},
			{
				task: "crypto_rate_sync",
				result: { configured: 5, updated: 5, failed: 0, failures: [] },
			},
			{
				task: "fiat_rate_sync",
				result: { configured: 5, updated: 5, failed: 0, failures: [] },
			},
			{
				task: "payment_defaults",
				result: {
					rails: 0,
					assets: 1,
					connections: 1,
					exchangeRates: 1,
					rateSyncSettings: 2,
				},
			},
		];
		for (const [index, expectation] of expectations.entries()) {
			await expect(
				runOperationsTask(
					env,
					{
						task: expectation.task,
						actorUserId: "actor",
						requestId: `request-${expectation.task}`,
						ipAddress: "203.0.113.70",
						now: 100 + index,
					},
					dependencies,
				),
			).resolves.toMatchObject({
				task: expectation.task,
				result: expectation.result,
			});
		}
		expect(expire).toHaveBeenCalledOnce();
		expect(recoverWebhooks).toHaveBeenCalledOnce();
		expect(refreshRpc).toHaveBeenCalledOnce();
		expect(refreshRates).toHaveBeenCalledTimes(2);
		expect(refreshRates.mock.calls.map((call) => call[3]?.category)).toEqual([
			"crypto",
			"fiat",
		]);
		expect(reconcilePaymentDefaults).toHaveBeenCalledOnce();

		const audits = await db
			.prepare(
				"SELECT target_id, request_id, ip_address, after FROM audit_logs WHERE action = 'operations.task_run' ORDER BY created_at",
			)
			.all<{
				target_id: string;
				request_id: string;
				ip_address: string;
				after: string;
			}>();
		expect(audits.results).toHaveLength(6);
		expect(audits.results.map((row) => row.target_id)).toEqual(
			expectations.map(({ task }) => task),
		);
		expect(audits.results[3]).toMatchObject({
			request_id: "request-crypto_rate_sync",
			ip_address: "203.0.113.70",
		});
		expect(JSON.parse(audits.results[3]?.after ?? "null")).toEqual(
			expectations[3]?.result,
		);
	});

	it("requires the queue binding before attempting outbox recovery", async () => {
		const recoverWebhooks = vi.fn();
		await expect(
			runOperationsTask(
				{ DB: db } as Env,
				{
					task: "webhook_outbox",
					actorUserId: "actor",
				},
				{
					expire: vi.fn(),
					recoverWebhooks,
					refreshRpc: vi.fn(),
					refreshRates: vi.fn(),
					reconcilePaymentDefaults: vi.fn(),
				},
			),
		).rejects.toThrow("Webhook Queue binding is unavailable");
		expect(recoverWebhooks).not.toHaveBeenCalled();
	});

	it("marks partial outbox enqueue failure as a failed operation", async () => {
		await expect(
			runOperationsTask(
				{ DB: db, WEBHOOK_QUEUE: { send: vi.fn() } } as unknown as Env,
				{ task: "webhook_outbox", actorUserId: "actor" },
				{
					expire: vi.fn(),
					recoverWebhooks: vi.fn().mockResolvedValue({ queued: 2, failed: 1 }),
					refreshRpc: vi.fn(),
					refreshRates: vi.fn(),
					reconcilePaymentDefaults: vi.fn(),
				},
			),
		).rejects.toMatchObject({ code: "queue_enqueue_failed" });
		const run = await db
			.prepare(
				"SELECT last_status AS status, last_error_code AS error_code FROM scheduler_task_state WHERE task = 'webhook_outbox' LIMIT 1",
			)
			.first<{ status: string; error_code: string | null }>();
		expect(run).toEqual({
			status: "failed",
			error_code: "queue_enqueue_failed",
		});
	});

	it("does not record a successful task audit when the task fails", async () => {
		const before = await auditCount(db);
		await expect(
			runOperationsTask(
				{ DB: db } as Env,
				{ task: "rpc_health", actorUserId: "actor" },
				{
					expire: vi.fn(),
					recoverWebhooks: vi.fn(),
					refreshRpc: vi.fn().mockRejectedValue(new Error("RPC task failed")),
					refreshRates: vi.fn(),
					reconcilePaymentDefaults: vi.fn(),
				},
			),
		).rejects.toThrow("RPC task failed");
		await expect(auditCount(db)).resolves.toBe(before);
		const failed = await db
			.prepare(
				"SELECT after FROM audit_logs WHERE action = 'operations.task_failed' AND target_id = 'rpc_health' ORDER BY created_at DESC LIMIT 1",
			)
			.first<{ after: string }>();
		expect(JSON.parse(failed?.after ?? "null")).toEqual({ code: "task_error" });
		expect(failed?.after).not.toContain("RPC task failed");
	});

	it("rejects a concurrent run of the same task until the active run finishes", async () => {
		let release: (() => void) | undefined;
		let entered: (() => void) | undefined;
		const active = new Promise<void>((resolve) => {
			release = resolve;
		});
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const first = runTrackedTask(
			db,
			{ task: "concurrency-test", trigger: "manual", now: 10_000 },
			async () => {
				entered?.();
				await active;
				return { ok: true };
			},
		);
		await started;
		await expect(
			runTrackedTask(
				db,
				{ task: "concurrency-test", trigger: "manual", now: 10_001 },
				async () => ({ duplicate: true }),
			),
		).rejects.toMatchObject({
			name: "OperationTaskAlreadyRunningError",
			code: "already_running",
			task: "concurrency-test",
			activeRunId: expect.any(String),
		});
		release?.();
		await expect(first).resolves.toEqual({ ok: true });
		const run = await db
			.prepare(
				`SELECT last_status AS status, succeeded_today, failed_today
				 FROM scheduler_task_state WHERE task = 'concurrency-test' LIMIT 1`,
			)
			.first<{
				status: string;
				succeeded_today: number;
				failed_today: number;
			}>();
		expect(run).toEqual({
			status: "succeeded",
			succeeded_today: 1,
			failed_today: 0,
		});
	});

	it("replaces an expired task lease in one state-row update", async () => {
		const now = Date.now();
		const staleStartedAt = now - 30 * 60_000 - 1;
		await db
			.prepare(
				`INSERT INTO scheduler_task_state
				 (task, next_due_at, lease_until, last_invocation_id, last_trigger,
				  last_status, last_started_at, consecutive_failures)
				 VALUES ('stale-lease-test', 0, ?, 'stale-run', 'scheduled',
				         'running', ?, 3)
				 ON CONFLICT(task) DO UPDATE SET
				  lease_until = excluded.lease_until,
				  last_invocation_id = excluded.last_invocation_id,
				  last_status = 'running',
				  last_started_at = excluded.last_started_at,
				  consecutive_failures = 3`,
			)
			.bind(staleStartedAt + 30 * 60_000, staleStartedAt)
			.run();

		await expect(
			runTrackedTask(
				db,
				{ task: "stale-lease-test", trigger: "scheduled", now },
				async () => ({ recovered: true }),
			),
		).resolves.toEqual({ recovered: true });

		const run = await db
			.prepare(
				`SELECT last_invocation_id, last_status, consecutive_failures,
				        succeeded_today
				 FROM scheduler_task_state WHERE task = 'stale-lease-test'`,
			)
			.first<{
				last_invocation_id: string;
				last_status: string;
				consecutive_failures: number;
				succeeded_today: number;
			}>();
		expect(run).toMatchObject({
			last_status: "succeeded",
			consecutive_failures: 0,
			succeeded_today: 1,
		});
		expect(run?.last_invocation_id).not.toBe("stale-run");
	});

	it("reads one state row per requested task", async () => {
		const base = 5_000_000_000_000;
		await db.batch([
			db
				.prepare(
					`INSERT INTO scheduler_task_state
					 (task, next_due_at, last_invocation_id, last_trigger, last_status,
					  last_started_at, last_completed_at, last_duration_ms, last_error_code)
					 VALUES ('latest-task-a', ?, 'latest-a-new', 'manual', 'failed', ?, ?, 2, 'task_failed'),
					        ('latest-task-b', ?, 'latest-b', 'scheduled', 'running', ?, NULL, NULL, NULL)`,
				)
				.bind(base, base + 10, base + 12, base, base + 20),
		]);

		const runs = await loadLatestOperationTaskRuns(db, [
			"latest-task-a",
			"latest-task-b",
			"latest-task-missing",
		]);
		expect(runs.map(({ id, task, status }) => ({ id, task, status }))).toEqual([
			{ id: "latest-a-new", task: "latest-task-a", status: "failed" },
			{ id: "latest-b", task: "latest-task-b", status: "running" },
		]);
	});

	it("emits bounded structured task lifecycle records", async () => {
		const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
		let records: Array<Record<string, unknown>> = [];
		try {
			await runTrackedTask(
				db,
				{ task: "structured-log-test", trigger: "manual" },
				async () => ({ secret: "result-is-not-logged" }),
			);
		} finally {
			records = info.mock.calls.map(([value]) => JSON.parse(String(value)));
			info.mockRestore();
		}
		expect(records).toEqual([
			expect.objectContaining({
				event: "operation_task_started",
				taskRunId: expect.any(String),
				task: "structured-log-test",
				status: "running",
			}),
			expect.objectContaining({
				event: "operation_task_completed",
				taskRunId: expect.any(String),
				task: "structured-log-test",
				status: "succeeded",
				durationMs: expect.any(Number),
			}),
		]);
		expect(JSON.stringify(records)).not.toContain("result-is-not-logged");
	});
});

async function auditCount(db: D1Database) {
	return (
		await db
			.prepare(
				"SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'operations.task_run'",
			)
			.first<{ count: number }>()
	)?.count;
}
