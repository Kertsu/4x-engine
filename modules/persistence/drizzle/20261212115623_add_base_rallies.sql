ALTER TABLE "base_attacks" ALTER COLUMN "army" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "base_attacks" ALTER COLUMN "modifiers" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "base_attacks" ALTER COLUMN "load_percent" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "base_attacks" ADD COLUMN "rally_id" uuid;--> statement-breakpoint
ALTER TABLE "base_attacks" ADD CONSTRAINT "base_attacks_rally_id_rallies_id_fk" FOREIGN KEY ("rally_id") REFERENCES "public"."rallies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "base_attacks" ADD CONSTRAINT "base_attacks_deployment" CHECK (("base_attacks"."rally_id" is null and "base_attacks"."army" is not null and "base_attacks"."modifiers" is not null and "base_attacks"."load_percent" is not null)
                or ("base_attacks"."rally_id" = "base_attacks"."march_id" and "base_attacks"."rally_id" is not null and "base_attacks"."army" is null and "base_attacks"."modifiers" is null and "base_attacks"."load_percent" is null));