-- An attack that a march sent before this has no arrival on the list, so nobody would land it, and
-- nothing adds one (#239). One that has landed must be saved for both sides. Rallies stay as they are.
LOCK TABLE "base_attacks", "marches" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
DO $$ BEGIN
    IF EXISTS (SELECT FROM "base_attacks" WHERE "rally_id" IS NULL AND "result" IS NULL)
        OR EXISTS (SELECT FROM "marches" WHERE "target_base_id" IS NOT NULL AND "rally_id" IS NULL AND "result" IS NULL)
    THEN
        RAISE EXCEPTION 'Attacks on bases now land through the list of arrivals: before this migration, let no more be sent, wait until every march has reached its target, and let the old servers'' maintenance save both sides, or empty the database. Rallies can stay on their way.';
    END IF;
END $$;--> statement-breakpoint
ALTER TABLE "base_attacks" DROP CONSTRAINT "base_attacks_deployment";--> statement-breakpoint
ALTER TABLE "base_attacks" ADD COLUMN "scheduled" boolean;--> statement-breakpoint
UPDATE "base_attacks" SET "scheduled" = true WHERE "rally_id" IS NULL;--> statement-breakpoint
ALTER TABLE "base_attacks" ADD CONSTRAINT "base_attacks_deployment" CHECK (("base_attacks"."rally_id" is null and "base_attacks"."scheduled" is not null and "base_attacks"."army" is not null and "base_attacks"."modifiers" is not null and "base_attacks"."load_percent" is not null)
                or ("base_attacks"."rally_id" = "base_attacks"."march_id" and "base_attacks"."rally_id" is not null and "base_attacks"."scheduled" is null and "base_attacks"."army" is null and "base_attacks"."modifiers" is null and "base_attacks"."load_percent" is null));