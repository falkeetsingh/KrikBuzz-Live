BEGIN;

ALTER TABLE "player"
    ADD COLUMN "batting_order" SMALLINT;

CREATE TEMPORARY TABLE "expected_demo_player_batting_order" (
    "seed_key" TEXT PRIMARY KEY,
    "team" "player_team" NOT NULL,
    "batting_order" SMALLINT NOT NULL CHECK ("batting_order" BETWEEN 1 AND 11)
) ON COMMIT DROP;

INSERT INTO "expected_demo_player_batting_order" ("seed_key", "team", "batting_order")
VALUES
    ('india_rohit_sharma', 'india', 1),
    ('india_shubman_gill', 'india', 2),
    ('india_virat_kohli', 'india', 3),
    ('india_suryakumar_yadav', 'india', 4),
    ('india_rishabh_pant', 'india', 5),
    ('india_hardik_pandya', 'india', 6),
    ('india_ravindra_jadeja', 'india', 7),
    ('india_axar_patel', 'india', 8),
    ('india_jasprit_bumrah', 'india', 9),
    ('india_kuldeep_yadav', 'india', 10),
    ('india_arshdeep_singh', 'india', 11),
    ('australia_travis_head', 'australia', 1),
    ('australia_steve_smith', 'australia', 2),
    ('australia_marnus_labuschagne', 'australia', 3),
    ('australia_mitchell_marsh', 'australia', 4),
    ('australia_glenn_maxwell', 'australia', 5),
    ('australia_marcus_stoinis', 'australia', 6),
    ('australia_alex_carey', 'australia', 7),
    ('australia_pat_cummins', 'australia', 8),
    ('australia_mitchell_starc', 'australia', 9),
    ('australia_adam_zampa', 'australia', 10),
    ('australia_josh_hazlewood', 'australia', 11);

DO $$
DECLARE
    player_count BIGINT;
BEGIN
    SELECT COUNT(*) INTO player_count FROM "player";
    IF player_count <> 22 THEN
        RAISE EXCEPTION
            'Cannot assign demo batting order: expected exactly 22 player rows, found %',
            player_count;
    END IF;

    IF EXISTS (
        SELECT 1
        FROM "expected_demo_player_batting_order" AS expected
        LEFT JOIN "player" AS player
            ON player."seed_key" = expected."seed_key"
        WHERE player."id" IS NULL
           OR player."team" <> expected."team"
    ) THEN
        RAISE EXCEPTION
            'Cannot assign demo batting order: an expected seed key is missing or has the wrong team';
    END IF;

    IF EXISTS (
        SELECT 1
        FROM "player" AS player
        LEFT JOIN "expected_demo_player_batting_order" AS expected
            ON expected."seed_key" = player."seed_key"
        WHERE expected."seed_key" IS NULL
    ) THEN
        RAISE EXCEPTION
            'Cannot assign demo batting order: unexpected player rows are present';
    END IF;
END
$$;

UPDATE "player" AS player
SET "batting_order" = expected."batting_order"
FROM "expected_demo_player_batting_order" AS expected
WHERE player."seed_key" = expected."seed_key"
  AND player."team" = expected."team";

DO $$
BEGIN
    IF EXISTS (
        SELECT 1
        FROM "player"
        WHERE "batting_order" IS NULL
           OR "batting_order" NOT BETWEEN 1 AND 11
    ) THEN
        RAISE EXCEPTION
            'Cannot enforce batting order: a player has no valid batting order';
    END IF;

    IF EXISTS (
        SELECT "team"
        FROM "player"
        GROUP BY "team"
        HAVING COUNT(*) <> 11
            OR COUNT(DISTINCT "batting_order") <> 11
            OR MIN("batting_order") <> 1
            OR MAX("batting_order") <> 11
    ) THEN
        RAISE EXCEPTION
            'Cannot enforce batting order: each team must have positions 1 through 11 exactly once';
    END IF;
END
$$;

ALTER TABLE "player"
    ALTER COLUMN "batting_order" SET NOT NULL,
    ADD CONSTRAINT "player_batting_order_range_check"
        CHECK ("batting_order" BETWEEN 1 AND 11),
    ADD CONSTRAINT "player_team_batting_order_key"
        UNIQUE ("team", "batting_order");

COMMIT;
