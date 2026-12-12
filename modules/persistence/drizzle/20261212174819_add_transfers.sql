CREATE TABLE "transfers" (
	"id" uuid PRIMARY KEY NOT NULL,
	"from_colony_id" uuid NOT NULL,
	"to_colony_id" uuid NOT NULL,
	"sent" jsonb NOT NULL,
	"delivered" jsonb NOT NULL,
	"sent_at" timestamp with time zone NOT NULL,
	"arrives_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_from_colony_id_colonies_id_fk" FOREIGN KEY ("from_colony_id") REFERENCES "public"."colonies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "transfers" ADD CONSTRAINT "transfers_to_colony_id_colonies_id_fk" FOREIGN KEY ("to_colony_id") REFERENCES "public"."colonies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "transfers_from_arrives_at_idx" ON "transfers" USING btree ("from_colony_id","arrives_at");--> statement-breakpoint
CREATE INDEX "transfers_to_arrives_at_idx" ON "transfers" USING btree ("to_colony_id","arrives_at");--> statement-breakpoint
CREATE INDEX "transfers_arrives_at_idx" ON "transfers" USING btree ("arrives_at");