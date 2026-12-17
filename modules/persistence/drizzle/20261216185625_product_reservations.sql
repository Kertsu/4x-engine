CREATE TABLE "product_reservations" (
	"base_id" uuid NOT NULL,
	"product_id" text NOT NULL,
	"first_reserved_at" timestamp with time zone NOT NULL,
	"reserved_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "product_reservations_base_id_product_id_pk" PRIMARY KEY("base_id","product_id")
);
--> statement-breakpoint
ALTER TABLE "receipts" ADD COLUMN "unreserved" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "product_reservations" ADD CONSTRAINT "product_reservations_base_id_bases_id_fk" FOREIGN KEY ("base_id") REFERENCES "public"."bases"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "product_reservations_reserved_at_idx" ON "product_reservations" USING btree ("reserved_at");