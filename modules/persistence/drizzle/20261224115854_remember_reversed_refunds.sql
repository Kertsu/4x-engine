ALTER TABLE "receipts" ADD COLUMN "refund_told_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "receipts" ADD COLUMN "reversed_at" timestamp with time zone;