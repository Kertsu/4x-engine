-- Every base needs a home world, and nothing fills one in: dev data is wiped instead (#265).
DO $$ BEGIN
    IF EXISTS (SELECT FROM "bases") OR EXISTS (SELECT FROM "alliances") THEN
        RAISE EXCEPTION 'Bases now belong to worlds: empty the database before this migration.';
    END IF;
END $$;--> statement-breakpoint
CREATE TABLE "worlds" (
	"id" uuid PRIMARY KEY NOT NULL,
	"number" integer NOT NULL,
	"name" text NOT NULL,
	"opened_at" timestamp with time zone NOT NULL,
	CONSTRAINT "worlds_number_key" UNIQUE("number")
);
--> statement-breakpoint
ALTER TABLE "base_worlds" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "base_worlds" CASCADE;--> statement-breakpoint
DROP INDEX "alliances_name_key";--> statement-breakpoint
DROP INDEX "alliances_tag_key";--> statement-breakpoint
DROP INDEX "bases_profile_name_key";--> statement-breakpoint
ALTER TABLE "alliances" ALTER COLUMN "world_id" SET DATA TYPE uuid USING "world_id"::uuid;--> statement-breakpoint
ALTER TABLE "alliances" ALTER COLUMN "world_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "bases" ADD COLUMN "home_world_id" uuid NOT NULL;--> statement-breakpoint
ALTER TABLE "alliances" ADD CONSTRAINT "alliances_world_id_worlds_id_fk" FOREIGN KEY ("world_id") REFERENCES "public"."worlds"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bases" ADD CONSTRAINT "bases_home_world_id_worlds_id_fk" FOREIGN KEY ("home_world_id") REFERENCES "public"."worlds"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "alliances_name_key" ON "alliances" USING btree ("world_id",lower(trim("name") collate pg_c_utf8));--> statement-breakpoint
CREATE UNIQUE INDEX "alliances_tag_key" ON "alliances" USING btree ("world_id",lower("tag" collate pg_c_utf8)) WHERE "alliances"."tag" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "bases_profile_name_key" ON "bases" USING btree ("home_world_id",lower(trim("name") collate pg_c_utf8));--> statement-breakpoint
ALTER TABLE "bases" DROP COLUMN "profile_world_id";