CREATE TABLE "scouts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"sender_base_id" uuid NOT NULL,
	"target_base_id" uuid NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"arrives_at" timestamp with time zone NOT NULL,
	"returns_at" timestamp with time zone NOT NULL,
	"recalled_at" timestamp with time zone,
	"result" jsonb
);
--> statement-breakpoint
ALTER TABLE "scouts" ADD CONSTRAINT "scouts_sender_base_id_bases_id_fk" FOREIGN KEY ("sender_base_id") REFERENCES "public"."bases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scouts" ADD CONSTRAINT "scouts_target_base_id_bases_id_fk" FOREIGN KEY ("target_base_id") REFERENCES "public"."bases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "scouts_sender_arrives_at_idx" ON "scouts" USING btree ("sender_base_id","arrives_at");--> statement-breakpoint
CREATE INDEX "scouts_target_arrives_at_idx" ON "scouts" USING btree ("target_base_id","arrives_at");--> statement-breakpoint
CREATE INDEX "scouts_returns_at_idx" ON "scouts" USING btree ("returns_at");