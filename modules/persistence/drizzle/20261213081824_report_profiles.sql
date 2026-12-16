CREATE TABLE "base_profile_history" (
	"base_id" uuid NOT NULL,
	"replaced_at" timestamp with time zone NOT NULL,
	"name" text NOT NULL,
	"avatar" text NOT NULL,
	CONSTRAINT "base_profile_history_base_id_replaced_at_pk" PRIMARY KEY("base_id","replaced_at")
);
--> statement-breakpoint
ALTER TABLE "marches" ADD COLUMN "rally_participant_base_ids" uuid[];--> statement-breakpoint
ALTER TABLE "base_profile_history" ADD CONSTRAINT "base_profile_history_base_id_bases_id_fk" FOREIGN KEY ("base_id") REFERENCES "public"."bases"("id") ON DELETE no action ON UPDATE no action;