CREATE TABLE "event_slot_choices" (
	"schedule_id" uuid NOT NULL,
	"offset_seconds" integer NOT NULL,
	"template_id" text NOT NULL,
	"chosen_at" timestamp with time zone NOT NULL,
	CONSTRAINT "event_slot_choices_schedule_id_offset_seconds_chosen_at_pk" PRIMARY KEY("schedule_id","offset_seconds","chosen_at")
);
--> statement-breakpoint
ALTER TABLE "event_slot_choices" ADD CONSTRAINT "event_slot_choices_schedule_id_event_schedules_id_fk" FOREIGN KEY ("schedule_id") REFERENCES "public"."event_schedules"("id") ON DELETE cascade ON UPDATE no action;