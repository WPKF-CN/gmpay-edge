CREATE TABLE `scheduler_task_state` (
	`task` text PRIMARY KEY NOT NULL,
	`next_due_at` integer DEFAULT 0 NOT NULL,
	`lease_until` integer,
	`last_invocation_id` text,
	`last_trigger` text,
	`last_status` text DEFAULT 'idle' NOT NULL,
	`last_error_code` text,
	`last_started_at` integer,
	`last_completed_at` integer,
	`last_duration_ms` integer,
	`consecutive_failures` integer DEFAULT 0 NOT NULL,
	`day_key` integer DEFAULT 0 NOT NULL,
	`succeeded_today` integer DEFAULT 0 NOT NULL,
	`failed_today` integer DEFAULT 0 NOT NULL,
	`last_audit_at` integer,
	`last_audit_error_code` text
);
--> statement-breakpoint
DROP TABLE `operation_task_runs`;
