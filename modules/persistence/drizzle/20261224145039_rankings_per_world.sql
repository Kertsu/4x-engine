-- Points and frozen ranks get the home world of their base or alliance. Every base has one, so its
-- points and ranks are told by it. An alliance that disbanded has no row any more, and is told by a
-- base that something still ties to it. With one world there is nothing to tell apart.
-- Servers take these tables in several orders, so it first waits, at the lock that all their work
-- holds, until none of it runs.
SELECT pg_advisory_lock(4000000001);--> statement-breakpoint
LOCK TABLE "event_progress", "event_alliance_points", "event_rankings" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
SELECT pg_advisory_unlock(4000000001);--> statement-breakpoint
ALTER TABLE "event_progress" ADD COLUMN "world_id" uuid;--> statement-breakpoint
ALTER TABLE "event_alliance_points" ADD COLUMN "world_id" uuid;--> statement-breakpoint
ALTER TABLE "event_rankings" ADD COLUMN "world_id" text;--> statement-breakpoint
UPDATE "event_progress" SET "world_id" = "bases"."home_world_id"
FROM "bases" WHERE "bases"."id" = "event_progress"."base_id";--> statement-breakpoint
UPDATE "event_alliance_points" SET "world_id" = "bases"."home_world_id"
FROM "bases" WHERE "bases"."id" = "event_alliance_points"."base_id";--> statement-breakpoint
-- Ranks stay as they were frozen, over every world: the prizes won by them say the same.
UPDATE "event_rankings" SET "world_id" = "id" WHERE "scope" = 'world';--> statement-breakpoint
UPDATE "event_rankings" SET "world_id" = "bases"."home_world_id"
FROM "bases" WHERE "scope" = 'personal' AND "bases"."id"::text = "event_rankings"."id";--> statement-breakpoint
UPDATE "event_rankings" SET "world_id" = "alliances"."world_id"
FROM "alliances" WHERE "scope" = 'alliance' AND "alliances"."id"::text = "event_rankings"."id";--> statement-breakpoint
UPDATE "event_rankings" SET "world_id" = "told"."world_id"
FROM (
    SELECT "tied"."alliance_id", min("bases"."home_world_id"::text) AS "world_id"
    FROM (
        SELECT "alliance_id"::text, "base_id" FROM "alliance_memberships"
        UNION SELECT "alliance_id"::text, "base_id" FROM "event_alliance_points"
        UNION SELECT "alliance_id"::text, "base_id" FROM "event_claims"
        UNION SELECT "details" ->> 'allianceId', "base_id" FROM "prizes" WHERE "kind" = 'event.ranked'
    ) AS "tied"
    JOIN "bases" ON "bases"."id" = "tied"."base_id"
    GROUP BY "tied"."alliance_id"
) AS "told"
WHERE "event_rankings"."world_id" IS NULL AND "scope" = 'alliance'
    AND "told"."alliance_id" = "event_rankings"."id";--> statement-breakpoint
-- Cleanup takes all of those in time. The facts its members scored with stay, but there are many.
UPDATE "event_rankings" SET "world_id" = "facts"."world_id"
FROM (
    SELECT DISTINCT "alliance_id"::text, "world_id"::text FROM "analytics_events"
    WHERE "alliance_id"::text IN (SELECT "id" FROM "event_rankings" WHERE "world_id" IS NULL)
) AS "facts"
WHERE "event_rankings"."world_id" IS NULL AND "facts"."alliance_id" = "event_rankings"."id";--> statement-breakpoint
UPDATE "event_rankings" SET "world_id" = (SELECT "id" FROM "worlds")
WHERE "world_id" IS NULL AND (SELECT count(*) FROM "worlds") = 1;--> statement-breakpoint
DO $$
DECLARE
    "unknown" text;
BEGIN
    SELECT string_agg(DISTINCT "scope" || ' ' || "id", ', ') INTO "unknown"
    FROM "event_rankings" WHERE "world_id" IS NULL;
    IF "unknown" IS NOT NULL THEN
        RAISE EXCEPTION 'Event rankings are now per world, and nothing tells the world of these in "event_rankings" any more: %. Back the database up and delete their rows before this migration, or empty the database. An alliance that disbanded and has no stint left in "alliance_memberships" pays nobody any more; its place only shows in old leaderboards.', "unknown";
    END IF;
END $$;--> statement-breakpoint
ALTER TABLE "event_progress" ALTER COLUMN "world_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "event_alliance_points" ALTER COLUMN "world_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "event_rankings" ALTER COLUMN "world_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "event_rankings" DROP CONSTRAINT "event_rankings_window_id_scope_rank_pk";--> statement-breakpoint
ALTER TABLE "event_rankings" ADD CONSTRAINT "event_rankings_window_id_scope_world_id_rank_pk" PRIMARY KEY("window_id","scope","world_id","rank");--> statement-breakpoint
DROP INDEX "event_alliance_points_window_idx";--> statement-breakpoint
CREATE INDEX "event_progress_world_idx" ON "event_progress" USING btree ("window_id","world_id");--> statement-breakpoint
CREATE INDEX "event_alliance_points_window_idx" ON "event_alliance_points" USING btree ("window_id","world_id","alliance_id");--> statement-breakpoint
-- A server from before these columns saves points without a world. Triggers, so that its players'
-- actions go on, and their points count in their world, until it is stopped. Its freezes have none:
-- they would rank all worlds together, so they fail, and a new server freezes the window.
CREATE FUNCTION "public"."fill_points_world"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	SELECT "home_world_id" INTO NEW."world_id" FROM "public"."bases" WHERE "id" = NEW."base_id";
	RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "event_progress_world" BEFORE INSERT ON "event_progress" FOR EACH ROW WHEN (NEW."world_id" IS NULL) EXECUTE FUNCTION "public"."fill_points_world"();--> statement-breakpoint
CREATE TRIGGER "event_alliance_points_world" BEFORE INSERT ON "event_alliance_points" FOR EACH ROW WHEN (NEW."world_id" IS NULL) EXECUTE FUNCTION "public"."fill_points_world"();
