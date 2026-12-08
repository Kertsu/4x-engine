ALTER TABLE "colonies" ADD COLUMN "units" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "colonies" ADD COLUMN "train_unit_id" text;--> statement-breakpoint
ALTER TABLE "colonies" ADD COLUMN "train_count" integer;--> statement-breakpoint
ALTER TABLE "colonies" ADD COLUMN "train_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "colonies" ADD COLUMN "train_ends_at" timestamp with time zone;