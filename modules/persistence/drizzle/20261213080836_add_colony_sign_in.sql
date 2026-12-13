ALTER TABLE "colonies" ADD COLUMN "sign_in_streak" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "colonies" ADD COLUMN "sign_in_claimed_at" timestamp with time zone;