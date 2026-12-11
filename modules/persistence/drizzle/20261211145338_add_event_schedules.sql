CREATE TABLE "event_schedules" (
	"id" uuid PRIMARY KEY NOT NULL,
	"template_id" text NOT NULL,
	"anchor_at" timestamp with time zone NOT NULL,
	"period_seconds" integer NOT NULL,
	"slots" jsonb NOT NULL,
	"until_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "event_claims" DROP CONSTRAINT "event_claims_window_id_event_windows_id_fk";
--> statement-breakpoint
ALTER TABLE "event_progress" DROP CONSTRAINT "event_progress_window_id_event_windows_id_fk";
--> statement-breakpoint
ALTER TABLE "event_claims" ALTER COLUMN "window_id" SET DATA TYPE text;--> statement-breakpoint
ALTER TABLE "event_progress" ALTER COLUMN "window_id" SET DATA TYPE text;--> statement-breakpoint
ALTER TABLE "event_progress" ADD COLUMN "window_template_id" text;--> statement-breakpoint
ALTER TABLE "event_progress" ADD COLUMN "window_starts_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "event_progress" ADD COLUMN "window_ends_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "event_progress" ADD COLUMN "window_created_at" timestamp with time zone;