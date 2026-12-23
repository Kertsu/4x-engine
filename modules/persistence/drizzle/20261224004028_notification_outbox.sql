CREATE TABLE "notification_intents" (
	"id" uuid PRIMARY KEY NOT NULL,
	"source_key" text NOT NULL,
	"trigger" text NOT NULL,
	"account_id" uuid NOT NULL,
	"base_id" uuid NOT NULL,
	"world_id" uuid NOT NULL,
	"data" jsonb NOT NULL,
	"status" text NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"claim_id" uuid,
	"last_sent_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "notification_intents_source_key_key" UNIQUE("source_key"),
	CONSTRAINT "notification_intents_status_check" CHECK ("notification_intents"."status" in ('pending', 'sending', 'sent', 'skipped', 'failed')),
	CONSTRAINT "notification_intents_finished_check" CHECK (("notification_intents"."finished_at" is null) = ("notification_intents"."status" in ('pending', 'sending')))
);
--> statement-breakpoint
CREATE INDEX "notification_intents_due_at_idx" ON "notification_intents" USING btree ("due_at") WHERE "notification_intents"."status" in ('pending', 'sending');--> statement-breakpoint
CREATE INDEX "notification_intents_finished_at_idx" ON "notification_intents" USING btree ("finished_at") WHERE "notification_intents"."finished_at" is not null;