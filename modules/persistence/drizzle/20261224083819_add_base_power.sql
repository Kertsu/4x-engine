ALTER TABLE "bases" ADD COLUMN "power" numeric DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "bases" ADD COLUMN "power_as_of" timestamp with time zone;