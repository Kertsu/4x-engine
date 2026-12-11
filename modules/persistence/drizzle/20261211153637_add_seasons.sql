CREATE TABLE "seasons" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tiers" jsonb NOT NULL,
	"promote" integer NOT NULL,
	"demote" integer NOT NULL,
	"match_ids" jsonb NOT NULL,
	"phases" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"closed_at" timestamp with time zone,
	"next_tiers" jsonb
);
