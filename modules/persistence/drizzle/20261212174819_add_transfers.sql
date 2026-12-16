CREATE TABLE "transfers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"from_base_id" uuid NOT NULL,
	"to_base_id" uuid NOT NULL,
	"sent" jsonb NOT NULL,
	"delivered" jsonb NOT NULL,
	"sent_at" timestamp with time zone NOT NULL,
	"arrives_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_from_base_id_bases_id_fk" FOREIGN KEY ("from_base_id") REFERENCES "public"."bases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_to_base_id_bases_id_fk" FOREIGN KEY ("to_base_id") REFERENCES "public"."bases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "transfers_from_arrives_at_idx" ON "transfers" USING btree ("from_base_id","arrives_at");--> statement-breakpoint
CREATE INDEX "transfers_to_arrives_at_idx" ON "transfers" USING btree ("to_base_id","arrives_at");--> statement-breakpoint
CREATE INDEX "transfers_arrives_at_idx" ON "transfers" USING btree ("arrives_at");