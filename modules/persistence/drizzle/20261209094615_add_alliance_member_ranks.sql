CREATE TABLE "alliance_member_ranks" (
	"base_id" uuid PRIMARY KEY NOT NULL,
	"alliance_id" uuid NOT NULL,
	"rank_id" text,
	"title_id" text
);
--> statement-breakpoint
ALTER TABLE "alliance_member_ranks" ADD CONSTRAINT "alliance_member_ranks_base_id_bases_id_fk" FOREIGN KEY ("base_id") REFERENCES "public"."bases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "alliance_member_ranks_alliance_id_idx" ON "alliance_member_ranks" USING btree ("alliance_id");