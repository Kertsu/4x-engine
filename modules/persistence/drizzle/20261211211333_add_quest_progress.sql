CREATE TABLE "quest_progress" (
	"base_id" uuid NOT NULL,
	"quest_id" text NOT NULL,
	"period_start" timestamp with time zone NOT NULL,
	"period_end" timestamp with time zone,
	"points" jsonb NOT NULL,
	"claimed_steps" jsonb NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "quest_progress_base_id_quest_id_period_start_pk" PRIMARY KEY("base_id","quest_id","period_start")
);
--> statement-breakpoint
ALTER TABLE "quest_progress" ADD CONSTRAINT "quest_progress_base_id_bases_id_fk" FOREIGN KEY ("base_id") REFERENCES "public"."bases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "quest_progress_period_end_idx" ON "quest_progress" USING btree ("period_end") WHERE "quest_progress"."period_end" is not null;