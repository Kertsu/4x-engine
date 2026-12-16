ALTER TABLE "alliances" ADD COLUMN "group_id" text;--> statement-breakpoint
UPDATE alliances SET group_id = bases.profile_group_id FROM bases WHERE bases.id = alliances.leader_base_id;
