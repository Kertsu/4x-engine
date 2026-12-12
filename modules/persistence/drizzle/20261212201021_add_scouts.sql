CREATE TABLE "scouts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"sender_colony_id" uuid NOT NULL,
	"target_colony_id" uuid NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"arrives_at" timestamp with time zone NOT NULL,
	"returns_at" timestamp with time zone NOT NULL,
	"recalled_at" timestamp with time zone,
	"result" jsonb
);
--> statement-breakpoint
ALTER TABLE "scouts" ADD CONSTRAINT "scouts_sender_colony_id_colonies_id_fk" FOREIGN KEY ("sender_colony_id") REFERENCES "public"."colonies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "scouts" ADD CONSTRAINT "scouts_target_colony_id_colonies_id_fk" FOREIGN KEY ("target_colony_id") REFERENCES "public"."colonies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "scouts_sender_arrives_at_idx" ON "scouts" USING btree ("sender_colony_id","arrives_at");--> statement-breakpoint
CREATE INDEX "scouts_target_arrives_at_idx" ON "scouts" USING btree ("target_colony_id","arrives_at");--> statement-breakpoint
CREATE INDEX "scouts_returns_at_idx" ON "scouts" USING btree ("returns_at");