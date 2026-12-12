CREATE TABLE "receipt_void_cursors" (
	"provider" text PRIMARY KEY NOT NULL,
	"through" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "unmatched_receipt_voids" (
	"provider" text NOT NULL,
	"transaction_id" text NOT NULL,
	"voided_at" timestamp with time zone NOT NULL,
	CONSTRAINT "unmatched_receipt_voids_provider_transaction_id_pk" PRIMARY KEY("provider","transaction_id")
);
--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "refund_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "event_claims" ADD COLUMN "alliance_id" uuid;--> statement-breakpoint
ALTER TABLE "event_claims" ADD COLUMN "credit" jsonb;--> statement-breakpoint
ALTER TABLE "quest_progress" ADD COLUMN "step_credits" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "receipts" ADD COLUMN "debt_paid" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "receipts" ADD COLUMN "voided_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "receipts" ADD COLUMN "unrecovered_items" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
CREATE INDEX "event_claims_window_alliance_idx" ON "event_claims" USING btree ("window_id","alliance_id") WHERE "event_claims"."alliance_id" is not null;