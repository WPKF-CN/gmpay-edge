import { sql } from "drizzle-orm";
import {
	index,
	integer,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { users } from "./auth";
import { timestamps } from "./common";

export const systemSettings = sqliteTable("system_settings", {
	key: text("key").primaryKey(),
	value: text("value", { mode: "json" }).$type<unknown>().notNull(),
	isSecret: integer("is_secret", { mode: "boolean" }).notNull().default(false),
	updatedBy: text("updated_by").references(() => users.id, {
		onDelete: "set null",
	}),
	...timestamps,
});

export const emailChannelConfigs = sqliteTable(
	"email_channel_configs",
	{
		id: text("id").primaryKey(),
		name: text("name").notNull(),
		provider: text("provider", {
			enum: [
				"resend",
				"postmark",
				"sendgrid",
				"mailgun",
				"smtp",
				"cloudflare_email",
			],
		}).notNull(),
		credentialEncrypted: text("credential_encrypted"),
		domain: text("domain"),
		region: text("region", { enum: ["us", "eu"] })
			.notNull()
			.default("us"),
		smtpHost: text("smtp_host"),
		smtpPort: integer("smtp_port"),
		smtpUser: text("smtp_user"),
		fromAddress: text("from_address").notNull(),
		replyTo: text("reply_to"),
		sortOrder: integer("sort_order").notNull().default(100),
		enabled: integer("enabled", { mode: "boolean" }).notNull().default(false),
		...timestamps,
	},
	(table) => [
		uniqueIndex("email_channel_configs_name_uidx").on(table.name),
		index("email_channel_configs_delivery_idx").on(
			table.enabled,
			table.sortOrder,
			table.id,
		),
	],
);

export const auditLogs = sqliteTable(
	"audit_logs",
	{
		id: text("id").primaryKey(),
		actorUserId: text("actor_user_id").references(() => users.id, {
			onDelete: "set null",
		}),
		action: text("action").notNull(),
		targetType: text("target_type").notNull(),
		targetId: text("target_id"),
		requestId: text("request_id"),
		ipAddress: text("ip_address"),
		before: text("before", { mode: "json" }).$type<Record<string, unknown>>(),
		after: text("after", { mode: "json" }).$type<Record<string, unknown>>(),
		createdAt: integer("created_at", { mode: "timestamp_ms" })
			.notNull()
			.default(sql`(unixepoch() * 1000)`),
	},
	(table) => [index("audit_logs_created_idx").on(table.createdAt, table.id)],
);

export const auditExports = sqliteTable(
	"audit_exports",
	{
		id: text("id").primaryKey(),
		objectKey: text("object_key").notNull().unique(),
		exportedBy: text("exported_by").references(() => users.id, {
			onDelete: "set null",
		}),
		recordCount: integer("record_count").notNull(),
		deleteAfter: integer("delete_after", { mode: "timestamp_ms" }).notNull(),
		deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
		...timestamps,
	},
	(table) => [
		index("audit_exports_retention_idx")
			.on(table.deleteAfter, table.id)
			.where(sql`${table.deletedAt} IS NULL`),
	],
);

/**
 * One bounded row per maintenance task. Scheduled work updates its own row only
 * when it actually runs, so an idle cron tick performs zero D1 writes. Daily
 * counters roll over in place and failures carry an exponential `next_due_at`
 * backoff instead of appending one history row per attempt.
 */
export const schedulerTaskState = sqliteTable("scheduler_task_state", {
	task: text("task").primaryKey(),
	nextDueAt: integer("next_due_at", { mode: "timestamp_ms" })
		.notNull()
		.default(sql`0`),
	leaseUntil: integer("lease_until", { mode: "timestamp_ms" }),
	lastInvocationId: text("last_invocation_id"),
	lastTrigger: text("last_trigger", { enum: ["manual", "scheduled"] }),
	lastStatus: text("last_status", {
		enum: ["idle", "running", "succeeded", "failed"],
	})
		.notNull()
		.default("idle"),
	lastErrorCode: text("last_error_code"),
	lastStartedAt: integer("last_started_at", { mode: "timestamp_ms" }),
	lastCompletedAt: integer("last_completed_at", { mode: "timestamp_ms" }),
	lastDurationMs: integer("last_duration_ms"),
	consecutiveFailures: integer("consecutive_failures").notNull().default(0),
	dayKey: integer("day_key").notNull().default(0),
	succeededToday: integer("succeeded_today").notNull().default(0),
	failedToday: integer("failed_today").notNull().default(0),
	lastAuditAt: integer("last_audit_at", { mode: "timestamp_ms" }),
	lastAuditErrorCode: text("last_audit_error_code"),
});
