ALTER TABLE "alliances" ADD COLUMN "group_id" text;--> statement-breakpoint
UPDATE alliances SET group_id = colonies.profile_group_id FROM colonies WHERE colonies.id = alliances.leader_colony_id;
