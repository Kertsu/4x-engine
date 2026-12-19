CREATE TABLE "account_bans" (
	"id" uuid PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"from" timestamp with time zone NOT NULL,
	"until" timestamp with time zone,
	"reason_code" text NOT NULL,
	"note" text,
	"actor" text NOT NULL,
	"lifted_at" timestamp with time zone,
	CONSTRAINT "account_bans_until_after_from" CHECK ("account_bans"."until" is null or "account_bans"."until" > "account_bans"."from")
);
--> statement-breakpoint
ALTER TABLE "account_bans" ADD CONSTRAINT "account_bans_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_bans_account_id_idx" ON "account_bans" USING btree ("account_id");