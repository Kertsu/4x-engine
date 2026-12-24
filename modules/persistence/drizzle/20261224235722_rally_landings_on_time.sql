-- Rallies on bases now land through the list of arrivals (#239), so every one that is still to land
-- is put on it here, also one that has landed without being saved for its target and everybody in
-- it. A server of the version before leaves these alone: it knows neither kind. It would launch a
-- rally on a base without adding its landing, so those launches get a kind of their own too.
--
-- The lock is the one every unit of work holds from its start (WORK_LOCK). A server that boots
-- holds it already for all its new migrations; this is for whoever runs the file by hand. Whoever
-- waits for it holds nothing yet, so nobody can wait in a circle, as with locks on the tables.
SELECT pg_advisory_xact_lock(4000000001);--> statement-breakpoint
CREATE TEMPORARY TABLE "landing_rallies" ON COMMIT DROP AS
SELECT "rallies"."id", "rallies"."arrives_at", "rallies"."leader_base_id", "defender_base_id"
FROM "rallies" JOIN "base_attacks" ON "base_attacks"."march_id" = "rallies"."id"
WHERE "rallies"."launched" AND "rallies"."recalled_at" IS NULL
    AND (
        "base_attacks"."result" IS NULL
        OR EXISTS (
            SELECT FROM "marches" WHERE "marches"."id" = "rallies"."id" AND "marches"."result" IS NULL
        )
        OR EXISTS (
            SELECT FROM "rally_joins" JOIN "marches" ON "marches"."id" = "rally_joins"."march_id"
            WHERE "rally_joins"."rally_id" = "rallies"."id" AND "rally_joins"."launched"
                AND "marches"."result" IS NULL
        )
    );--> statement-breakpoint
INSERT INTO "arrivals" ("id", "kind", "rank", "due_at", "detail_id")
SELECT "id", 'rally-landing', 50, "arrives_at", "id" FROM "landing_rallies";--> statement-breakpoint
INSERT INTO "arrival_bases" ("arrival_id", "base_id", "due_at", "rank")
SELECT "id", "leader_base_id", "arrives_at", 50 FROM "landing_rallies"
UNION
SELECT "id", "defender_base_id", "arrives_at", 50 FROM "landing_rallies"
UNION
SELECT "landing_rallies"."id", "rally_joins"."base_id", "arrives_at", 50
FROM "landing_rallies" JOIN "rally_joins" ON "rally_joins"."rally_id" = "landing_rallies"."id"
WHERE "rally_joins"."launched";--> statement-breakpoint
UPDATE "arrivals" SET "kind" = 'base-rally-launch' FROM "rallies"
WHERE "arrivals"."kind" = 'rally-launch' AND "rallies"."id" = "arrivals"."detail_id"
    AND "rallies"."target"->>'baseId' IS NOT NULL;--> statement-breakpoint
-- What is left of the others: rallies that are over, or were called off or back.
DELETE FROM "base_attacks" WHERE "rally_id" IS NOT NULL
    AND NOT EXISTS (SELECT FROM "arrivals" WHERE "arrivals"."detail_id" = "base_attacks"."rally_id");--> statement-breakpoint
ALTER TABLE "base_attacks" DROP CONSTRAINT "base_attacks_deployment";--> statement-breakpoint
UPDATE "base_attacks" SET "scheduled" = true WHERE "rally_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "base_attacks" ALTER COLUMN "scheduled" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "base_attacks" ADD CONSTRAINT "base_attacks_deployment" CHECK (("base_attacks"."rally_id" is null and "base_attacks"."army" is not null and "base_attacks"."modifiers" is not null and "base_attacks"."load_percent" is not null)
                or ("base_attacks"."rally_id" = "base_attacks"."march_id" and "base_attacks"."rally_id" is not null and "base_attacks"."army" is null and "base_attacks"."modifiers" is null and "base_attacks"."load_percent" is null));
