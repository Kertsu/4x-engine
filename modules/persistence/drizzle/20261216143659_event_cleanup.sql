ALTER TABLE "event_results" ADD COLUMN "rankings" text DEFAULT 'kept' NOT NULL;--> statement-breakpoint
CREATE INDEX "event_progress_delivered_idx" ON "event_progress" USING btree ("window_id") WHERE "event_progress"."delivered";--> statement-breakpoint
CREATE INDEX "event_results_rankings_idx" ON "event_results" USING btree ("rankings","ends_at") WHERE "event_results"."rankings" <> 'deleted';