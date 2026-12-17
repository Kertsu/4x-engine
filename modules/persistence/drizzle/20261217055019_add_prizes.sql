CREATE TABLE "prizes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"base_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"source_id" text NOT NULL,
	"details" jsonb NOT NULL,
	"reward" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone,
	"claimed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX "prizes_source_key" ON "prizes" USING btree ("base_id","kind","source_id");--> statement-breakpoint
CREATE INDEX "prizes_unclaimed_idx" ON "prizes" USING btree ("base_id","created_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "prizes"."claimed_at" is null;--> statement-breakpoint
CREATE INDEX "prizes_claimed_at_idx" ON "prizes" USING btree ("claimed_at") WHERE "prizes"."claimed_at" is not null;--> statement-breakpoint
CREATE INDEX "prizes_expires_at_idx" ON "prizes" USING btree ("expires_at") WHERE "prizes"."expires_at" is not null;