-- Servers read these tables in either order, and wait for each other's rows after that. So it first
-- waits, at the lock that all their work holds, until none of it runs.
SELECT pg_advisory_lock(4000000001);--> statement-breakpoint
LOCK TABLE "event_windows", "event_schedules" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
SELECT pg_advisory_unlock(4000000001);--> statement-breakpoint
CREATE TABLE "event_window_worlds" (
	"window_id" uuid NOT NULL,
	"world_id" uuid NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	CONSTRAINT "event_window_worlds_window_id_world_id_pk" PRIMARY KEY("window_id","world_id")
);
--> statement-breakpoint
ALTER TABLE "event_schedules" ADD COLUMN "world_ids" uuid[];--> statement-breakpoint
ALTER TABLE "event_windows" ADD COLUMN "world_ids" uuid[];--> statement-breakpoint
ALTER TABLE "event_window_worlds" ADD CONSTRAINT "event_window_worlds_window_id_event_windows_id_fk" FOREIGN KEY ("window_id") REFERENCES "public"."event_windows"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "event_window_worlds_world_idx" ON "event_window_worlds" USING btree ("world_id","ends_at");--> statement-breakpoint
CREATE INDEX "event_windows_every_world_idx" ON "event_windows" USING btree ("ends_at") WHERE "event_windows"."world_ids" is null;