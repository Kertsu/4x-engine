CREATE TABLE "colony_groups" (
	"colony_id" uuid NOT NULL,
	"group_id" text NOT NULL,
	"joined_at" timestamp with time zone NOT NULL,
	"left_at" timestamp with time zone,
	CONSTRAINT "colony_groups_colony_id_joined_at_pk" PRIMARY KEY("colony_id","joined_at")
);
--> statement-breakpoint
CREATE TABLE "event_group_points" (
	"colony_id" uuid NOT NULL,
	"window_id" text NOT NULL,
	"group_id" text NOT NULL,
	"points" bigint NOT NULL,
	CONSTRAINT "event_group_points_colony_id_window_id_group_id_pk" PRIMARY KEY("colony_id","window_id","group_id")
);
--> statement-breakpoint
ALTER TABLE "event_results" ADD COLUMN "group" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "colony_groups" ADD CONSTRAINT "colony_groups_colony_id_colonies_id_fk" FOREIGN KEY ("colony_id") REFERENCES "public"."colonies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "event_group_points" ADD CONSTRAINT "event_group_points_colony_id_colonies_id_fk" FOREIGN KEY ("colony_id") REFERENCES "public"."colonies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "colony_groups_current_key" ON "colony_groups" USING btree ("colony_id") WHERE "colony_groups"."left_at" is null;--> statement-breakpoint
CREATE INDEX "event_group_points_window_idx" ON "event_group_points" USING btree ("window_id","group_id");