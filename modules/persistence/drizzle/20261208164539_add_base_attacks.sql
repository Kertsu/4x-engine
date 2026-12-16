CREATE TABLE "base_attacks" (
	"march_id" uuid PRIMARY KEY NOT NULL,
	"defender_base_id" uuid NOT NULL,
	"attacker_base_id" uuid NOT NULL,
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
ALTER TABLE "marches" ADD COLUMN "target_base_id" uuid;--> statement-breakpoint
ALTER TABLE "base_attacks" ADD CONSTRAINT "base_attacks_defender_base_id_bases_id_fk" FOREIGN KEY ("defender_base_id") REFERENCES "public"."bases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "base_attacks_defender_base_id_idx" ON "base_attacks" USING btree ("defender_base_id");