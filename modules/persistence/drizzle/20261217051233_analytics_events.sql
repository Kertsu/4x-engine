CREATE TABLE "analytics_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"seq" bigserial NOT NULL,
	"kind" text NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"recorded_at" timestamp with time zone DEFAULT now() NOT NULL,
	"account_id" uuid NOT NULL,
	"base_id" uuid,
	"world_id" uuid,
	"alliance_id" uuid,
	"pack_version" text NOT NULL,
	"play_session_id" uuid,
	"attributes" jsonb NOT NULL
);
--> statement-breakpoint
CREATE INDEX "analytics_events_kind_occurred_at_idx" ON "analytics_events" USING btree ("kind","occurred_at");--> statement-breakpoint
CREATE INDEX "analytics_events_account_id_occurred_at_idx" ON "analytics_events" USING btree ("account_id","occurred_at");--> statement-breakpoint
CREATE UNIQUE INDEX "analytics_events_seq_key" ON "analytics_events" USING btree ("seq");