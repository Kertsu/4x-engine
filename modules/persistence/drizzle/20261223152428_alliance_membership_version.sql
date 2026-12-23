ALTER TABLE "alliances" ADD COLUMN "membership_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- Raises the version of each alliance with an open stint that this statement began or ended, once
-- per statement. A trigger, so that a server from before this column raises it too.
CREATE FUNCTION "public"."raise_membership_version"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF TG_OP = 'INSERT' THEN
		UPDATE "public"."alliances" SET "membership_version" = "membership_version" + 1
		WHERE "id" IN (SELECT "alliance_id" FROM "new_stints" WHERE "left_at" IS NULL);
	ELSIF TG_OP = 'DELETE' THEN
		UPDATE "public"."alliances" SET "membership_version" = "membership_version" + 1
		WHERE "id" IN (SELECT "alliance_id" FROM "old_stints" WHERE "left_at" IS NULL);
	ELSE
		UPDATE "public"."alliances" SET "membership_version" = "membership_version" + 1
		WHERE "id" IN (
			(
				SELECT "alliance_id" FROM (
					SELECT "alliance_id", "base_id" FROM "old_stints" WHERE "left_at" IS NULL
					EXCEPT
					SELECT "alliance_id", "base_id" FROM "new_stints" WHERE "left_at" IS NULL
				) AS "ended"
			)
			UNION
			(
				SELECT "alliance_id" FROM (
					SELECT "alliance_id", "base_id" FROM "new_stints" WHERE "left_at" IS NULL
					EXCEPT
					SELECT "alliance_id", "base_id" FROM "old_stints" WHERE "left_at" IS NULL
				) AS "begun"
			)
		);
	END IF;
	RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "alliance_memberships_inserted" AFTER INSERT ON "alliance_memberships" REFERENCING NEW TABLE AS "new_stints" FOR EACH STATEMENT EXECUTE FUNCTION "public"."raise_membership_version"();--> statement-breakpoint
CREATE TRIGGER "alliance_memberships_updated" AFTER UPDATE ON "alliance_memberships" REFERENCING OLD TABLE AS "old_stints" NEW TABLE AS "new_stints" FOR EACH STATEMENT EXECUTE FUNCTION "public"."raise_membership_version"();--> statement-breakpoint
CREATE TRIGGER "alliance_memberships_deleted" AFTER DELETE ON "alliance_memberships" REFERENCING OLD TABLE AS "old_stints" FOR EACH STATEMENT EXECUTE FUNCTION "public"."raise_membership_version"();
