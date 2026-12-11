CREATE TABLE "matches" (
	"id" uuid PRIMARY KEY NOT NULL,
	"format_id" text NOT NULL,
	"group_ids" jsonb NOT NULL,
	"window_ids" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
