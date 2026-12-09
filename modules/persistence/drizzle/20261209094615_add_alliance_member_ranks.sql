CREATE TABLE "alliance_member_ranks" (
	"colony_id" uuid PRIMARY KEY NOT NULL,
	"alliance_id" uuid NOT NULL,
	"rank_id" text,
	"title_id" text
);
--> statement-breakpoint
ALTER TABLE "alliance_member_ranks" ADD CONSTRAINT "alliance_member_ranks_colony_id_colonies_id_fk" FOREIGN KEY ("colony_id") REFERENCES "public"."colonies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "alliance_member_ranks_alliance_id_idx" ON "alliance_member_ranks" USING btree ("alliance_id");