CREATE TABLE "marches" (
	"id" uuid PRIMARY KEY NOT NULL,
	"base_id" uuid NOT NULL,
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
ALTER TABLE "marches" ADD CONSTRAINT "marches_base_id_bases_id_fk" FOREIGN KEY ("base_id") REFERENCES "public"."bases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "marches_base_id_idx" ON "marches" USING btree ("base_id");