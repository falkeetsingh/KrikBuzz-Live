import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const DEMO_PLAYERS = Object.freeze([
  Object.freeze({
    seedKey: "india_rohit_sharma",
    displayName: "Rohit Sharma",
    team: "india",
    role: "batter",
    battingOrder: 1,
  }),
  Object.freeze({
    seedKey: "india_shubman_gill",
    displayName: "Shubman Gill",
    team: "india",
    role: "batter",
    battingOrder: 2,
  }),
  Object.freeze({
    seedKey: "india_virat_kohli",
    displayName: "Virat Kohli",
    team: "india",
    role: "batter",
    battingOrder: 3,
  }),
  Object.freeze({
    seedKey: "india_suryakumar_yadav",
    displayName: "Suryakumar Yadav",
    team: "india",
    role: "batter",
    battingOrder: 4,
  }),
  Object.freeze({
    seedKey: "india_rishabh_pant",
    displayName: "Rishabh Pant",
    team: "india",
    role: "batter",
    battingOrder: 5,
  }),
  Object.freeze({
    seedKey: "india_hardik_pandya",
    displayName: "Hardik Pandya",
    team: "india",
    role: "all_rounder",
    battingOrder: 6,
  }),
  Object.freeze({
    seedKey: "india_ravindra_jadeja",
    displayName: "Ravindra Jadeja",
    team: "india",
    role: "all_rounder",
    battingOrder: 7,
  }),
  Object.freeze({
    seedKey: "india_axar_patel",
    displayName: "Axar Patel",
    team: "india",
    role: "all_rounder",
    battingOrder: 8,
  }),
  Object.freeze({
    seedKey: "india_jasprit_bumrah",
    displayName: "Jasprit Bumrah",
    team: "india",
    role: "bowler",
    battingOrder: 9,
  }),
  Object.freeze({
    seedKey: "india_kuldeep_yadav",
    displayName: "Kuldeep Yadav",
    team: "india",
    role: "bowler",
    battingOrder: 10,
  }),
  Object.freeze({
    seedKey: "india_arshdeep_singh",
    displayName: "Arshdeep Singh",
    team: "india",
    role: "bowler",
    battingOrder: 11,
  }),
  Object.freeze({
    seedKey: "australia_travis_head",
    displayName: "Travis Head",
    team: "australia",
    role: "batter",
    battingOrder: 1,
  }),
  Object.freeze({
    seedKey: "australia_steve_smith",
    displayName: "Steve Smith",
    team: "australia",
    role: "batter",
    battingOrder: 2,
  }),
  Object.freeze({
    seedKey: "australia_marnus_labuschagne",
    displayName: "Marnus Labuschagne",
    team: "australia",
    role: "batter",
    battingOrder: 3,
  }),
  Object.freeze({
    seedKey: "australia_glenn_maxwell",
    displayName: "Glenn Maxwell",
    team: "australia",
    role: "all_rounder",
    battingOrder: 5,
  }),
  Object.freeze({
    seedKey: "australia_mitchell_marsh",
    displayName: "Mitchell Marsh",
    team: "australia",
    role: "all_rounder",
    battingOrder: 4,
  }),
  Object.freeze({
    seedKey: "australia_marcus_stoinis",
    displayName: "Marcus Stoinis",
    team: "australia",
    role: "all_rounder",
    battingOrder: 6,
  }),
  Object.freeze({
    seedKey: "australia_alex_carey",
    displayName: "Alex Carey",
    team: "australia",
    role: "batter",
    battingOrder: 7,
  }),
  Object.freeze({
    seedKey: "australia_pat_cummins",
    displayName: "Pat Cummins",
    team: "australia",
    role: "bowler",
    battingOrder: 8,
  }),
  Object.freeze({
    seedKey: "australia_mitchell_starc",
    displayName: "Mitchell Starc",
    team: "australia",
    role: "bowler",
    battingOrder: 9,
  }),
  Object.freeze({
    seedKey: "australia_adam_zampa",
    displayName: "Adam Zampa",
    team: "australia",
    role: "bowler",
    battingOrder: 10,
  }),
  Object.freeze({
    seedKey: "australia_josh_hazlewood",
    displayName: "Josh Hazlewood",
    team: "australia",
    role: "bowler",
    battingOrder: 11,
  }),
]);

export async function seedDemoPlayers(client) {
  const players = [];

  for (const player of DEMO_PLAYERS) {
    players.push(
      await client.player.upsert({
        where: { seedKey: player.seedKey },
        create: player,
        update: {
          displayName: player.displayName,
          team: player.team,
          role: player.role,
          battingOrder: player.battingOrder,
        },
      }),
    );
  }

  return players;
}

async function runSeed() {
  let prisma;

  try {
    ({ default: prisma } = await import("../src/config/database.js"));
    const players = await seedDemoPlayers(prisma);
    console.log(`Upserted ${players.length} fixed demo players.`);
  } catch (error) {
    console.error("Demo player seed failed:", error);
    process.exitCode = 1;
  } finally {
    if (prisma) {
      await prisma.$disconnect();
    }
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  await runSeed();
}
