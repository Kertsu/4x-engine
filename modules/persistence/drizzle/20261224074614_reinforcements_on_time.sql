-- Troops sent before this and still on their way have no arrival on the list, so nobody would station
-- them, and nothing adds one (#239). Those at their host or on the way home need none, and stay.
LOCK TABLE "reinforcements" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
DO $$ BEGIN
    IF EXISTS (SELECT FROM "reinforcements" WHERE "recalled_at" IS NULL AND "arrives_at" > now()) THEN
        RAISE EXCEPTION 'Reinforcements now arrive through the list of arrivals: wait until no troops are on their way to a host before this migration, or empty the database. Stationed and returning ones can stay.';
    END IF;
END $$;--> statement-breakpoint
ALTER TABLE "reinforcements" ADD COLUMN "arrived" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "reinforcements" ALTER COLUMN "arrived" DROP DEFAULT;
