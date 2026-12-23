CREATE TABLE "event_definitions" (
	"hash" text PRIMARY KEY NOT NULL,
	"definition" jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE "event_window_definitions" (
	"window_id" text PRIMARY KEY NOT NULL,
	"definition_hash" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "event_window_definitions" ADD CONSTRAINT "event_window_definitions_definition_hash_event_definitions_hash_fk" FOREIGN KEY ("definition_hash") REFERENCES "public"."event_definitions"("hash") ON DELETE no action ON UPDATE no action;