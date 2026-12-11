ALTER TABLE "event_alliance_points" ADD COLUMN "reached_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "event_group_points" ADD COLUMN "reached_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "event_progress" ADD COLUMN "reached_at" timestamp with time zone;