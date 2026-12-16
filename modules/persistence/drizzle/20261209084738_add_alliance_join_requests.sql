CREATE TABLE "alliance_join_requests" (
	"base_id" uuid PRIMARY KEY NOT NULL,
	"alliance_id" uuid NOT NULL,
	"requested_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "alliance_join_requests" ADD CONSTRAINT "alliance_join_requests_base_id_bases_id_fk" FOREIGN KEY ("base_id") REFERENCES "public"."bases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "alliance_join_requests_alliance_id_idx" ON "alliance_join_requests" USING btree ("alliance_id");