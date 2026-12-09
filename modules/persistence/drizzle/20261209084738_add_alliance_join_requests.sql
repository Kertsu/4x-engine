CREATE TABLE "alliance_join_requests" (
	"colony_id" uuid PRIMARY KEY NOT NULL,
	"alliance_id" uuid NOT NULL,
	"requested_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "alliance_join_requests" ADD CONSTRAINT "alliance_join_requests_colony_id_colonies_id_fk" FOREIGN KEY ("colony_id") REFERENCES "public"."colonies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "alliance_join_requests_alliance_id_idx" ON "alliance_join_requests" USING btree ("alliance_id");