CREATE TABLE "base_groups" (
	"base_id" uuid NOT NULL,
	"group_id" text NOT NULL,
	"joined_at" timestamp with time zone NOT NULL,
	"left_at" timestamp with time zone,
	CONSTRAINT "base_groups_base_id_joined_at_pk" PRIMARY KEY("base_id","joined_at")
);
--> statement-breakpoint
CREATE TABLE "event_group_points" (
	"base_id" uuid NOT NULL,
	"window_id" text NOT NULL,
	"group_id" text NOT NULL,
	"points" bigint NOT NULL,
	CONSTRAINT "event_group_points_base_id_window_id_group_id_pk" PRIMARY KEY("base_id","window_id","group_id")
);
--> statement-breakpoint
ALTER TABLE "event_results" ADD COLUMN "group" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "base_groups" ADD CONSTRAINT "base_groups_base_id_bases_id_fk" FOREIGN KEY ("base_id") REFERENCES "public"."bases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "event_group_points" ADD CONSTRAINT "event_group_points_base_id_bases_id_fk" FOREIGN KEY ("base_id") REFERENCES "public"."bases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "base_groups_current_key" ON "base_groups" USING btree ("base_id") WHERE "base_groups"."left_at" is null;--> statement-breakpoint
CREATE INDEX "event_group_points_window_idx" ON "event_group_points" USING btree ("window_id","group_id");