ALTER TABLE "alliances" ADD COLUMN "rallies_started" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- Counts each new rally in its alliance, whose row the start of a rally has locked. A trigger, so
-- that a rally started by a server from before this column counts too.
CREATE FUNCTION "public"."count_started_rally"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	UPDATE "public"."alliances" SET "rallies_started" = "rallies_started" + 1
	WHERE "id" = NEW."alliance_id";
	RETURN NULL;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "rallies_inserted" AFTER INSERT ON "rallies" FOR EACH ROW EXECUTE FUNCTION "public"."count_started_rally"();
