CREATE TABLE "colony_profile_history" (
	"colony_id" uuid NOT NULL,
	"replaced_at" timestamp with time zone NOT NULL,
	"name" text NOT NULL,
	"avatar" text NOT NULL,
	CONSTRAINT "colony_profile_history_colony_id_replaced_at_pk" PRIMARY KEY("colony_id","replaced_at")
);
--> statement-breakpoint
ALTER TABLE "marches" ADD COLUMN "rally_participant_colony_ids" uuid[];--> statement-breakpoint
ALTER TABLE "colony_profile_history" ADD CONSTRAINT "colony_profile_history_colony_id_colonies_id_fk" FOREIGN KEY ("colony_id") REFERENCES "public"."colonies"("id") ON DELETE no action ON UPDATE no action;