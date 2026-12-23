-- A transfer sent before this has no arrival on the list, so it would never land, and nothing adds
-- one: dev data is wiped instead (#239).
DO $$ BEGIN
    IF EXISTS (SELECT FROM "transfers") THEN
        RAISE EXCEPTION 'Transfers now land through the list of arrivals: empty the database before this migration, or stop dispatch and let the old servers'' maintenance remove the rows of "transfers", which it does once both bases have saved the landing.';
    END IF;
END $$;--> statement-breakpoint
DROP INDEX "transfers_from_arrives_at_idx";--> statement-breakpoint
DROP INDEX "transfers_to_arrives_at_idx";--> statement-breakpoint
DROP INDEX "transfers_arrives_at_idx";--> statement-breakpoint
ALTER TABLE "transfers" ALTER COLUMN "arrives_at" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "transfers" ADD COLUMN "lands_at" timestamp with time zone NOT NULL;--> statement-breakpoint
CREATE INDEX "transfers_from_lands_at_idx" ON "transfers" USING btree ("from_base_id","lands_at");--> statement-breakpoint
CREATE INDEX "transfers_to_lands_at_idx" ON "transfers" USING btree ("to_base_id","lands_at");