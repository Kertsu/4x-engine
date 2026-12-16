ALTER TABLE "bases" DROP CONSTRAINT "bases_account_id_unique";--> statement-breakpoint
ALTER TABLE "bases" ADD CONSTRAINT "bases_account_world_key" UNIQUE("account_id","home_world_id");