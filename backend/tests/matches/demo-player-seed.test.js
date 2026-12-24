import { describe, expect, it } from "@jest/globals";
import { readFile } from "node:fs/promises";
import { DEMO_PLAYERS, seedDemoPlayers } from "../../prisma/seed.js";

const expectedPlayers = [
  ["india_rohit_sharma", "Rohit Sharma", "india", "batter", 1],
  ["india_shubman_gill", "Shubman Gill", "india", "batter", 2],
  ["india_virat_kohli", "Virat Kohli", "india", "batter", 3],
  ["india_suryakumar_yadav", "Suryakumar Yadav", "india", "batter", 4],
  ["india_rishabh_pant", "Rishabh Pant", "india", "batter", 5],
  ["india_hardik_pandya", "Hardik Pandya", "india", "all_rounder", 6],
  ["india_ravindra_jadeja", "Ravindra Jadeja", "india", "all_rounder", 7],
  ["india_axar_patel", "Axar Patel", "india", "all_rounder", 8],
  ["india_jasprit_bumrah", "Jasprit Bumrah", "india", "bowler", 9],
  ["india_kuldeep_yadav", "Kuldeep Yadav", "india", "bowler", 10],
  ["india_arshdeep_singh", "Arshdeep Singh", "india", "bowler", 11],
  ["australia_travis_head", "Travis Head", "australia", "batter", 1],
  ["australia_steve_smith", "Steve Smith", "australia", "batter", 2],
  [
    "australia_marnus_labuschagne",
    "Marnus Labuschagne",
    "australia",
    "batter",
    3,
  ],
  ["australia_glenn_maxwell", "Glenn Maxwell", "australia", "all_rounder", 5],
  ["australia_mitchell_marsh", "Mitchell Marsh", "australia", "all_rounder", 4],
  ["australia_marcus_stoinis", "Marcus Stoinis", "australia", "all_rounder", 6],
  ["australia_alex_carey", "Alex Carey", "australia", "batter", 7],
  ["australia_pat_cummins", "Pat Cummins", "australia", "bowler", 8],
  ["australia_mitchell_starc", "Mitchell Starc", "australia", "bowler", 9],
  ["australia_adam_zampa", "Adam Zampa", "australia", "bowler", 10],
  ["australia_josh_hazlewood", "Josh Hazlewood", "australia", "bowler", 11],
];

function createFakeClient() {
  const records = new Map();
  const calls = [];

  return {
    records,
    calls,
    player: {
      async upsert({ where: { seedKey }, create, update }) {
        calls.push(seedKey);
        const existing = records.get(seedKey);
        const record = existing
          ? { ...existing, ...update }
          : { id: `test-${seedKey}`, ...create };
        records.set(seedKey, record);
        return { ...record };
      },
    },
  };
}

describe("fixed demo player roster", () => {
  it("defines exactly the approved 22 unique players and valid metadata", () => {
    expect(
      DEMO_PLAYERS.map(({ seedKey, displayName, team, role }) => [
        seedKey,
        displayName,
        team,
        role,
      ]),
    ).toEqual(expectedPlayers.map((player) => player.slice(0, 4)));
    expect(DEMO_PLAYERS).toHaveLength(22);
    expect(new Set(DEMO_PLAYERS.map(({ seedKey }) => seedKey)).size).toBe(22);
    expect(
      DEMO_PLAYERS.every(({ team }) => ["india", "australia"].includes(team)),
    ).toBe(true);
    expect(
      DEMO_PLAYERS.every(({ role }) =>
        ["batter", "bowler", "all_rounder"].includes(role),
      ),
    ).toBe(true);

    for (const team of ["india", "australia"]) {
      expect(
        DEMO_PLAYERS.filter((player) => player.team === team)
          .map(({ battingOrder }) => battingOrder)
          .sort((left, right) => left - right),
      ).toEqual(Array.from({ length: 11 }, (_, index) => index + 1));
    }
  });

  it("upserts the same 22 records on repeated seed runs", async () => {
    const client = createFakeClient();
    const firstRun = await seedDemoPlayers(client);
    const originalIds = new Map(
      firstRun.map(({ seedKey, id }) => [seedKey, id]),
    );
    const alteredRecord = client.records.get(DEMO_PLAYERS[0].seedKey);
    alteredRecord.displayName = "Incorrect Name";
    alteredRecord.team = "australia";
    alteredRecord.role = "bowler";
    alteredRecord.battingOrder = 11;

    const secondRun = await seedDemoPlayers(client);

    expect(client.records.size).toBe(22);
    expect(client.calls).toHaveLength(44);
    expect(
      secondRun.map(({ seedKey, displayName, team, role }) => [
        seedKey,
        displayName,
        team,
        role,
      ]),
    ).toEqual(expectedPlayers.map((player) => player.slice(0, 4)));
    expect(
      secondRun.map(({ seedKey, battingOrder }) => [
        seedKey,
        battingOrder,
      ]),
    ).toEqual(expectedPlayers.map(([seedKey, , , , battingOrder]) => [
      seedKey,
      battingOrder,
    ]));
    expect(
      secondRun.every(({ seedKey, id }) => id === originalIds.get(seedKey)),
    ).toBe(true);
  });

  it("defines a guarded backfill for exactly the expected existing player rows", async () => {
    const migration = await readFile(
      new URL(
        "../../prisma/migrations/20261224210000_add_player_batting_order/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );
    const assignments = [
      ...migration.matchAll(/\('([^']+)', '(india|australia)', (\d+)\)/g),
    ].map(([, seedKey, team, battingOrder]) => [
      seedKey,
      team,
      Number(battingOrder),
    ]);

    expect(assignments).toHaveLength(22);
    expect(
      assignments.sort(
        (left, right) =>
          left[1].localeCompare(right[1]) || left[2] - right[2],
      ),
    ).toEqual(
      expectedPlayers
        .map(([seedKey, , team, , battingOrder]) => [
          seedKey,
          team,
          battingOrder,
        ])
        .sort(
          (left, right) =>
            left[1].localeCompare(right[1]) || left[2] - right[2],
        ),
    );
    expect(migration).toContain('ADD COLUMN "batting_order" SMALLINT;');
    expect(migration).toContain("IF player_count <> 22 THEN");
    expect(migration).toContain("unexpected player rows are present");
    expect(migration).toContain('"batting_order" IS NULL');
    expect(migration).toContain('ALTER COLUMN "batting_order" SET NOT NULL');
    expect(migration).toContain('CHECK ("batting_order" BETWEEN 1 AND 11)');
    expect(migration).toContain('UNIQUE ("team", "batting_order")');
  });
});
