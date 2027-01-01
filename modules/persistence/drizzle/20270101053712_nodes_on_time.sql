-- Marches now reach nodes, and end their gathering there, through the list of arrivals (#242), so
-- every one that has no result yet is put on it here. A server of the version before leaves these
-- alone: it knows neither kind.
--
-- Who holds a node now, and what is left of it, can't be told here: that takes a replay of all that
-- happened there by the pack. So every node is free and full from now on. A march that has reached
-- its node lands as if it had come to a full one of its own, at a point that nobody else goes to:
-- it gathers from its arrival on for as long as it can, which is no less than it had, and nobody's
-- fight costs another theirs. So does one that is almost there, as a server whose clock is up to 5
-- seconds ahead may have saved what it did. That goes by the clock once the lock below is held, not
-- by now(), the start of the transaction: work went on until then.
--
-- The lock is the one every unit of work holds from its start (WORK_LOCK). A server that boots
-- holds it already for all its new migrations; this is for whoever runs the file by hand.
SELECT pg_advisory_xact_lock(4000000001);--> statement-breakpoint
ALTER TABLE "map_points" ADD COLUMN "left" double precision;--> statement-breakpoint
ALTER TABLE "map_points" ADD COLUMN "holder_march_id" uuid;--> statement-breakpoint
ALTER TABLE "map_points" ADD COLUMN "holder" jsonb;--> statement-breakpoint
ALTER TABLE "map_points" ADD CONSTRAINT "map_points_holder_march_id_marches_id_fk" FOREIGN KEY ("holder_march_id") REFERENCES "public"."marches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "map_points" ADD CONSTRAINT "map_points_holder_march_id_unique" UNIQUE("holder_march_id");--> statement-breakpoint
ALTER TABLE "map_points" ADD CONSTRAINT "map_points_holder" CHECK (("map_points"."holder" is null) = ("map_points"."holder_march_id" is null)
                and ("map_points"."holder" is null or "map_points"."left" is not null));--> statement-breakpoint
ALTER TABLE "marches" ADD CONSTRAINT "marches_leaves_node" CHECK ("marches"."result" is null or "marches"."gather" is null or not "marches"."gather" ? 'holds');--> statement-breakpoint
INSERT INTO "arrivals" ("id", "kind", "rank", "due_at", "world_id", "point_id", "detail_id")
SELECT "id", 'node-march', 40, "arrives_at", "world_id",
    CASE WHEN "arrives_at" > clock_timestamp() + interval '5 seconds' THEN 'node:' || "node_id"
        ELSE 'node:' || "node_id" || ':' || "id" END,
    "id"
FROM "marches" WHERE "node_id" IS NOT NULL AND "result" IS NULL;--> statement-breakpoint
INSERT INTO "arrival_bases" ("arrival_id", "base_id", "due_at", "rank")
SELECT "id", "base_id", "arrives_at", 40 FROM "marches"
WHERE "node_id" IS NOT NULL AND "result" IS NULL;--> statement-breakpoint
DELETE FROM "node_arrivals";--> statement-breakpoint
ALTER TABLE "node_arrivals" ADD CONSTRAINT "node_arrivals_deployment" CHECK (false);