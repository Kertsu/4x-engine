-- Every receipt needs the time it counts for, and nothing fills one in: dev data is wiped instead (#285).
DO $$ BEGIN
    IF EXISTS (SELECT FROM "receipts") THEN
        RAISE EXCEPTION 'Receipts now count for a game period: empty the database before this migration.';
    END IF;
END $$;--> statement-breakpoint
DROP INDEX "receipts_base_product_status_idx";--> statement-breakpoint
ALTER TABLE "product_reservations" DROP CONSTRAINT "product_reservations_base_id_product_id_pk";--> statement-breakpoint
ALTER TABLE "product_reservations" ADD CONSTRAINT "product_reservations_base_id_product_id_first_reserved_at_pk" PRIMARY KEY("base_id","product_id","first_reserved_at");--> statement-breakpoint
ALTER TABLE "receipts" ADD COLUMN "counted_at" timestamp with time zone NOT NULL;--> statement-breakpoint
CREATE INDEX "receipts_base_product_status_counted_idx" ON "receipts" USING btree ("base_id","product_id","status","counted_at");