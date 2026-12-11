CREATE TABLE "quest_progress" (
	"colony_id" uuid NOT NULL,
	"quest_id" text NOT NULL,
	"period_start" timestamp with time zone NOT NULL,
	"period_end" timestamp with time zone,
	"points" jsonb NOT NULL,
	"claimed_steps" jsonb NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "quest_progress_colony_id_quest_id_period_start_pk" PRIMARY KEY("colony_id","quest_id","period_start")
);
--> statement-breakpoint
ALTER TABLE "quest_progress" ADD CONSTRAINT "quest_progress_colony_id_colonies_id_fk" FOREIGN KEY ("colony_id") REFERENCES "public"."colonies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "quest_progress_period_end_idx" ON "quest_progress" USING btree ("period_end") WHERE "quest_progress"."period_end" is not null;