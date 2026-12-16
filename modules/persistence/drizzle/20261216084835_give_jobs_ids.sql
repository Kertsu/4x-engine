ALTER TABLE "queue_jobs" DROP CONSTRAINT "queue_jobs_base_id_kind_position_pk";--> statement-breakpoint
ALTER TABLE "queue_jobs" ADD COLUMN "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
CREATE INDEX "queue_jobs_base_id_idx" ON "queue_jobs" USING btree ("base_id");