-- A scout sent before this has no arrival on the list, so it would never land, and nothing adds one
-- (#239). The lock keeps an old server from sending one between the check and the change.
LOCK TABLE "scouts" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
DO $$ BEGIN
    IF EXISTS (SELECT FROM "scouts") THEN
        RAISE EXCEPTION 'Scouts now land through the list of arrivals: before this migration, let no more be sent, wait until every scout is home, and let the old servers'' maintenance remove the rows of "scouts", which it does once both bases have saved the landing, or empty the database.';
    END IF;
END $$;--> statement-breakpoint
DROP INDEX "scouts_sender_arrives_at_idx";--> statement-breakpoint
DROP INDEX "scouts_target_arrives_at_idx";--> statement-breakpoint
DROP INDEX "scouts_returns_at_idx";--> statement-breakpoint
ALTER TABLE "scouts" ALTER COLUMN "arrives_at" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "scouts" ALTER COLUMN "returns_at" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "scouts" ADD COLUMN "lands_at" timestamp with time zone NOT NULL;--> statement-breakpoint
ALTER TABLE "scouts" ADD COLUMN "home_at" timestamp with time zone NOT NULL;--> statement-breakpoint
CREATE INDEX "scouts_sender_home_at_idx" ON "scouts" USING btree ("sender_base_id","home_at");--> statement-breakpoint
CREATE INDEX "scouts_home_at_idx" ON "scouts" USING btree ("home_at");