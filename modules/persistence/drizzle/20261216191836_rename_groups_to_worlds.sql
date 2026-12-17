ALTER TABLE "base_groups" RENAME TO "base_worlds";--> statement-breakpoint
ALTER TABLE "event_group_points" RENAME TO "event_world_points";--> statement-breakpoint
ALTER TABLE "alliances" RENAME COLUMN "group_id" TO "world_id";--> statement-breakpoint
ALTER TABLE "base_worlds" RENAME COLUMN "group_id" TO "world_id";--> statement-breakpoint
ALTER TABLE "bases" RENAME COLUMN "profile_group_id" TO "profile_world_id";--> statement-breakpoint
ALTER TABLE "event_world_points" RENAME COLUMN "group_id" TO "world_id";--> statement-breakpoint
ALTER TABLE "matches" RENAME COLUMN "group_ids" TO "world_ids";--> statement-breakpoint
ALTER TABLE "base_worlds" DROP CONSTRAINT "base_groups_base_id_bases_id_fk";
--> statement-breakpoint
ALTER TABLE "event_world_points" DROP CONSTRAINT "event_group_points_base_id_bases_id_fk";
--> statement-breakpoint
DROP INDEX "base_groups_current_key";--> statement-breakpoint
DROP INDEX "event_group_points_window_idx";--> statement-breakpoint
DROP INDEX "alliances_name_key";--> statement-breakpoint
DROP INDEX "alliances_tag_key";--> statement-breakpoint
DROP INDEX "bases_profile_name_key";--> statement-breakpoint
ALTER TABLE "base_worlds" DROP CONSTRAINT "base_groups_base_id_joined_at_pk";--> statement-breakpoint
ALTER TABLE "event_world_points" DROP CONSTRAINT "event_group_points_base_id_window_id_group_id_pk";--> statement-breakpoint
ALTER TABLE "base_worlds" ADD CONSTRAINT "base_worlds_base_id_joined_at_pk" PRIMARY KEY("base_id","joined_at");--> statement-breakpoint
ALTER TABLE "event_world_points" ADD CONSTRAINT "event_world_points_base_id_window_id_world_id_pk" PRIMARY KEY("base_id","window_id","world_id");--> statement-breakpoint
ALTER TABLE "base_worlds" ADD CONSTRAINT "base_worlds_base_id_bases_id_fk" FOREIGN KEY ("base_id") REFERENCES "public"."bases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "event_world_points" ADD CONSTRAINT "event_world_points_base_id_bases_id_fk" FOREIGN KEY ("base_id") REFERENCES "public"."bases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "base_worlds_current_key" ON "base_worlds" USING btree ("base_id") WHERE "base_worlds"."left_at" is null;--> statement-breakpoint
CREATE INDEX "event_world_points_window_idx" ON "event_world_points" USING btree ("window_id","world_id");--> statement-breakpoint
CREATE UNIQUE INDEX "alliances_name_key" ON "alliances" USING btree (coalesce("world_id", ''),lower(trim("name") collate pg_c_utf8));--> statement-breakpoint
CREATE UNIQUE INDEX "alliances_tag_key" ON "alliances" USING btree (coalesce("world_id", ''),lower("tag" collate pg_c_utf8)) WHERE "alliances"."tag" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "bases_profile_name_key" ON "bases" USING btree (coalesce("profile_world_id", ''),lower(trim("name") collate pg_c_utf8));--> statement-breakpoint
-- Frozen rankings and receipts name the scope too: "group" becomes "world".
UPDATE "event_rankings" SET "scope" = 'world' WHERE "scope" = 'group';--> statement-breakpoint
UPDATE "receipts" SET "event_points" = (
    SELECT jsonb_agg(
        CASE WHEN "entry" ? 'group'
            THEN ("entry" - 'group') || jsonb_build_object('world', "entry" -> 'group')
            ELSE "entry"
        END ORDER BY "position"
    )
    FROM jsonb_array_elements("event_points") WITH ORDINALITY AS "stored" ("entry", "position")
)
WHERE jsonb_path_exists("event_points", '$[*].group');
