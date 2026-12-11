CREATE TABLE "event_alliance_points" (
	"colony_id" uuid NOT NULL,
	"window_id" text NOT NULL,
	"alliance_id" uuid NOT NULL,
	"points" bigint NOT NULL,
	CONSTRAINT "event_alliance_points_colony_id_window_id_alliance_id_pk" PRIMARY KEY("colony_id","window_id","alliance_id")
);
--> statement-breakpoint
ALTER TABLE "event_claims" DROP CONSTRAINT "event_claims_colony_id_window_id_tier_pk";--> statement-breakpoint
ALTER TABLE "event_claims" ADD COLUMN "scope" text DEFAULT 'personal' NOT NULL;--> statement-breakpoint
ALTER TABLE "event_claims" ADD CONSTRAINT "event_claims_colony_id_window_id_scope_tier_pk" PRIMARY KEY("colony_id","window_id","scope","tier");--> statement-breakpoint
ALTER TABLE "event_alliance_points" ADD CONSTRAINT "event_alliance_points_colony_id_colonies_id_fk" FOREIGN KEY ("colony_id") REFERENCES "public"."colonies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "event_alliance_points_alliance_idx" ON "event_alliance_points" USING btree ("alliance_id","window_id");