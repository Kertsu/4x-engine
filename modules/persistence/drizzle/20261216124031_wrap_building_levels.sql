-- { "hall": 3, "mill": 0 } becomes { "hall": [3], "mill": [0] }, and {} stays {}.
UPDATE "bases" SET "buildings" = (
    SELECT coalesce(jsonb_object_agg("id", jsonb_build_array("level")), '{}'::jsonb)
    FROM jsonb_each("buildings") AS "stored" ("id", "level")
);
