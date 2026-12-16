ALTER TABLE "bases" ADD COLUMN "sign_in_streak" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "bases" ADD COLUMN "sign_in_claimed_at" timestamp with time zone;