CREATE TABLE "node_arrivals" (
	"march_id" uuid PRIMARY KEY NOT NULL,
	"node_id" text NOT NULL,
	"colony_id" uuid NOT NULL,
	"arrives_at" timestamp with time zone NOT NULL,
	"army" jsonb NOT NULL,
	"modifiers" jsonb NOT NULL,
	"load_percent" double precision NOT NULL,
	"speed_percent" double precision NOT NULL,
	"recalled_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "marches" ADD COLUMN "node_id" text;--> statement-breakpoint
ALTER TABLE "marches" ADD COLUMN "gather" jsonb;--> statement-breakpoint
CREATE INDEX "node_arrivals_node_id_arrives_at_idx" ON "node_arrivals" USING btree ("node_id","arrives_at");