CREATE TABLE "pack_versions" (
	"hash" text PRIMARY KEY NOT NULL,
	"pack_id" text NOT NULL,
	"version" text NOT NULL,
	"file_hashes" jsonb NOT NULL,
	"id_manifest" jsonb NOT NULL,
	"first_booted_at" timestamp with time zone NOT NULL,
	"active" boolean NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "pack_versions_active_key" ON "pack_versions" USING btree ("active") WHERE "pack_versions"."active";