ALTER TABLE "alliances" ADD COLUMN "member_count" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
UPDATE "alliances" SET "member_count" = "current"."count"
FROM (
    SELECT "alliance_id", count(*)::integer AS "count" FROM "alliance_memberships"
    WHERE "left_at" IS NULL GROUP BY "alliance_id"
) "current"
WHERE "current"."alliance_id" = "alliances"."id";
