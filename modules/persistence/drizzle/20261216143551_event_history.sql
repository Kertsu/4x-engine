CREATE TABLE "event_rankings" (
	"window_id" text NOT NULL,
	"scope" text NOT NULL,
	"rank" integer NOT NULL,
	"id" text NOT NULL,
	"points" bigint NOT NULL,
	"reached_at" timestamp with time zone,
	"claim_ends_at" timestamp with time zone NOT NULL,
	CONSTRAINT "event_rankings_window_id_scope_rank_pk" PRIMARY KEY("window_id","scope","rank")
);
--> statement-breakpoint
DROP INDEX "event_alliance_points_alliance_idx";--> statement-breakpoint
ALTER TABLE "event_alliance_points" ADD COLUMN "window_ends_at" timestamp with time zone NOT NULL;--> statement-breakpoint
ALTER TABLE "event_results" ADD COLUMN "template_id" text NOT NULL;--> statement-breakpoint
ALTER TABLE "event_results" ADD COLUMN "starts_at" timestamp with time zone NOT NULL;--> statement-breakpoint
ALTER TABLE "event_results" ADD COLUMN "ends_at" timestamp with time zone NOT NULL;--> statement-breakpoint
ALTER TABLE "event_results" ADD COLUMN "created_at" timestamp with time zone NOT NULL;--> statement-breakpoint
ALTER TABLE "event_results" ADD COLUMN "claim_ends_at" timestamp with time zone NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "event_rankings_id_key" ON "event_rankings" USING btree ("window_id","scope","id");--> statement-breakpoint
CREATE INDEX "event_rankings_alliance_idx" ON "event_rankings" USING btree ("id","claim_ends_at") WHERE "event_rankings"."scope" = 'alliance';--> statement-breakpoint
CREATE INDEX "event_alliance_points_window_idx" ON "event_alliance_points" USING btree ("window_id","alliance_id");--> statement-breakpoint
CREATE INDEX "event_progress_window_idx" ON "event_progress" USING btree ("window_id","window_ends_at");--> statement-breakpoint
CREATE INDEX "event_alliance_points_alliance_idx" ON "event_alliance_points" USING btree ("alliance_id","window_ends_at");--> statement-breakpoint
ALTER TABLE "event_results" DROP COLUMN "personal";--> statement-breakpoint
ALTER TABLE "event_results" DROP COLUMN "alliance";--> statement-breakpoint
ALTER TABLE "event_results" DROP COLUMN "group";