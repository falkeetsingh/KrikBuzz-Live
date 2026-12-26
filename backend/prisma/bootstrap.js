import "dotenv/config";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";
import { DEMO_PLAYERS } from "./seed.js";

async function upsertDemoPlayersWithPg(client) {
  await client.query("BEGIN");
  try {
    for (const player of DEMO_PLAYERS) {
      await client.query(
        `INSERT INTO "player" ("display_name", "team", "role", "batting_order", "seed_key")
         VALUES ($1, $2::player_team, $3::player_role, $4::smallint, $5)
         ON CONFLICT ("seed_key") DO UPDATE SET
           "display_name" = EXCLUDED."display_name",
           "team" = EXCLUDED."team",
           "role" = EXCLUDED."role",
           "batting_order" = EXCLUDED."batting_order"`,
        [
          player.displayName,
          player.team,
          player.role,
          player.battingOrder,
          player.seedKey,
        ],
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const BACKEND_ROOT = resolve(__dirname, "..");
const MIGRATIONS_DIR = resolve(__dirname, "migrations");

const MIGRATION_INIT = "20261222120000_init";
const MIGRATION_METADATA = "20261224161200_add_player_metadata";
const MIGRATION_BATTING_ORDER = "20261224210000_add_player_batting_order";

function runPrisma(args) {
  const prismaBin = resolve(BACKEND_ROOT, "node_modules", "prisma", "build", "index.js");
  execFileSync(process.execPath, [prismaBin, ...args, "--config", "prisma7.config.ts"], {
    cwd: BACKEND_ROOT,
    stdio: "inherit",
    env: process.env,
  });
}

async function tableExists(client, tableName) {
  const { rows } = await client.query(
    `SELECT EXISTS (
       SELECT 1
       FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = $1
     ) AS exists`,
    [tableName],
  );
  return Boolean(rows[0]?.exists);
}

async function columnExists(client, tableName, columnName) {
  const { rows } = await client.query(
    `SELECT EXISTS (
       SELECT 1
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = $1
         AND column_name = $2
     ) AS exists`,
    [tableName, columnName],
  );
  return Boolean(rows[0]?.exists);
}

async function getAppliedMigrations(client) {
  if (!(await tableExists(client, "_prisma_migrations"))) {
    return new Set();
  }
  const { rows } = await client.query(
    `SELECT migration_name
     FROM "_prisma_migrations"
     WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`,
  );
  return new Set(rows.map((row) => row.migration_name));
}

async function applyMigrationSql(client, migrationName) {
  const sqlPath = resolve(MIGRATIONS_DIR, migrationName, "migration.sql");
  const sql = readFileSync(sqlPath, "utf8");
  await client.query("BEGIN");
  try {
    await client.query(sql);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

async function insertPreBattingOrderPlayers(client) {
  const { rows: countRows } = await client.query(`SELECT COUNT(*)::int AS count FROM "player"`);
  if ((countRows[0]?.count ?? 0) > 0) {
    return;
  }
  await client.query("BEGIN");
  try {
    for (const player of DEMO_PLAYERS) {
      await client.query(
        `INSERT INTO "player" ("display_name", "team", "role", "seed_key")
         VALUES ($1, $2::player_team, $3::player_role, $4)
         ON CONFLICT ("seed_key") DO NOTHING`,
        [player.displayName, player.team, player.role, player.seedKey],
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

async function verifyRosterIntegrity(client) {
  const { rows } = await client.query(
    `SELECT "display_name", "team", "role", "batting_order", "seed_key"
     FROM "player"
     ORDER BY "team" ASC, "batting_order" ASC`,
  );
  if (rows.length !== DEMO_PLAYERS.length) {
    throw new Error(
      `Roster integrity check failed: expected ${DEMO_PLAYERS.length} players, found ${rows.length}`,
    );
  }
  const bySeedKey = new Map(rows.map((row) => [row.seed_key, row]));
  for (const expected of DEMO_PLAYERS) {
    const actual = bySeedKey.get(expected.seedKey);
    if (
      !actual ||
      actual.display_name !== expected.displayName ||
      actual.team !== expected.team ||
      actual.role !== expected.role ||
      actual.batting_order !== expected.battingOrder
    ) {
      throw new Error(
        `Roster integrity check failed for seed_key=${expected.seedKey}`,
      );
    }
  }
}

export async function bootstrapDatabase(options = {}) {
  const connectionString = options.connectionString ?? process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is required to bootstrap the database");
  }
  const logger = options.logger ?? console;
  const client = new pg.Client({ connectionString });
  await client.connect();

  try {
    const applied = await getAppliedMigrations(client);
    const hasBattingOrderMigration = applied.has(MIGRATION_BATTING_ORDER);

    if (!hasBattingOrderMigration) {
      // Fresh database path: preserve existing migration files and checksums
      // by applying init + metadata, inserting the 22 base roster rows, and
      // then letting `prisma migrate deploy` apply batting_order natively.
      const hasPlayerTable = await tableExists(client, "player");
      if (!applied.has(MIGRATION_INIT) && !hasPlayerTable) {
        logger.log(`Applying baseline migration ${MIGRATION_INIT}...`);
        await applyMigrationSql(client, MIGRATION_INIT);
        runPrisma(["migrate", "resolve", "--applied", MIGRATION_INIT]);
      }

      const hasSeedKey = await columnExists(client, "player", "seed_key");
      if (!applied.has(MIGRATION_METADATA) && !hasSeedKey) {
        logger.log(`Applying metadata migration ${MIGRATION_METADATA}...`);
        await applyMigrationSql(client, MIGRATION_METADATA);
        runPrisma(["migrate", "resolve", "--applied", MIGRATION_METADATA]);
      }

      const hasBattingOrderCol = await columnExists(
        client,
        "player",
        "batting_order",
      );
      if (!hasBattingOrderCol) {
        await insertPreBattingOrderPlayers(client);
      }
    }

    runPrisma(["migrate", "deploy"]);

    await upsertDemoPlayersWithPg(client);

    await verifyRosterIntegrity(client);
    logger.log(
      `Database bootstrap complete: migrations applied and ${DEMO_PLAYERS.length} fixed demo players verified.`,
    );
  } finally {
    await client.end();
  }
}

const invokedPath = process.argv[1]
  ? pathToFileURL(resolve(process.argv[1])).href
  : null;
if (invokedPath === import.meta.url) {
  await bootstrapDatabase();
}
