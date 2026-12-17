-- Every arrival at a spawn or node needs the map it is on, and nothing fills one in: dev data is
-- wiped instead (#266).
DO $$ BEGIN
    IF EXISTS (SELECT FROM "spawn_arrivals") OR EXISTS (SELECT FROM "node_arrivals") THEN
        RAISE EXCEPTION 'Spawns and nodes now have a state per world: empty the database before this migration.';
    END IF;
END $$;--> statement-breakpoint
DROP INDEX "node_arrivals_node_id_arrives_at_idx";--> statement-breakpoint
DROP INDEX "spawn_arrivals_spawn_id_arrives_at_idx";--> statement-breakpoint
ALTER TABLE "node_arrivals" ADD COLUMN "world_id" uuid NOT NULL;--> statement-breakpoint
ALTER TABLE "spawn_arrivals" ADD COLUMN "world_id" uuid NOT NULL;--> statement-breakpoint
CREATE INDEX "node_arrivals_point_arrives_at_idx" ON "node_arrivals" USING btree ("world_id","node_id","arrives_at");--> statement-breakpoint
CREATE INDEX "spawn_arrivals_point_arrives_at_idx" ON "spawn_arrivals" USING btree ("world_id","spawn_id","arrives_at");