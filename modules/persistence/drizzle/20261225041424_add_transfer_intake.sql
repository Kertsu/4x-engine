ALTER TABLE "bases" ADD COLUMN "transfer_intake_day" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "bases" ADD COLUMN "transfer_intake" numeric DEFAULT 0 NOT NULL;