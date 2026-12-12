CREATE TABLE "reinforcements" (
	"id" uuid PRIMARY KEY NOT NULL,
	"sender_colony_id" uuid NOT NULL,
	"host_colony_id" uuid NOT NULL,
	"army" jsonb NOT NULL,
	"modifiers" jsonb NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"arrives_at" timestamp with time zone NOT NULL,
	"recalled_at" timestamp with time zone,
	"returns_at" timestamp with time zone,
	"returned" boolean DEFAULT false NOT NULL,
	CONSTRAINT "reinforcements_recall_times" CHECK (("reinforcements"."recalled_at" is null) = ("reinforcements"."returns_at" is null))
);
--> statement-breakpoint
ALTER TABLE "reinforcements" ADD CONSTRAINT "reinforcements_sender_colony_id_colonies_id_fk" FOREIGN KEY ("sender_colony_id") REFERENCES "public"."colonies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reinforcements" ADD CONSTRAINT "reinforcements_host_colony_id_colonies_id_fk" FOREIGN KEY ("host_colony_id") REFERENCES "public"."colonies"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "reinforcements_active_pair_idx" ON "reinforcements" USING btree ("host_colony_id","sender_colony_id") WHERE "reinforcements"."recalled_at" is null;--> statement-breakpoint
CREATE INDEX "reinforcements_sender_idx" ON "reinforcements" USING btree ("sender_colony_id");--> statement-breakpoint
CREATE INDEX "reinforcements_returns_at_idx" ON "reinforcements" USING btree ("returns_at") WHERE "reinforcements"."returns_at" is not null;