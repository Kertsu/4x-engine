CREATE TABLE "colony_attacks" (
	"march_id" uuid PRIMARY KEY NOT NULL,
	"defender_colony_id" uuid NOT NULL,
	"attacker_colony_id" uuid NOT NULL,
	"arrives_at" timestamp with time zone NOT NULL,
	"army" jsonb NOT NULL,
	"modifiers" jsonb NOT NULL,
	"load_percent" double precision NOT NULL,
	"result" jsonb
);
--> statement-breakpoint
ALTER TABLE "marches" ALTER COLUMN "spawn_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "marches" ALTER COLUMN "encounter_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "marches" ALTER COLUMN "level" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "marches" ADD COLUMN "target_colony_id" uuid;--> statement-breakpoint
ALTER TABLE "colony_attacks" ADD CONSTRAINT "colony_attacks_defender_colony_id_colonies_id_fk" FOREIGN KEY ("defender_colony_id") REFERENCES "public"."colonies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "colony_attacks_defender_colony_id_idx" ON "colony_attacks" USING btree ("defender_colony_id");