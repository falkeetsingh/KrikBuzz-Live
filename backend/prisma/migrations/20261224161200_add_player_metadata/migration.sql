CREATE TYPE "player_team" AS ENUM ('india', 'australia');

CREATE TYPE "player_role" AS ENUM ('batter', 'bowler', 'all_rounder');

ALTER TABLE "player"
    ADD COLUMN "team" "player_team" NOT NULL,
    ADD COLUMN "role" "player_role" NOT NULL,
    ADD COLUMN "seed_key" TEXT NOT NULL;

CREATE UNIQUE INDEX "player_seed_key_key" ON "player"("seed_key");
