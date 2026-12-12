DROP INDEX "reinforcements_active_pair_idx";--> statement-breakpoint
ALTER TABLE "reinforcements" ADD COLUMN "defences" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
CREATE INDEX "reinforcements_host_idx" ON "reinforcements" USING btree ("host_colony_id");