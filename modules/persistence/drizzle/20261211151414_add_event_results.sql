CREATE TABLE "event_results" (
	"window_id" text PRIMARY KEY NOT NULL,
	"finalized_at" timestamp with time zone NOT NULL,
	"personal" jsonb NOT NULL,
	"alliance" jsonb NOT NULL
);
