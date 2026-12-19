ALTER TABLE "accounts" ADD COLUMN "deletion_requested_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "deletes_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "deletion_actor" text;--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "deleted_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "accounts_deletes_at_idx" ON "accounts" USING btree ("deletes_at","id") WHERE "accounts"."deletes_at" is not null and "accounts"."deleted_at" is null;--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_deletion_together" CHECK (("accounts"."deletion_requested_at" is null) = ("accounts"."deletes_at" is null)
                and ("accounts"."deletion_actor" is null or "accounts"."deletes_at" is not null));--> statement-breakpoint
ALTER TABLE "accounts" ADD CONSTRAINT "accounts_deleted_when_asked" CHECK ("accounts"."deleted_at" is null or "accounts"."deletes_at" is not null);