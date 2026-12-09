CREATE TABLE "alliance_role_stints" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"colony_id" uuid NOT NULL,
	"alliance_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"role_id" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"claims" jsonb DEFAULT '{"through":0,"individual":[]}'::jsonb NOT NULL
);
--> statement-breakpoint
INSERT INTO "alliance_role_stints" ("colony_id", "alliance_id", "kind", "role_id", "started_at")
SELECT ranks."colony_id", ranks."alliance_id", seat.kind, seat.role_id,
	date_trunc('milliseconds', statement_timestamp())
FROM "alliance_member_ranks" AS ranks
CROSS JOIN LATERAL (VALUES ('rank', ranks."rank_id"), ('title', ranks."title_id")) AS seat(kind, role_id)
WHERE seat.role_id IS NOT NULL;
--> statement-breakpoint
DROP TABLE "alliance_member_ranks" CASCADE;--> statement-breakpoint
ALTER TABLE "alliance_role_stints" ADD CONSTRAINT "alliance_role_stints_colony_id_colonies_id_fk" FOREIGN KEY ("colony_id") REFERENCES "public"."colonies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "alliance_role_stints_current_key" ON "alliance_role_stints" USING btree ("colony_id","kind") WHERE "alliance_role_stints"."ended_at" is null;--> statement-breakpoint
CREATE INDEX "alliance_role_stints_colony_end_idx" ON "alliance_role_stints" USING btree ("colony_id","ended_at");--> statement-breakpoint
CREATE INDEX "alliance_role_stints_active_alliance_idx" ON "alliance_role_stints" USING btree ("alliance_id") WHERE "alliance_role_stints"."ended_at" is null;--> statement-breakpoint
CREATE INDEX "alliance_role_stints_end_idx" ON "alliance_role_stints" USING btree ("ended_at") WHERE "alliance_role_stints"."ended_at" is not null;
