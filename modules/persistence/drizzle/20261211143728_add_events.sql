CREATE TABLE "event_claims" (
	"colony_id" uuid NOT NULL,
	"window_id" uuid NOT NULL,
	"tier" integer NOT NULL,
	CONSTRAINT "event_claims_colony_id_window_id_tier_pk" PRIMARY KEY("colony_id","window_id","tier")
);
--> statement-breakpoint
CREATE TABLE "event_progress" (
	"colony_id" uuid NOT NULL,
	"window_id" uuid NOT NULL,
	"points" bigint NOT NULL,
	"delivered" boolean NOT NULL,
	CONSTRAINT "event_progress_colony_id_window_id_pk" PRIMARY KEY("colony_id","window_id")
);
--> statement-breakpoint
CREATE TABLE "event_windows" (
	"id" uuid PRIMARY KEY NOT NULL,
	"template_id" text NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "event_claims" ADD CONSTRAINT "event_claims_colony_id_colonies_id_fk" FOREIGN KEY ("colony_id") REFERENCES "public"."colonies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "event_claims" ADD CONSTRAINT "event_claims_window_id_event_windows_id_fk" FOREIGN KEY ("window_id") REFERENCES "public"."event_windows"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "event_progress" ADD CONSTRAINT "event_progress_colony_id_colonies_id_fk" FOREIGN KEY ("colony_id") REFERENCES "public"."colonies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "event_progress" ADD CONSTRAINT "event_progress_window_id_event_windows_id_fk" FOREIGN KEY ("window_id") REFERENCES "public"."event_windows"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "event_progress_undelivered_idx" ON "event_progress" USING btree ("colony_id") WHERE "event_progress"."delivered" = false;--> statement-breakpoint
CREATE INDEX "event_windows_ends_at_idx" ON "event_windows" USING btree ("ends_at");