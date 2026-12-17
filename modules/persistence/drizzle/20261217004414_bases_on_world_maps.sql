-- Every base, march and rally needs the map it is on, and nothing fills one in: dev data is
-- wiped instead (#266).
DO $$ BEGIN
    IF EXISTS (SELECT FROM "bases") OR EXISTS (SELECT FROM "rallies") THEN
        RAISE EXCEPTION 'Bases now stand on their world''s map: empty the database before this migration.';
    END IF;
END $$;--> statement-breakpoint
ALTER TABLE "bases" DROP CONSTRAINT "bases_position_key";--> statement-breakpoint
ALTER TABLE "bases" ADD COLUMN "map_world_id" uuid NOT NULL;--> statement-breakpoint
ALTER TABLE "marches" ADD COLUMN "world_id" uuid NOT NULL;--> statement-breakpoint
ALTER TABLE "rallies" ADD COLUMN "world_id" uuid NOT NULL;--> statement-breakpoint
ALTER TABLE "bases" ADD CONSTRAINT "bases_map_world_id_worlds_id_fk" FOREIGN KEY ("map_world_id") REFERENCES "public"."worlds"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bases" ADD CONSTRAINT "bases_position_key" UNIQUE("map_world_id","x","y");