ALTER TABLE "colonies" ADD COLUMN "vip_points" double precision DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "colonies" ADD COLUMN "vip_daily_claimed_at" timestamp with time zone;