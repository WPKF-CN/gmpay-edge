import { Miniflare } from "miniflare";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { RETENTION_INTERVAL_MS } from "#/features/operations/schedule";
import {
	FAILURE_BACKOFF_MAX_MS,
	taskFailureBackoffMs,
} from "#/features/operations/server/task-runs";
import { runMaintenance } from "#/server/scheduled";
import { applyMigrations } from "./migrations";

/** The next tick that falls on a retention minute, strictly after `now`. */
function nextRetentionMinute(now: number) {
	return (Math.floor(now / RETENTION_INTERVAL_MS) + 1) * RETENTION_INTERVAL_MS;
}

describe("scheduled maintenance isolation", () => {
	let miniflare: Miniflare;
	let db: D1Database;

	beforeAll(async () => {
		miniflare = new Miniflare({
			modules: true,
			script: "export default { fetch() { return new Response('ok') } }",
			d1Databases: { DB: "gmpay-edge-maintenance-isolation" },
		});
		db = await miniflare.getD1Database("DB");
		await applyMigrations(db);
	});

	beforeEach(async () => {
		await db
			.prepare(
				`UPDATE scheduler_task_state
				 SET next_due_at = 0, lease_until = NULL, last_invocation_id = NULL,
				     last_trigger = NULL, last_status = 'idle', last_error_code = NULL,
				     last_started_at = NULL, last_completed_at = NULL,
				     last_duration_ms = NULL, consecutive_failures = 0,
				     day_key = 0, succeeded_today = 0, failed_today = 0,
				     last_audit_at = NULL, last_audit_error_code = NULL`,
			)
			.run();
		await db
			.prepare("DELETE FROM audit_logs WHERE action LIKE 'maintenance.%'")
			.run();
	});

	afterAll(async () => miniflare.dispose());

	it("performs zero task writes and invokes nothing when no work is due", async () => {
		const expire = vi.fn();
		const recoverWebhooks = vi.fn();
		await runMaintenance(
			{ DB: db } as unknown as Env,
			"* * * * *",
			{
				expire,
				recoverWebhooks,
				loadDueWork: forcedDueWork(),
			},
			Date.now(),
		);
		expect(expire).not.toHaveBeenCalled();
		expect(recoverWebhooks).not.toHaveBeenCalled();
		const touched = await db
			.prepare(
				`SELECT COUNT(*) AS count FROM scheduler_task_state
				 WHERE last_invocation_id IS NOT NULL OR succeeded_today <> 0
				    OR failed_today <> 0`,
			)
			.first<{ count: number }>();
		expect(touched?.count).toBe(0);
		const audits = await db
			.prepare(
				"SELECT COUNT(*) AS count FROM audit_logs WHERE action LIKE 'maintenance.%'",
			)
			.first<{ count: number }>();
		expect(audits?.count).toBe(0);
	});

	it("runs rate sync and RPC health inline without spending Queue operations", async () => {
		const now = 1_800_000_000_000;
		const refreshRateCategory = vi.fn().mockResolvedValue({
			configured: 2,
			updated: 2,
			failed: 0,
			failures: [],
		});
		const refreshRpcHealth = vi.fn().mockResolvedValue({
			checked: 1,
			healthy: 1,
			unhealthy: 0,
		});
		const sendBatch = vi.fn();
		await runMaintenance(
			{
				DB: db,
				PAYMENT_QUEUE: { sendBatch },
			} as unknown as Env,
			"* * * * *",
			{
				expire: vi.fn(),
				recoverWebhooks: vi.fn(),
				refreshRateCategory,
				refreshRpcHealth,
				loadDueWork: forcedDueWork({
					cryptoRateSync: true,
					rpcHealth: true,
				}),
			},
			now,
		);
		expect(sendBatch).not.toHaveBeenCalled();
		expect(refreshRateCategory).toHaveBeenCalledOnce();
		expect(refreshRateCategory.mock.calls[0]?.[1]).toBe("crypto");
		expect(refreshRpcHealth).toHaveBeenCalledOnce();
		const rows = await db
			.prepare(
				`SELECT task, last_status, next_due_at, succeeded_today
				 FROM scheduler_task_state
				 WHERE task IN ('crypto_rate_sync', 'rpc_health')
				 ORDER BY task`,
			)
			.all<{
				task: string;
				last_status: string;
				next_due_at: number;
				succeeded_today: number;
			}>();
		expect(rows.results).toEqual([
			{
				task: "crypto_rate_sync",
				last_status: "succeeded",
				next_due_at: now + 3_600_000,
				succeeded_today: 1,
			},
			{
				task: "rpc_health",
				last_status: "succeeded",
				next_due_at: now + 900_000,
				succeeded_today: 1,
			},
		]);
	});

	it("backs off failures exponentially and suppresses repeat audits for an hour", async () => {
		const now = Date.now();
		const recoverWebhooks = vi.fn().mockRejectedValue(new Error("queue down"));
		const env = { DB: db } as unknown as Env;
		const dependencies = {
			expire: vi.fn(),
			recoverWebhooks,
			loadDueWork: forcedDueWork({ webhookOutbox: true }),
		};

		await runMaintenance(env, "* * * * *", dependencies, now);
		await expect(stateRow(db, "webhook_outbox")).resolves.toMatchObject({
			last_status: "failed",
			last_error_code: "task_failed",
			consecutive_failures: 1,
			next_due_at: now + 60_000,
			failed_today: 1,
		});
		await expect(maintenanceAuditCount(db)).resolves.toBe(1);

		await runMaintenance(env, "* * * * *", dependencies, now + 1_000);
		await runMaintenance(env, "* * * * *", dependencies, now + 59_999);
		expect(recoverWebhooks).toHaveBeenCalledOnce();

		await runMaintenance(env, "* * * * *", dependencies, now + 60_000);
		expect(recoverWebhooks).toHaveBeenCalledTimes(2);
		await expect(stateRow(db, "webhook_outbox")).resolves.toMatchObject({
			consecutive_failures: 2,
			next_due_at: now + 60_000 + 120_000,
			failed_today: 2,
		});
		// The same failure inside one hour does not append another audit row.
		await expect(maintenanceAuditCount(db)).resolves.toBe(1);

		await runMaintenance(env, "* * * * *", dependencies, now + 180_000);
		expect(recoverWebhooks).toHaveBeenCalledTimes(3);
		await expect(stateRow(db, "webhook_outbox")).resolves.toMatchObject({
			consecutive_failures: 3,
			next_due_at: now + 180_000 + 240_000,
		});
		await expect(maintenanceAuditCount(db)).resolves.toBe(1);

		// After the suppression window a fresh audit is emitted once.
		await db
			.prepare(
				`UPDATE scheduler_task_state
				 SET next_due_at = 0, last_audit_at = ?
				 WHERE task = 'webhook_outbox'`,
			)
			.bind(now - 3_600_001)
			.run();
		await runMaintenance(env, "* * * * *", dependencies, now + 420_000);
		await expect(maintenanceAuditCount(db)).resolves.toBe(2);

		expect(taskFailureBackoffMs(1)).toBe(60_000);
		expect(taskFailureBackoffMs(2)).toBe(120_000);
		expect(taskFailureBackoffMs(7)).toBe(FAILURE_BACKOFF_MAX_MS);
		expect(taskFailureBackoffMs(99)).toBe(FAILURE_BACKOFF_MAX_MS);
	});

	it("continues cleanup and other tasks when one task fails", async () => {
		const expire = vi.fn().mockResolvedValue(0);
		const recoverWebhooks = vi.fn().mockRejectedValue(new Error("queue down"));
		await runMaintenance(
			{ DB: db } as unknown as Env,
			"*/1 * * * *",
			{
				expire,
				recoverWebhooks,
				loadDueWork: forcedDueWork({
					orderExpiration: true,
					webhookOutbox: true,
				}),
			},
			Date.now(),
		);
		expect(expire).toHaveBeenCalledOnce();
		expect(recoverWebhooks).toHaveBeenCalledOnce();
		await expect(stateRow(db, "order_expiration")).resolves.toMatchObject({
			last_status: "succeeded",
			succeeded_today: 1,
		});
		const audit = await db
			.prepare(
				"SELECT after FROM audit_logs WHERE action = 'maintenance.task_failed' AND json_extract(after, '$.task') = 'webhook_outbox' ORDER BY created_at DESC LIMIT 1",
			)
			.first<{ after: string }>();
		expect(JSON.parse(audit?.after ?? "{}")).toEqual({
			invocationId: expect.any(String),
			task: "webhook_outbox",
			errorCode: "task_failed",
			consecutiveFailures: 1,
			nextDueAt: expect.any(Number),
		});
		expect(audit?.after).not.toContain("queue down");
	});

	it("reports a missing payment Queue binding and backs the scan task off", async () => {
		const now = 1_800_000_100_000;
		const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
		try {
			await expect(
				runMaintenance(
					{ DB: db } as unknown as Env,
					"*/1 * * * *",
					{
						expire: vi.fn().mockResolvedValue(0),
						recoverWebhooks: vi
							.fn()
							.mockResolvedValue({ queued: 0, failed: 0 }),
						loadDueWork: forcedDueWork({ paymentScan: true }),
					},
					now,
				),
			).rejects.toMatchObject({ code: "binding_unavailable", status: 503 });
			const invocation = info.mock.calls
				.map(([value]) => JSON.parse(String(value)))
				.find((record) => record.event === "scheduled_invocation_completed");
			expect(invocation).toEqual(
				expect.objectContaining({
					durationMs: expect.any(Number),
					overBudget: expect.any(Boolean),
					outcome: "failed",
				}),
			);
		} finally {
			info.mockRestore();
		}
		await expect(stateRow(db, "payment_scan_enqueue")).resolves.toMatchObject({
			last_status: "failed",
			last_error_code: "binding_unavailable",
			consecutive_failures: 1,
			next_due_at: now + 60_000,
		});
		// Only a single state row was written; no history row was appended.
		const rows = await db
			.prepare(
				"SELECT COUNT(*) AS count FROM scheduler_task_state WHERE task = 'payment_scan_enqueue'",
			)
			.first<{ count: number }>();
		expect(rows?.count).toBe(1);
	});

	it("treats partial outbox enqueue failure as recoverable and keeps other tasks running", async () => {
		await runMaintenance(
			{
				DB: db,
				PAYMENT_QUEUE: { sendBatch: vi.fn().mockResolvedValue(undefined) },
			} as unknown as Env,
			"*/1 * * * *",
			{
				expire: vi.fn().mockResolvedValue(0),
				recoverWebhooks: vi.fn().mockResolvedValue({ queued: 2, failed: 1 }),
				loadDueWork: forcedDueWork({
					orderExpiration: true,
					webhookOutbox: true,
					frequentCleanup: true,
				}),
			},
			Date.now(),
		);
		await expect(stateRow(db, "webhook_outbox")).resolves.toMatchObject({
			last_status: "failed",
			last_error_code: "queue_enqueue_failed",
		});
		await expect(stateRow(db, "order_expiration")).resolves.toMatchObject({
			last_status: "succeeded",
		});
		await expect(stateRow(db, "frequent_cleanup")).resolves.toMatchObject({
			last_status: "succeeded",
		});
	});

	it("runs retention cleanup only on retention minutes and deletes expired rows", async () => {
		const now = Date.now();
		const retentionMinute = nextRetentionMinute(now);
		const expiredAt = now - 366 * 86_400_000;
		await db.batch([
			db
				.prepare(
					"INSERT INTO idempotency_keys (id, key, request_hash, expires_at, created_at, updated_at) VALUES ('expired-idempotency', 'expired-idempotency', 'hash', ?, ?, ?)",
				)
				.bind(now - 1, now, now),
			db
				.prepare(
					"INSERT INTO audit_logs (id, action, target_type, created_at) VALUES ('expired-audit', 'test.expired', 'test', ?)",
				)
				.bind(expiredAt),
			db
				.prepare(
					"INSERT INTO rate_limit_counters (id, bucket_key, window_start, count, expires_at, created_at, updated_at) VALUES ('expired-rate', 'expired-rate', 0, 1, ?, ?, ?)",
				)
				.bind(now - 1, now, now),
		]);

		// An ordinary tick skips retention entirely.
		await runMaintenance(
			{ DB: db } as unknown as Env,
			"* * * * *",
			{
				expire: vi.fn(),
				recoverWebhooks: vi.fn(),
				loadDueWork: forcedDueWork(),
			},
			retentionMinute + 60_000,
		);
		await expect(
			(
				await db
					.prepare(
						"SELECT COUNT(*) AS count FROM idempotency_keys WHERE id = 'expired-idempotency'",
					)
					.first<{ count: number }>()
			)?.count,
		).toBe(1);

		await runMaintenance(
			{ DB: db } as unknown as Env,
			"* * * * *",
			{
				expire: vi.fn(),
				recoverWebhooks: vi.fn(),
				loadDueWork: forcedDueWork(),
			},
			retentionMinute,
		);
		const remaining = await db
			.prepare(
				`SELECT
				 (SELECT COUNT(*) FROM idempotency_keys WHERE id = 'expired-idempotency') AS idempotency_count,
				 (SELECT COUNT(*) FROM audit_logs WHERE id = 'expired-audit') AS audit_count,
				 (SELECT COUNT(*) FROM rate_limit_counters WHERE id = 'expired-rate') AS rate_count`,
			)
			.first<{
				idempotency_count: number;
				audit_count: number;
				rate_count: number;
			}>();
		expect(remaining).toEqual({
			idempotency_count: 0,
			audit_count: 0,
			rate_count: 0,
		});
		await expect(stateRow(db, "retention_cleanup")).resolves.toMatchObject({
			last_status: "succeeded",
			succeeded_today: 1,
			next_due_at: retentionMinute + RETENTION_INTERVAL_MS,
		});
	});

	it("continues retention on later retention minutes while backlog remains", async () => {
		const now = Date.now();
		await db
			.prepare(
				`WITH RECURSIVE backlog(value) AS (
				 SELECT 1 UNION ALL SELECT value + 1 FROM backlog WHERE value < 2100
				)
				INSERT INTO audit_logs (id, action, target_type, created_at)
				SELECT 'expired-backlog-' || value, 'test.expired', 'test', ? FROM backlog`,
			)
			.bind(now - 366 * 86_400_000)
			.run();
		const remaining = () =>
			db
				.prepare(
					"SELECT COUNT(*) AS count FROM audit_logs WHERE id LIKE 'expired-backlog-%'",
				)
				.first<{ count: number }>()
				.then((row) => row?.count ?? 0);

		const retentionMinute = nextRetentionMinute(now);
		let ticks = 0;
		while ((await remaining()) > 0 && ticks < 5) {
			await runMaintenance(
				{ DB: db } as unknown as Env,
				"* * * * *",
				{
					expire: vi.fn(),
					recoverWebhooks: vi.fn(),
					loadDueWork: forcedDueWork(),
				},
				retentionMinute + ticks * RETENTION_INTERVAL_MS,
			);
			ticks += 1;
		}
		expect(ticks).toBeGreaterThanOrEqual(2);
		await expect(remaining()).resolves.toBe(0);
		await expect(stateRow(db, "retention_cleanup")).resolves.toMatchObject({
			last_status: "succeeded",
			succeeded_today: ticks,
		});
	});

	it("limits directly executed maintenance work to three concurrent tasks", async () => {
		const now = Date.now();
		let active = 0;
		let maximum = 0;
		const starts = new Map(
			["expiration", "webhook", "provider"].map((name) => [
				name,
				deferred<void>(),
			]),
		);
		const gates = new Map(
			["expiration", "webhook", "provider"].map((name) => [
				name,
				deferred<void>(),
			]),
		);
		const track = async (name: string) => {
			active += 1;
			maximum = Math.max(maximum, active);
			starts.get(name)?.resolve();
			await gates.get(name)?.promise;
			active -= 1;
		};
		const dependencies = {
			expire: vi.fn(async () => {
				await track("expiration");
				return 0;
			}),
			recoverWebhooks: vi.fn(async () => {
				await track("webhook");
				return { queued: 0, failed: 0 };
			}),
			recoverProviderEvents: vi.fn(() => track("provider")),
			loadDueWork: forcedDueWork({
				orderExpiration: true,
				webhookOutbox: true,
				paymentEventOutbox: true,
			}),
		} as unknown as NonNullable<Parameters<typeof runMaintenance>[2]>;

		const invocation = runMaintenance(
			{ DB: db } as unknown as Env,
			"*/1 * * * *",
			dependencies,
			now,
		);
		await Promise.all([...starts.values()].map(({ promise }) => promise));
		expect(active).toBe(3);
		expect(maximum).toBe(3);
		for (const gate of gates.values()) gate.resolve();
		await invocation;
	});

	it("skips an overlapping task lease without writing and runs independent tasks", async () => {
		const now = Date.now();
		await db
			.prepare(
				`UPDATE scheduler_task_state
				 SET last_invocation_id = 'active-expiration', last_status = 'running',
				     last_started_at = ?, lease_until = ?
				 WHERE task = 'order_expiration'`,
			)
			.bind(now, now + 60_000)
			.run();
		const expire = vi.fn().mockResolvedValue(0);
		const recoverWebhooks = vi.fn().mockResolvedValue({ queued: 0, failed: 0 });
		const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
		let records: Array<Record<string, unknown>> = [];
		try {
			await runMaintenance(
				{ DB: db } as unknown as Env,
				"*/1 * * * *",
				{
					expire,
					recoverWebhooks,
					loadDueWork: forcedDueWork({
						orderExpiration: true,
						webhookOutbox: true,
					}),
				},
				now,
			);
			records = info.mock.calls.map(([value]) => JSON.parse(String(value)));
		} finally {
			info.mockRestore();
		}
		expect(expire).not.toHaveBeenCalled();
		expect(recoverWebhooks).toHaveBeenCalledOnce();
		const skipped = await db
			.prepare(
				`SELECT target_id, after, after FROM audit_logs
				 WHERE action = 'maintenance.task_skipped' LIMIT 1`,
			)
			.first<{ target_id: string }>();
		expect(skipped).toBeNull();
		expect(records).toContainEqual(
			expect.objectContaining({
				event: "operation_task_skipped",
				task: "order_expiration",
			}),
		);
		await expect(stateRow(db, "order_expiration")).resolves.toMatchObject({
			last_invocation_id: "active-expiration",
			last_status: "running",
			succeeded_today: 0,
			failed_today: 0,
		});
	});

	it("waits for a started Queue send and reports deterministic over-budget wall time", async () => {
		const startedAt = 2_000_000_000_000;
		await seedScannableOrder(db, startedAt);
		const queueStarted = deferred<void>();
		const releaseQueue = deferred<void>();
		const sendBatch = vi.fn(() => {
			queueStarted.resolve();
			return releaseQueue.promise;
		});
		let now = startedAt;
		const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
		const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
		let completed = false;
		try {
			const invocation = runMaintenance(
				{ DB: db, PAYMENT_QUEUE: { sendBatch } } as unknown as Env,
				"*/1 * * * *",
				{
					expire: vi.fn().mockResolvedValue(0),
					recoverWebhooks: vi.fn().mockResolvedValue({ queued: 0, failed: 0 }),
					loadDueWork: forcedDueWork({ paymentScan: true }),
				},
				now,
			).then(() => {
				completed = true;
			});
			await queueStarted.promise;
			expect(completed).toBe(false);
			now += 900_001;
			releaseQueue.resolve();
			await invocation;

			expect(sendBatch).toHaveBeenCalledOnce();
			const record = info.mock.calls
				.map(([value]) => JSON.parse(String(value)))
				.find((entry) => entry.event === "scheduled_invocation_completed");
			expect(record).toEqual(
				expect.objectContaining({
					durationMs: 900_001,
					wallBudgetMs: 900_000,
					overBudget: true,
					outcome: "ok",
				}),
			);
		} finally {
			clock.mockRestore();
			info.mockRestore();
		}
	});
});

type DueWorkName =
	| "orderExpiration"
	| "cryptoRateSync"
	| "fiatRateSync"
	| "webhookOutbox"
	| "paymentEventOutbox"
	| "inboundNotifications"
	| "rpcHealth"
	| "frequentCleanup"
	| "paymentScan";

function forcedDueWork(overrides: Partial<Record<DueWorkName, boolean>> = {}) {
	return vi.fn().mockResolvedValue({
		orderExpiration: false,
		cryptoRateSync: false,
		fiatRateSync: false,
		webhookOutbox: false,
		paymentEventOutbox: false,
		inboundNotifications: false,
		rpcHealth: false,
		frequentCleanup: false,
		paymentScan: false,
		...overrides,
	});
}

function deferred<T>() {
	let resolvePromise!: (value: T | PromiseLike<T>) => void;
	const promise = new Promise<T>((resolve) => {
		resolvePromise = resolve;
	});
	return {
		promise,
		resolve: (value?: T) => resolvePromise(value as T),
	};
}

async function stateRow(db: D1Database, task: string) {
	return db
		.prepare(
			`SELECT task, last_invocation_id, last_status, last_error_code,
			        consecutive_failures, next_due_at, succeeded_today, failed_today
			 FROM scheduler_task_state WHERE task = ? LIMIT 1`,
		)
		.bind(task)
		.first<{
			task: string;
			last_invocation_id: string | null;
			last_status: string;
			last_error_code: string | null;
			consecutive_failures: number;
			next_due_at: number;
			succeeded_today: number;
			failed_today: number;
		}>();
}

async function maintenanceAuditCount(db: D1Database) {
	return (
		await db
			.prepare(
				"SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'maintenance.task_failed'",
			)
			.first<{ count: number }>()
	)?.count;
}

async function seedScannableOrder(db: D1Database, now: number) {
	await db.batch([
		db
			.prepare(
				"INSERT OR IGNORE INTO payment_rails (code, name, kind, adapter, created_at, updated_at) VALUES ('cron-tron', 'Cron TRON', 'chain', 'tron', ?, ?)",
			)
			.bind(now, now),
		db
			.prepare(
				"INSERT OR IGNORE INTO payment_assets (id, rail_code, code, symbol, kind, decimals, created_at, updated_at) VALUES ('cron-asset', 'cron-tron', 'USDT', 'USDT', 'token', 6, ?, ?)",
			)
			.bind(now, now),
		db
			.prepare(
				"UPDATE payment_assets SET default_confirmations = 1, created_at = ?, updated_at = ? WHERE id = 'cron-asset'",
			)
			.bind(now, now),
		db
			.prepare(
				"INSERT OR IGNORE INTO receiving_methods (id, name, rail_code, target_type, target_value, normalized_target_value, enabled, created_at, updated_at) VALUES ('cron-receiving', 'Cron receiver', 'cron-tron', 'address', 'TCron', 'TCron', 1, ?, ?)",
			)
			.bind(now, now),
		db
			.prepare(
				"INSERT OR IGNORE INTO orders (id, external_order_id, status, amount_minor, currency, currency_decimals, payment_asset_id, received_amount_units, expires_at, version, created_at, updated_at) VALUES ('cron-order', 'cron-order-number', 'pending', '100', 'USD', 2, 'cron-asset', '0', ?, 0, ?, ?)",
			)
			.bind(now + 900_000, now, now),
		db
			.prepare(
				`INSERT OR IGNORE INTO order_payment_snapshots
				 (order_id, receiving_method_id, receiving_method_name, rail_code, rail_kind, asset_id, asset_code, decimals,
				 target_value, adapter, required_confirmations, expected_amount_units, created_at)
				 VALUES ('cron-order', 'cron-receiving', 'Cron receiver', 'cron-tron', 'chain', 'cron-asset', 'USDT', 6,
				 'TCron', 'mock', 1, '1000000', ?)`,
			)
			.bind(now),
	]);
}
