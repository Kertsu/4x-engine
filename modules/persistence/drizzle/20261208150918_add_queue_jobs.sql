CREATE TABLE "queue_jobs" (
	"colony_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"position" integer NOT NULL,
	"target" text NOT NULL,
	"amount" integer NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	CONSTRAINT "queue_jobs_colony_id_kind_position_pk" PRIMARY KEY("colony_id","kind","position")
);
--> statement-breakpoint
ALTER TABLE "queue_jobs" ADD CONSTRAINT "queue_jobs_colony_id_colonies_id_fk" FOREIGN KEY ("colony_id") REFERENCES "public"."colonies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- Move each colony's single build and training job into queue_jobs before the next migration drops their columns.
INSERT INTO "queue_jobs" ("colony_id", "kind", "position", "target", "amount", "started_at", "ends_at")
SELECT "id", 'build', 0, "build_building_id", "build_target_level", "build_started_at", "build_ends_at"
FROM "colonies" WHERE "build_building_id" IS NOT NULL;--> statement-breakpoint
INSERT INTO "queue_jobs" ("colony_id", "kind", "position", "target", "amount", "started_at", "ends_at")
SELECT "id", 'training', 0, "train_unit_id", "train_count", "train_started_at", "train_ends_at"
FROM "colonies" WHERE "train_unit_id" IS NOT NULL;
