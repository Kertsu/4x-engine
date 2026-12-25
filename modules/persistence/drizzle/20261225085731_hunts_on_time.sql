-- Marches and rallies now reach spawns through the list of arrivals (#241), so every one that is
-- under way, or has landed without being saved for its base, is put on it here. A server of the
-- version before leaves these alone: it knows none of the kinds.
--
-- When a spawn that is empty now is back can't be told here: that takes a replay of its fights by
-- the pack. So every spawn is up from now on, and what is under way has no map point: it finds its
-- spawn up and leaves it up, and nobody's fight costs another theirs.
--
-- The lock is the one every unit of work holds from its start (WORK_LOCK). A server that boots
-- holds it already for all its new migrations; this is for whoever runs the file by hand.
SELECT pg_advisory_xact_lock(4000000001);--> statement-breakpoint
CREATE TABLE "map_points" (
	"world_id" uuid NOT NULL,
	"point_id" text NOT NULL,
	"as_of" timestamp (3) with time zone NOT NULL,
	"back_at" timestamp (3) with time zone,
	CONSTRAINT "map_points_world_id_point_id_pk" PRIMARY KEY("world_id","point_id")
);
--> statement-breakpoint
INSERT INTO "arrivals" ("id", "kind", "rank", "due_at", "detail_id")
SELECT "id", 'spawn-march', 40, "arrives_at", "id" FROM "marches"
WHERE "spawn_id" IS NOT NULL AND "rally_id" IS NULL AND "result" IS NULL;--> statement-breakpoint
INSERT INTO "arrival_bases" ("arrival_id", "base_id", "due_at", "rank")
SELECT "id", "base_id", "arrives_at", 40 FROM "marches"
WHERE "spawn_id" IS NOT NULL AND "rally_id" IS NULL AND "result" IS NULL;--> statement-breakpoint
-- The marches of everyone in a rally that has launched and wasn't called back.
CREATE TEMPORARY TABLE "hunting_marches" ON COMMIT DROP AS
SELECT "marches"."id", "marches"."base_id", "marches"."result",
    "marches"."rally_participant_base_ids", "rallies"."id" AS "rally_id", "rallies"."arrives_at"
FROM "rallies" JOIN "marches" ON "marches"."rally_id" = "rallies"."id"
LEFT JOIN "rally_joins" ON "rally_joins"."march_id" = "marches"."id"
WHERE "rallies"."target"->>'spawnId' IS NOT NULL
    AND "rallies"."launched" AND "rallies"."recalled_at" IS NULL
    AND ("marches"."id" = "rallies"."id" OR "rally_joins"."launched");--> statement-breakpoint
-- One that found its spawn gone, as saved for some of them, did so for all of them.
UPDATE "marches"
SET "result" = "saved"."result", "rally_participant_base_ids" = "saved"."rally_participant_base_ids"
FROM "hunting_marches" AS "own" JOIN "hunting_marches" AS "saved" USING ("rally_id")
WHERE "own"."id" = "marches"."id" AND "own"."result" IS NULL
    AND "saved"."result"->>'outcome' = 'no-target';--> statement-breakpoint
CREATE TEMPORARY TABLE "hunting_rallies" ON COMMIT DROP AS
SELECT DISTINCT "own"."rally_id" AS "id", "own"."arrives_at"
FROM "hunting_marches" AS "own" JOIN "marches" USING ("id")
WHERE "marches"."result" IS NULL;--> statement-breakpoint
INSERT INTO "arrivals" ("id", "kind", "rank", "due_at", "detail_id")
SELECT "id", 'spawn-rally-landing', 40, "arrives_at", "id" FROM "hunting_rallies";--> statement-breakpoint
INSERT INTO "arrival_bases" ("arrival_id", "base_id", "due_at", "rank")
SELECT "hunting_rallies"."id", "leader_base_id", "hunting_rallies"."arrives_at", 40
FROM "hunting_rallies" JOIN "rallies" USING ("id")
UNION
SELECT "hunting_rallies"."id", "base_id", "arrives_at", 40
FROM "hunting_rallies" JOIN "rally_joins" ON "rally_joins"."rally_id" = "hunting_rallies"."id"
WHERE "rally_joins"."launched";--> statement-breakpoint
-- A server of the version before would launch it without adding its landing.
UPDATE "arrivals" SET "kind" = 'spawn-rally-launch' WHERE "kind" = 'rally-launch';--> statement-breakpoint
DELETE FROM "spawn_arrivals";--> statement-breakpoint
ALTER TABLE "spawn_arrivals" DROP CONSTRAINT "spawn_arrivals_deployment";--> statement-breakpoint
ALTER TABLE "spawn_arrivals" ADD CONSTRAINT "spawn_arrivals_deployment" CHECK (false);