-- A rally that still gathers has no launch on the list of arrivals, so it would never set out, and
-- nothing adds one (#239). One that has launched gets its roster below, from the same history as
-- before: its landing is worked out from the roster alone now, and a landed one stays as long as its
-- spawn's timeline needs it. The locks wait for changes in progress; five seconds are how far apart
-- the servers' clocks may be. The one on the stints lets others read them: many a request does so
-- before it reads a rally, and would wait in a circle with this otherwise.
LOCK TABLE "rallies", "rally_joins" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
LOCK TABLE "alliance_memberships" IN SHARE MODE;--> statement-breakpoint
DO $$ BEGIN
    IF EXISTS (SELECT FROM "rallies" WHERE "recalled_at" IS NULL AND "launch_at" > now() - interval '5 seconds') THEN
        RAISE EXCEPTION 'Rallies now launch through the list of arrivals: before this migration, let no more be started and wait until none gathers, or empty the database. Those that have launched can stay on their way.';
    END IF;
END $$;--> statement-breakpoint
ALTER TABLE "rallies" ADD COLUMN "launch_id" uuid DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
ALTER TABLE "rallies" ALTER COLUMN "launch_id" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "rallies" ADD COLUMN "launched" boolean;--> statement-breakpoint
ALTER TABLE "rally_joins" ADD COLUMN "launched" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "rally_joins" ALTER COLUMN "launched" DROP DEFAULT;--> statement-breakpoint
UPDATE "rallies" SET "launched" = EXISTS (
    SELECT FROM "alliance_memberships" "stint"
    WHERE "stint"."base_id" = "rallies"."leader_base_id" AND "stint"."alliance_id" = "rallies"."alliance_id"
        AND "stint"."joined_at" < "rallies"."launch_at"
        AND ("stint"."left_at" IS NULL OR "stint"."left_at" >= "rallies"."launch_at")
) WHERE "recalled_at" IS NULL OR "recalled_at" >= "launch_at";--> statement-breakpoint
UPDATE "rally_joins" SET "launched" = true FROM "rallies"
WHERE "rallies"."id" = "rally_joins"."rally_id" AND "rallies"."launched" AND "rally_joins"."recalled_at" IS NULL
    AND EXISTS (
        SELECT FROM "alliance_memberships" "stint"
        WHERE "stint"."base_id" = "rally_joins"."base_id" AND "stint"."alliance_id" = "rallies"."alliance_id"
            AND "stint"."joined_at" < "rallies"."launch_at"
            AND ("stint"."left_at" IS NULL OR "stint"."left_at" >= "rallies"."launch_at")
    );--> statement-breakpoint
ALTER TABLE "rallies" ADD CONSTRAINT "rallies_recall_after_launch" CHECK ("rallies"."launched" is null or "rallies"."recalled_at" is null or "rallies"."recalled_at" >= "rallies"."launch_at");--> statement-breakpoint
ALTER TABLE "rally_joins" ADD CONSTRAINT "rally_joins_recall_before_launch" CHECK (not "rally_joins"."launched" or "rally_joins"."recalled_at" is null);
