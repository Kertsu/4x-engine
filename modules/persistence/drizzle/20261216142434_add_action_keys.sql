CREATE TABLE "action_keys" (
	"account_id" uuid NOT NULL,
	"key" uuid NOT NULL,
	"request_hash" text NOT NULL,
	"result" json,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "action_keys_account_id_key_pk" PRIMARY KEY("account_id","key")
);
--> statement-breakpoint
CREATE INDEX "action_keys_created_at_idx" ON "action_keys" USING btree ("created_at");