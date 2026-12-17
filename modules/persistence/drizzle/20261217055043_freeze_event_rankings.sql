CREATE TABLE "event_freeze_cursor" (
	"id" integer PRIMARY KEY NOT NULL,
	"frozen_through" timestamp with time zone NOT NULL,
	CONSTRAINT "event_freeze_cursor_one_row" CHECK ("event_freeze_cursor"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE "event_settle_failures" (
	"window_id" text NOT NULL,
	"base_id" uuid NOT NULL,
	"failed_since" timestamp with time zone NOT NULL,
	CONSTRAINT "event_settle_failures_window_id_base_id_pk" PRIMARY KEY("window_id","base_id")
);
