CREATE TABLE "alliance_announcements" (
	"id" uuid PRIMARY KEY NOT NULL,
	"alliance_id" uuid NOT NULL,
	"author_base_id" uuid NOT NULL,
	"text" text NOT NULL,
	"posted_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "alliance_announcements" ADD CONSTRAINT "alliance_announcements_alliance_id_alliances_id_fk" FOREIGN KEY ("alliance_id") REFERENCES "public"."alliances"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alliance_announcements" ADD CONSTRAINT "alliance_announcements_author_base_id_bases_id_fk" FOREIGN KEY ("author_base_id") REFERENCES "public"."bases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "alliance_announcements_feed_idx" ON "alliance_announcements" USING btree ("alliance_id","posted_at","id");