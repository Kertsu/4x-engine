ALTER TABLE "bases" ADD COLUMN "name" text;--> statement-breakpoint
ALTER TABLE "bases" ADD COLUMN "avatar" text;--> statement-breakpoint
ALTER TABLE "bases" ADD COLUMN "frame" text;--> statement-breakpoint
ALTER TABLE "bases" ADD COLUMN "motto" text;--> statement-breakpoint
ALTER TABLE "bases" ADD COLUMN "unlocks" jsonb DEFAULT '{"avatars":[],"frames":[]}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "bases" ADD COLUMN "renamed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "bases" ADD COLUMN "profile_group_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "bases_profile_name_key" ON "bases" USING btree (coalesce("profile_group_id", ''),lower(trim("name") collate pg_c_utf8));--> statement-breakpoint
UPDATE bases
SET profile_group_id = base_groups.group_id
FROM base_groups
WHERE base_groups.base_id = bases.id AND base_groups.left_at IS NULL;--> statement-breakpoint
CREATE TEMP TABLE profile_backfill ON COMMIT DROP AS
WITH imported AS (
    SELECT bases.id, coalesce(bases.profile_group_id, '') AS group_key,
        coalesce(
            nullif(btrim(accounts.name, U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF'), ''),
            'Base-' || left(bases.id::text, 8)
        ) AS base_name
    FROM bases JOIN accounts ON accounts.id = bases.account_id
), normalized AS (
    SELECT *, lower(base_name COLLATE pg_c_utf8) AS name_key FROM imported
)
SELECT *, row_number() OVER (PARTITION BY group_key, name_key ORDER BY id) AS name_rank
FROM normalized;--> statement-breakpoint
UPDATE bases SET name = profile_backfill.base_name
FROM profile_backfill WHERE bases.id = profile_backfill.id AND profile_backfill.name_rank = 1;--> statement-breakpoint
DO $$
DECLARE
    duplicate record;
    previous_group text;
    previous_name text;
    suffix integer;
    candidate text;
BEGIN
    FOR duplicate IN SELECT * FROM profile_backfill WHERE name_rank > 1 ORDER BY group_key, name_key, id LOOP
        IF previous_group IS DISTINCT FROM duplicate.group_key OR previous_name IS DISTINCT FROM duplicate.name_key THEN
            previous_group := duplicate.group_key;
            previous_name := duplicate.name_key;
            suffix := 2;
        END IF;
        LOOP
            candidate := duplicate.base_name || '#' || suffix;
            suffix := suffix + 1;
            EXIT WHEN NOT EXISTS (
                SELECT FROM bases
                WHERE coalesce(profile_group_id, '') = duplicate.group_key
                    AND lower(trim(name) COLLATE pg_c_utf8) = lower(candidate COLLATE pg_c_utf8)
            );
        END LOOP;
        UPDATE bases SET name = candidate WHERE id = duplicate.id;
    END LOOP;
END $$;--> statement-breakpoint
ALTER TABLE bases ALTER COLUMN name SET NOT NULL;
