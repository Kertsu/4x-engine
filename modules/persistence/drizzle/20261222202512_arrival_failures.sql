CREATE TABLE "arrival_pauses" (
	"kind" text PRIMARY KEY NOT NULL,
	"held_until" timestamp (3) with time zone NOT NULL,
	"woken_at" timestamp (3) with time zone
);
--> statement-breakpoint
CREATE TABLE "ended_arrivals" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"rank" smallint NOT NULL,
	"due_at" timestamp (3) with time zone NOT NULL,
	"base_ids" uuid[] NOT NULL,
	"world_id" uuid,
	"point_id" text,
	"detail_id" uuid,
	"tries" integer NOT NULL,
	"last_error" text,
	"failed_at" timestamp (3) with time zone,
	"how" text NOT NULL,
	"ended_at" timestamp (3) with time zone NOT NULL,
	CONSTRAINT "ended_arrivals_how" CHECK ("ended_arrivals"."how" in ('failed', 'cancelled'))
);
--> statement-breakpoint
ALTER TABLE "arrivals" ADD COLUMN "retry_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "arrivals" ADD COLUMN "tries" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "arrivals" ADD COLUMN "failures" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "arrivals" ADD COLUMN "failure_group" text;--> statement-breakpoint
ALTER TABLE "arrivals" ADD COLUMN "last_error" text;--> statement-breakpoint
ALTER TABLE "arrivals" ADD COLUMN "first_failed_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "arrivals" ADD COLUMN "failed_at" timestamp (3) with time zone;--> statement-breakpoint
CREATE INDEX "ended_arrivals_order_idx" ON "ended_arrivals" USING btree ("due_at","rank","id");--> statement-breakpoint
CREATE INDEX "ended_arrivals_ended_at_idx" ON "ended_arrivals" USING btree ("ended_at");--> statement-breakpoint
CREATE INDEX "arrivals_fresh_idx" ON "arrivals" USING btree ("due_at","rank","id") WHERE "arrivals"."failed_at" is null;--> statement-breakpoint
CREATE INDEX "arrivals_retry_idx" ON "arrivals" USING btree ("kind","failure_group","retry_at","id") WHERE "arrivals"."failed_at" is not null;--> statement-breakpoint
ALTER TABLE "arrivals" ADD CONSTRAINT "arrivals_failure" CHECK (("arrivals"."failed_at" is null) = ("arrivals"."last_error" is null) and ("arrivals"."failed_at" is null) = ("arrivals"."first_failed_at" is null) and ("arrivals"."failed_at" is null) = ("arrivals"."retry_at" is null) and ("arrivals"."failed_at" is null) = ("arrivals"."failure_group" is null) and ("arrivals"."failures" = 0 or "arrivals"."failed_at" is not null) and "arrivals"."tries" <= "arrivals"."failures");--> statement-breakpoint
ALTER TABLE "arrivals" ADD CONSTRAINT "arrivals_failure_group" CHECK ("arrivals"."failure_group" in ('brief', 'often', 'slowOnce', 'slow', 'slowForLong'));