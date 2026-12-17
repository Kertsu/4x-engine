CREATE TABLE "event_passed_windows" (
	"kind" text NOT NULL,
	"source_id" text NOT NULL,
	"since" timestamp with time zone NOT NULL,
	"through" timestamp with time zone NOT NULL,
	CONSTRAINT "event_passed_windows_kind_source_id_pk" PRIMARY KEY("kind","source_id"),
	CONSTRAINT "event_passed_windows_kind" CHECK ("event_passed_windows"."kind" in ('window', 'schedule')),
	CONSTRAINT "event_passed_windows_span" CHECK ("event_passed_windows"."since" < "event_passed_windows"."through")
);
