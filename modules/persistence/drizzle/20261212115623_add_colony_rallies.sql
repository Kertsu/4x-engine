ALTER TABLE "colony_attacks" ALTER COLUMN "army" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "colony_attacks" ALTER COLUMN "modifiers" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "colony_attacks" ALTER COLUMN "load_percent" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "colony_attacks" ADD COLUMN "rally_id" uuid;--> statement-breakpoint
ALTER TABLE "colony_attacks" ADD CONSTRAINT "colony_attacks_rally_id_rallies_id_fk" FOREIGN KEY ("rally_id") REFERENCES "public"."rallies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "colony_attacks" ADD CONSTRAINT "colony_attacks_deployment" CHECK (("colony_attacks"."rally_id" is null and "colony_attacks"."army" is not null and "colony_attacks"."modifiers" is not null and "colony_attacks"."load_percent" is not null)
                or ("colony_attacks"."rally_id" = "colony_attacks"."march_id" and "colony_attacks"."rally_id" is not null and "colony_attacks"."army" is null and "colony_attacks"."modifiers" is null and "colony_attacks"."load_percent" is null));