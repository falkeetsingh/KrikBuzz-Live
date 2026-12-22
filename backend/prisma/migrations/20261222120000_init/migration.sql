-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- CreateEnum
CREATE TYPE "user_role" AS ENUM ('fan', 'admin');

-- CreateEnum
CREATE TYPE "match_status" AS ENUM ('live', 'completed');

-- CreateEnum
CREATE TYPE "innings_status" AS ENUM ('in_progress', 'completed');

-- CreateEnum
CREATE TYPE "batting_side" AS ENUM ('side_a', 'side_b');

-- CreateEnum
CREATE TYPE "delivery_kind" AS ENUM ('legal', 'wide', 'no_ball');

-- CreateEnum
CREATE TYPE "prediction_bucket" AS ENUM ('0-5', '6-10', '11+');

-- CreateEnum
CREATE TYPE "commentary_status" AS ENUM ('pending', 'completed', 'failed');

-- CreateTable
CREATE TABLE "app_user" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "email" TEXT NOT NULL,
    "password_hash" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "role" "user_role" NOT NULL DEFAULT 'fan',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "app_user_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "player" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "display_name" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "player_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "demo_feed_state" (
    "id" TEXT NOT NULL,
    "last_seq" BIGINT NOT NULL DEFAULT 0,
    "last_commentary_seq" BIGINT NOT NULL DEFAULT 0,
    "current_match_id" UUID,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "demo_feed_state_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "cricket_match" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "side_a_name" TEXT NOT NULL,
    "side_b_name" TEXT NOT NULL,
    "status" "match_status" NOT NULL DEFAULT 'live',
    "demo_feed_id" TEXT,
    "last_ball_seq" BIGINT NOT NULL DEFAULT 0,
    "last_commentary_seq" BIGINT NOT NULL DEFAULT 0,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "started_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(6),

    CONSTRAINT "cricket_match_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "innings" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "match_id" UUID NOT NULL,
    "innings_no" SMALLINT NOT NULL,
    "batting_side" "batting_side" NOT NULL,
    "status" "innings_status" NOT NULL DEFAULT 'in_progress',
    "runs" INTEGER NOT NULL DEFAULT 0,
    "wickets" INTEGER NOT NULL DEFAULT 0,
    "legal_balls" INTEGER NOT NULL DEFAULT 0,
    "started_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(6),

    CONSTRAINT "innings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ball" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "match_id" UUID NOT NULL,
    "innings_id" UUID NOT NULL,
    "match_seq" BIGINT NOT NULL,
    "demo_feed_id" TEXT,
    "demo_feed_seq" BIGINT,
    "striker_player_id" UUID,
    "non_striker_player_id" UUID,
    "bowler_player_id" UUID,
    "delivery_kind" "delivery_kind" NOT NULL,
    "batter_runs" INTEGER NOT NULL DEFAULT 0,
    "extra_runs" INTEGER NOT NULL DEFAULT 0,
    "wickets" SMALLINT NOT NULL DEFAULT 0,
    "delivered_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "commentary" TEXT,
    "commentary_status" "commentary_status" NOT NULL DEFAULT 'pending',
    "commentary_seq" BIGINT,
    "commentary_attempts" INTEGER NOT NULL DEFAULT 0,
    "commentary_next_attempt_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ball_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "prediction" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "user_id" UUID NOT NULL,
    "innings_id" UUID NOT NULL,
    "over_no" INTEGER NOT NULL,
    "bucket" "prediction_bucket" NOT NULL,
    "points" SMALLINT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "scored_at" TIMESTAMPTZ(6),

    CONSTRAINT "prediction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "chat_message" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "match_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "text" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "chat_message_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "demo_feed_state_current_match_id_key" ON "demo_feed_state"("current_match_id");

-- CreateIndex
CREATE INDEX "cricket_match_status_started_at_idx" ON "cricket_match"("status", "started_at");

-- CreateIndex
CREATE UNIQUE INDEX "cricket_match_demo_feed_id_id_key" ON "cricket_match"("demo_feed_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "innings_match_id_innings_no_key" ON "innings"("match_id", "innings_no");

-- CreateIndex
CREATE UNIQUE INDEX "innings_match_id_id_key" ON "innings"("match_id", "id");

-- CreateIndex
CREATE INDEX "ball_innings_id_match_seq_idx" ON "ball"("innings_id", "match_seq");

-- CreateIndex
CREATE INDEX "ball_striker_player_id_delivered_at_idx" ON "ball"("striker_player_id", "delivered_at");

-- CreateIndex
CREATE INDEX "ball_bowler_player_id_delivered_at_idx" ON "ball"("bowler_player_id", "delivered_at");

-- CreateIndex
CREATE UNIQUE INDEX "ball_match_id_match_seq_key" ON "ball"("match_id", "match_seq");

-- CreateIndex
CREATE UNIQUE INDEX "ball_demo_feed_id_commentary_seq_key" ON "ball"("demo_feed_id", "commentary_seq");

-- CreateIndex
CREATE UNIQUE INDEX "ball_match_id_commentary_seq_key" ON "ball"("match_id", "commentary_seq");

-- CreateIndex
CREATE INDEX "prediction_innings_id_user_id_idx" ON "prediction"("innings_id", "user_id");

-- CreateIndex
CREATE UNIQUE INDEX "prediction_user_id_innings_id_over_no_key" ON "prediction"("user_id", "innings_id", "over_no");

-- CreateIndex
CREATE INDEX "chat_message_match_id_created_at_id_idx" ON "chat_message"("match_id", "created_at", "id");

-- CreateIndex
CREATE INDEX "chat_message_user_id_created_at_idx" ON "chat_message"("user_id", "created_at");

-- AddForeignKey
ALTER TABLE "cricket_match" ADD CONSTRAINT "cricket_match_demo_feed_id_fkey" FOREIGN KEY ("demo_feed_id") REFERENCES "demo_feed_state"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "innings" ADD CONSTRAINT "innings_match_id_fkey" FOREIGN KEY ("match_id") REFERENCES "cricket_match"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ball" ADD CONSTRAINT "ball_match_id_fkey" FOREIGN KEY ("match_id") REFERENCES "cricket_match"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ball" ADD CONSTRAINT "ball_match_id_innings_id_fkey" FOREIGN KEY ("match_id", "innings_id") REFERENCES "innings"("match_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ball" ADD CONSTRAINT "ball_demo_feed_id_match_id_fkey" FOREIGN KEY ("demo_feed_id", "match_id") REFERENCES "cricket_match"("demo_feed_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ball" ADD CONSTRAINT "ball_striker_player_id_fkey" FOREIGN KEY ("striker_player_id") REFERENCES "player"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ball" ADD CONSTRAINT "ball_non_striker_player_id_fkey" FOREIGN KEY ("non_striker_player_id") REFERENCES "player"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ball" ADD CONSTRAINT "ball_bowler_player_id_fkey" FOREIGN KEY ("bowler_player_id") REFERENCES "player"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "prediction" ADD CONSTRAINT "prediction_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "app_user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "prediction" ADD CONSTRAINT "prediction_innings_id_fkey" FOREIGN KEY ("innings_id") REFERENCES "innings"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_message" ADD CONSTRAINT "chat_message_match_id_fkey" FOREIGN KEY ("match_id") REFERENCES "cricket_match"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "chat_message" ADD CONSTRAINT "chat_message_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "app_user"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- PostgreSQL-only constraints and indexes
ALTER TABLE "demo_feed_state"
    ADD CONSTRAINT "demo_feed_state_id_check" CHECK ("id" = 'demo'),
    ADD CONSTRAINT "demo_feed_state_last_seq_check"
        CHECK ("last_seq" BETWEEN 0 AND 9007199254740991),
    ADD CONSTRAINT "demo_feed_state_last_commentary_seq_check"
        CHECK ("last_commentary_seq" BETWEEN 0 AND 9007199254740991);

ALTER TABLE "cricket_match"
    ADD CONSTRAINT "cricket_match_last_ball_seq_check"
        CHECK ("last_ball_seq" BETWEEN 0 AND 9007199254740991),
    ADD CONSTRAINT "cricket_match_last_commentary_seq_check"
        CHECK ("last_commentary_seq" BETWEEN 0 AND 9007199254740991),
    ADD CONSTRAINT "cricket_match_status_completed_at_check"
        CHECK (
            ("status" = 'live' AND "completed_at" IS NULL)
            OR ("status" = 'completed' AND "completed_at" IS NOT NULL)
        );

ALTER TABLE "innings"
    ADD CONSTRAINT "innings_innings_no_check" CHECK ("innings_no" IN (1, 2)),
    ADD CONSTRAINT "innings_runs_check" CHECK ("runs" >= 0),
    ADD CONSTRAINT "innings_wickets_check" CHECK ("wickets" BETWEEN 0 AND 10),
    ADD CONSTRAINT "innings_legal_balls_check" CHECK ("legal_balls" BETWEEN 0 AND 120),
    ADD CONSTRAINT "innings_status_completed_at_check"
        CHECK (
            ("status" = 'in_progress' AND "completed_at" IS NULL)
            OR ("status" = 'completed' AND "completed_at" IS NOT NULL)
        );

ALTER TABLE "ball"
    ADD CONSTRAINT "ball_match_seq_check"
        CHECK ("match_seq" BETWEEN 1 AND 9007199254740991),
    ADD CONSTRAINT "ball_batter_runs_check" CHECK ("batter_runs" >= 0),
    ADD CONSTRAINT "ball_extra_runs_check" CHECK ("extra_runs" >= 0),
    ADD CONSTRAINT "ball_wickets_check" CHECK ("wickets" >= 0),
    ADD CONSTRAINT "ball_demo_feed_fields_check"
        CHECK (("demo_feed_id" IS NULL) = ("demo_feed_seq" IS NULL)),
    ADD CONSTRAINT "ball_demo_feed_seq_check"
        CHECK (
            "demo_feed_seq" IS NULL
            OR "demo_feed_seq" BETWEEN 1 AND 9007199254740991
        ),
    ADD CONSTRAINT "ball_commentary_attempts_check"
        CHECK ("commentary_attempts" >= 0),
    ADD CONSTRAINT "ball_commentary_completed_text_check"
        CHECK (
            ("commentary_status" = 'completed') = ("commentary" IS NOT NULL)
        ),
    ADD CONSTRAINT "ball_commentary_completed_seq_check"
        CHECK (
            ("commentary_status" = 'completed') = ("commentary_seq" IS NOT NULL)
        ),
    ADD CONSTRAINT "ball_commentary_seq_check"
        CHECK (
            "commentary_seq" IS NULL
            OR "commentary_seq" BETWEEN 1 AND 9007199254740991
        );

ALTER TABLE "prediction"
    ADD CONSTRAINT "prediction_over_no_check" CHECK ("over_no" > 0),
    ADD CONSTRAINT "prediction_points_check"
        CHECK ("points" IS NULL OR "points" IN (0, 3, 10)),
    ADD CONSTRAINT "prediction_points_scored_at_check"
        CHECK (("points" IS NULL) = ("scored_at" IS NULL));

-- The composite current-match foreign key closes the demo-feed pointer relationship.
ALTER TABLE "demo_feed_state"
    ADD CONSTRAINT "demo_feed_state_current_match_id_fkey"
    FOREIGN KEY ("id", "current_match_id")
    REFERENCES "cricket_match"("demo_feed_id", "id")
    ON DELETE RESTRICT
    ON UPDATE CASCADE;

-- Expression, partial, and INCLUDE indexes not fully represented by Prisma.
CREATE UNIQUE INDEX "app_user_email_lower_key"
    ON "app_user" (LOWER("email"));

CREATE UNIQUE INDEX "cricket_match_live_demo_feed_id_key"
    ON "cricket_match" ("demo_feed_id")
    WHERE "demo_feed_id" IS NOT NULL AND "status" = 'live';

CREATE UNIQUE INDEX "ball_demo_feed_seq_key"
    ON "ball" ("demo_feed_seq")
    WHERE "demo_feed_seq" IS NOT NULL;

DROP INDEX "ball_demo_feed_id_commentary_seq_key";
DROP INDEX "ball_match_id_commentary_seq_key";

CREATE UNIQUE INDEX "ball_demo_feed_id_commentary_seq_key"
    ON "ball" ("demo_feed_id", "commentary_seq")
    WHERE "demo_feed_id" IS NOT NULL AND "commentary_seq" IS NOT NULL;

CREATE UNIQUE INDEX "ball_match_id_commentary_seq_key"
    ON "ball" ("match_id", "commentary_seq")
    WHERE "commentary_seq" IS NOT NULL;

CREATE INDEX "ball_pending_commentary_attempt_idx"
    ON "ball" ("commentary_next_attempt_at", "delivered_at")
    WHERE "commentary_status" = 'pending';

DROP INDEX "prediction_innings_id_user_id_idx";
CREATE INDEX "prediction_innings_id_user_id_points_idx"
    ON "prediction" ("innings_id", "user_id")
    INCLUDE ("points");

-- Seed the singleton permanent demo feed.
INSERT INTO "demo_feed_state" (
    "id",
    "last_seq",
    "last_commentary_seq",
    "current_match_id",
    "updated_at"
)
VALUES ('demo', 0, 0, NULL, CURRENT_TIMESTAMP)
ON CONFLICT ("id") DO NOTHING;

-- Enforce each ball's demo-feed fields against its owning match.
CREATE OR REPLACE FUNCTION enforce_ball_demo_feed_invariant()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    owning_demo_feed_id text;
BEGIN
    SELECT cm.demo_feed_id
      INTO owning_demo_feed_id
      FROM cricket_match AS cm
     WHERE cm.id = NEW.match_id
     FOR KEY SHARE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'ball references missing cricket_match id %', NEW.match_id
            USING ERRCODE = '23503';
    END IF;

    IF owning_demo_feed_id = 'demo' THEN
        IF NEW.demo_feed_id IS DISTINCT FROM 'demo' THEN
            RAISE EXCEPTION
                'ball for demo match % must have demo_feed_id = demo',
                NEW.match_id
                USING ERRCODE = '23514';
        END IF;

        IF NEW.demo_feed_seq IS NULL OR NEW.demo_feed_seq <= 0 THEN
            RAISE EXCEPTION
                'ball for demo match % must have a positive demo_feed_seq',
                NEW.match_id
                USING ERRCODE = '23514';
        END IF;
    ELSIF owning_demo_feed_id IS NULL THEN
        IF NEW.demo_feed_id IS NOT NULL OR NEW.demo_feed_seq IS NOT NULL THEN
            RAISE EXCEPTION
                'ball for non-demo match % must have NULL demo-feed fields',
                NEW.match_id
                USING ERRCODE = '23514';
        END IF;
    ELSE
        RAISE EXCEPTION
            'cricket_match % has unsupported demo_feed_id %',
            NEW.match_id,
            owning_demo_feed_id
            USING ERRCODE = '23514';
    END IF;

    RETURN NEW;
END;
$$;

CREATE TRIGGER ball_demo_feed_invariant
BEFORE INSERT OR UPDATE OF match_id, demo_feed_id, demo_feed_seq
ON ball
FOR EACH ROW
EXECUTE FUNCTION enforce_ball_demo_feed_invariant();
