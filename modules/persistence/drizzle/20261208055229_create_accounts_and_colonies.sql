CREATE TABLE "accounts" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "colonies" (
	"id" uuid PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"resources" jsonb NOT NULL,
	"resources_at" timestamp with time zone NOT NULL,
	"buildings" jsonb NOT NULL,
	"build_building_id" text,
	"build_target_level" integer,
	"build_started_at" timestamp with time zone,
	"build_ends_at" timestamp with time zone,
	"version" integer NOT NULL,
	CONSTRAINT "colonies_account_id_unique" UNIQUE("account_id")
);
--> statement-breakpoint
ALTER TABLE "colonies" ADD CONSTRAINT "colonies_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;