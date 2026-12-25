CREATE TABLE "base_commanders" (
	"base_id" uuid NOT NULL,
	"commander_id" text NOT NULL,
	"unlocked_at" timestamp with time zone NOT NULL,
	CONSTRAINT "base_commanders_base_id_commander_id_pk" PRIMARY KEY("base_id","commander_id")
);
--> statement-breakpoint
ALTER TABLE "base_commanders" ADD CONSTRAINT "base_commanders_base_id_bases_id_fk" FOREIGN KEY ("base_id") REFERENCES "public"."bases"("id") ON DELETE cascade ON UPDATE no action;