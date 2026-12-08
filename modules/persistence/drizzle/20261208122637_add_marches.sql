CREATE TABLE "marches" (
	"id" uuid PRIMARY KEY NOT NULL,
	"colony_id" uuid NOT NULL,
	"encounter_id" text NOT NULL,
	"level" integer NOT NULL,
	"army" jsonb NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"arrives_at" timestamp with time zone NOT NULL,
	"returns_at" timestamp with time zone NOT NULL,
	"result" jsonb,
	"returned" boolean NOT NULL
);
--> statement-breakpoint
ALTER TABLE "marches" ADD CONSTRAINT "marches_colony_id_colonies_id_fk" FOREIGN KEY ("colony_id") REFERENCES "public"."colonies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "marches_colony_id_idx" ON "marches" USING btree ("colony_id");