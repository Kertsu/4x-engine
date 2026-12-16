CREATE TABLE "reinforcements" (
	"id" uuid PRIMARY KEY NOT NULL,
	"sender_base_id" uuid NOT NULL,
	"host_base_id" uuid NOT NULL,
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
ALTER TABLE "reinforcements" ADD CONSTRAINT "reinforcements_sender_base_id_bases_id_fk" FOREIGN KEY ("sender_base_id") REFERENCES "public"."bases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reinforcements" ADD CONSTRAINT "reinforcements_host_base_id_bases_id_fk" FOREIGN KEY ("host_base_id") REFERENCES "public"."bases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "reinforcements_active_pair_idx" ON "reinforcements" USING btree ("host_base_id","sender_base_id") WHERE "reinforcements"."recalled_at" is null;--> statement-breakpoint
CREATE INDEX "reinforcements_sender_idx" ON "reinforcements" USING btree ("sender_base_id");--> statement-breakpoint
CREATE INDEX "reinforcements_returns_at_idx" ON "reinforcements" USING btree ("returns_at") WHERE "reinforcements"."returns_at" is not null;