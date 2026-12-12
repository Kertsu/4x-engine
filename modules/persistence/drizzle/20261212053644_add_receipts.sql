CREATE TABLE "receipts" (
	"provider" text NOT NULL,
	"transaction_id" text NOT NULL,
	"status" text NOT NULL,
	"product_id" text NOT NULL,
	"account_id" uuid NOT NULL,
	"colony_id" uuid NOT NULL,
	"granted_at" timestamp with time zone NOT NULL,
	"amounts" jsonb NOT NULL,
	"items" jsonb NOT NULL,
	"event_points" jsonb NOT NULL,
	"quest_progress" jsonb NOT NULL,
	CONSTRAINT "receipts_provider_transaction_id_pk" PRIMARY KEY("provider","transaction_id")
);
--> statement-breakpoint
ALTER TABLE "receipts" ADD CONSTRAINT "receipts_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "receipts" ADD CONSTRAINT "receipts_colony_id_colonies_id_fk" FOREIGN KEY ("colony_id") REFERENCES "public"."colonies"("id") ON DELETE no action ON UPDATE no action;