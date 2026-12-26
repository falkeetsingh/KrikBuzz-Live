import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import request from "supertest";
import app from "../../src/app.js";
import prisma from "../../src/config/database.js";
import {
  askMatchQuestion,
  buildMatchFacts,
} from "../../src/modules/ask-match/ask-match.service.js";
import {
  assertLocalTestDatabase,
  restoreEnvironmentVariable,
  uniqueTestEmail,
} from "../auth/test-support.js";

const JWT_SECRET = `ask-match-integration-${randomUUID()}`;
const createdUserIds = new Set();
const createdMatchIds = new Set();
const createdInningsIds = new Set();

let oldJwtSecret;
let oldGeminiApiKey;
let originalFetch;
let fan;
let admin;
let kohli;
let rohit;
let starc;

function tokenFor(user) {
  return jwt.sign({}, JWT_SECRET, {
    subject: user.id,
    expiresIn: "1h",
  });
}

function geminiAnswerResponse(answer) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      candidates: [
        {
          finishReason: "STOP",
          content: {
            parts: [{ text: JSON.stringify({ answer }) }],
          },
        },
      ],
    }),
  };
}

async function createUser(name, role = "fan") {
  const user = await prisma.appUser.create({
    data: {
      email: uniqueTestEmail(`ask-${name}`),
      passwordHash: "not-a-real-password-hash",
      name,
      role,
    },
    select: { id: true, name: true, role: true },
  });
  createdUserIds.add(user.id);
  return user;
}

async function createSampleMatch() {
  const match = await prisma.cricketMatch.create({
    data: {
      sideAName: "India",
      sideBName: "Australia",
      status: "completed",
      completedAt: new Date(),
    },
  });
  createdMatchIds.add(match.id);

  const first = await prisma.innings.create({
    data: {
      matchId: match.id,
      inningsNo: 1,
      battingSide: "side_a",
      status: "completed",
      runs: 17,
      wickets: 1,
      legalBalls: 4,
      completedAt: new Date(),
    },
  });
  createdInningsIds.add(first.id);

  const second = await prisma.innings.create({
    data: {
      matchId: match.id,
      inningsNo: 2,
      battingSide: "side_b",
      status: "completed",
      runs: 8,
      wickets: 0,
      legalBalls: 2,
      completedAt: new Date(),
    },
  });
  createdInningsIds.add(second.id);

  await prisma.ball.createMany({
    data: [
      {
        matchId: match.id,
        inningsId: first.id,
        matchSeq: 1n,
        deliveryKind: "wide",
        batterRuns: 0,
        extraRuns: 1,
        wickets: 0,
        strikerPlayerId: kohli?.id ?? null,
        nonStrikerPlayerId: rohit?.id ?? null,
        bowlerPlayerId: starc?.id ?? null,
      },
      {
        matchId: match.id,
        inningsId: first.id,
        matchSeq: 2n,
        deliveryKind: "no_ball",
        batterRuns: 4,
        extraRuns: 1,
        wickets: 0,
        strikerPlayerId: kohli?.id ?? null,
        nonStrikerPlayerId: rohit?.id ?? null,
        bowlerPlayerId: starc?.id ?? null,
      },
      {
        matchId: match.id,
        inningsId: first.id,
        matchSeq: 3n,
        deliveryKind: "legal",
        batterRuns: 0,
        extraRuns: 1,
        wickets: 0,
        strikerPlayerId: kohli?.id ?? null,
        nonStrikerPlayerId: rohit?.id ?? null,
        bowlerPlayerId: starc?.id ?? null,
      },
      {
        matchId: match.id,
        inningsId: first.id,
        matchSeq: 4n,
        deliveryKind: "legal",
        batterRuns: 4,
        extraRuns: 0,
        wickets: 0,
        strikerPlayerId: kohli?.id ?? null,
        nonStrikerPlayerId: rohit?.id ?? null,
        bowlerPlayerId: starc?.id ?? null,
      },
      {
        matchId: match.id,
        inningsId: first.id,
        matchSeq: 5n,
        deliveryKind: "legal",
        batterRuns: 6,
        extraRuns: 0,
        wickets: 0,
        strikerPlayerId: kohli?.id ?? null,
        nonStrikerPlayerId: rohit?.id ?? null,
        bowlerPlayerId: starc?.id ?? null,
      },
      {
        matchId: match.id,
        inningsId: first.id,
        matchSeq: 6n,
        deliveryKind: "legal",
        batterRuns: 0,
        extraRuns: 0,
        wickets: 1,
        strikerPlayerId: kohli?.id ?? null,
        nonStrikerPlayerId: rohit?.id ?? null,
        bowlerPlayerId: starc?.id ?? null,
      },
      {
        matchId: match.id,
        inningsId: second.id,
        matchSeq: 7n,
        deliveryKind: "legal",
        batterRuns: 4,
        extraRuns: 0,
        wickets: 0,
      },
      {
        matchId: match.id,
        inningsId: second.id,
        matchSeq: 8n,
        deliveryKind: "legal",
        batterRuns: 4,
        extraRuns: 0,
        wickets: 0,
      },
    ],
  });

  return match;
}

beforeAll(async () => {
  assertLocalTestDatabase();
  oldJwtSecret = process.env.JWT_SECRET;
  oldGeminiApiKey = process.env.GEMINI_API_KEY;
  originalFetch = globalThis.fetch;

  process.env.JWT_SECRET = JWT_SECRET;
  process.env.GEMINI_API_KEY = "ask-test-key";

  fan = await createUser("Ask Fan", "fan");
  admin = await createUser("Ask Admin", "admin");
  kohli = await prisma.player.findUnique({ where: { seedKey: "india_virat_kohli" } });
  rohit = await prisma.player.findUnique({ where: { seedKey: "india_rohit_sharma" } });
  starc = await prisma.player.findUnique({ where: { seedKey: "australia_mitchell_starc" } });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  process.env.GEMINI_API_KEY = "ask-test-key";
  jest.restoreAllMocks();
});

afterAll(async () => {
  try {
    if (createdInningsIds.size > 0) {
      await prisma.ball.deleteMany({
        where: { inningsId: { in: [...createdInningsIds] } },
      });
      await prisma.innings.deleteMany({
        where: { id: { in: [...createdInningsIds] } },
      });
    }
    if (createdMatchIds.size > 0) {
      await prisma.cricketMatch.deleteMany({
        where: { id: { in: [...createdMatchIds] } },
      });
    }
    if (createdUserIds.size > 0) {
      await prisma.appUser.deleteMany({
        where: { id: { in: [...createdUserIds] } },
      });
    }
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnvironmentVariable("JWT_SECRET", oldJwtSecret);
    restoreEnvironmentVariable("GEMINI_API_KEY", oldGeminiApiKey);
    await prisma.$disconnect();
  }
});

describe("Ask the Match facts and API", () => {
  it("computes exact deterministic cricket arithmetic and includes explicit data limitations", async () => {
    const match = await createSampleMatch();
    const loaded = await prisma.cricketMatch.findUnique({
      where: { id: match.id },
      include: {
        innings: { orderBy: { inningsNo: "asc" } },
        balls: {
          orderBy: { matchSeq: "asc" },
          select: {
            inningsId: true,
            matchSeq: true,
            deliveryKind: true,
            batterRuns: true,
            extraRuns: true,
            wickets: true,
            strikerPlayer: { select: { id: true, displayName: true, team: true } },
            nonStrikerPlayer: { select: { id: true, displayName: true, team: true } },
            bowlerPlayer: { select: { id: true, displayName: true, team: true } },
          },
        },
      },
    });

    const facts = buildMatchFacts(loaded, "What happened in over 1?");
    expect(facts.match.result).toBe("India won by 9 runs");
    expect(facts.innings[0]).toMatchObject({
      inningsNo: 1,
      battingTeam: "India",
      runs: 17,
      wickets: 1,
      legalBalls: 4,
      overs: "0.4",
      runRate: 25.5,
      wides: 1,
      noBalls: 1,
      extraRuns: 3,
      fours: 2,
      sixes: 1,
      // Only legal ball with batterRuns=0 && extraRuns=0 (ball 6).
      // Legal ball with extraRuns=1 (ball 3), wide (ball 1), and no-ball (ball 2) are excluded.
      dotBalls: 1,
    });
    expect(facts.innings[1]).toMatchObject({
      inningsNo: 2,
      battingTeam: "Australia",
      runs: 8,
      wickets: 0,
      legalBalls: 2,
      overs: "0.2",
      runRate: 24,
      target: 18,
    });

    if (kohli && starc) {
      // ballsFaced excludes both wide (ball 1) and no-ball (ball 2).
      expect(facts.playerBatting[0]).toMatchObject({
        displayName: "Virat Kohli",
        runs: 14,
        ballsFaced: 4,
        fours: 2,
        sixes: 1,
        strikeRate: 350,
      });
      // Bowler stats omit runsConceded, economy, and wickets due to schema limits.
      const bowlingEntry = facts.playerBowling[0];
      expect(bowlingEntry).toEqual({
        displayName: "Mitchell Starc",
        team: "australia",
        legalBalls: 4,
        overs: "0.4",
        batterRunsConceded: 14,
        wides: 1,
        noBalls: 1,
      });
      expect(bowlingEntry.runsConceded).toBeUndefined();
      expect(bowlingEntry.economy).toBeUndefined();
      expect(bowlingEntry.wickets).toBeUndefined();
    }

    expect(facts.requestedOverDeliveries).toHaveLength(8);
    expect(facts.statDefinitions).toMatchObject({
      ballsFaced: expect.stringContaining("excludes wides and no-balls"),
      dotBalls: expect.stringContaining("batterRuns === 0 && extraRuns === 0"),
    });
    expect(facts.dataLimitations).toEqual(
      expect.arrayContaining([
        expect.stringContaining("Dismissal types"),
        expect.stringContaining("Bowler-credited wickets are omitted"),
        expect.stringContaining("Bowler runs conceded and bowling economy are omitted"),
        expect.stringContaining("Toss"),
        expect.stringContaining("Venue"),
      ]),
    );
  });

  it("enforces auth, UUID-only validation, exact { answer } contract, and 503 on AI failures", async () => {
    const match = await createSampleMatch();

    await request(app)
      .post(`/api/matches/${match.id}/ask`)
      .send({ question: "What is the score?" })
      .expect(401);

    const auth = `Bearer ${tokenFor(fan)}`;
    const adminAuth = `Bearer ${tokenFor(admin)}`;

    await request(app)
      .post("/api/matches/demo/ask")
      .set("Authorization", auth)
      .send({ question: "Score?" })
      .expect(400);

    await request(app)
      .post(`/api/matches/${randomUUID()}/ask`)
      .set("Authorization", auth)
      .send({ question: "Score?" })
      .expect(404);

    for (const badBody of [
      {},
      { question: 42 },
      { question: "   " },
      { question: "who\0won" },
      { question: "a".repeat(501) },
    ]) {
      await request(app)
        .post(`/api/matches/${match.id}/ask`)
        .set("Authorization", auth)
        .send(badBody)
        .expect(400);
    }

    globalThis.fetch = jest.fn(async () =>
      geminiAnswerResponse("India won by 3 runs after scoring 11/1 in 0.3 overs."),
    );

    const okRes = await request(app)
      .post(`/api/matches/${match.id}/ask`)
      .set("Authorization", adminAuth)
      .send({ question: "  Who won?  " })
      .expect(200);
    expect(okRes.body).toEqual({
      answer: "India won by 3 runs after scoring 11/1 in 0.3 overs.",
    });
    expect(Object.keys(okRes.body)).toEqual(["answer"]);

    // Verify unsupported question sends dataLimitations and honest instructions.
    globalThis.fetch = jest.fn(async () =>
      geminiAnswerResponse("The stored match data does not include toss information."),
    );
    await request(app)
      .post(`/api/matches/${match.id}/ask`)
      .set("Authorization", auth)
      .send({ question: "Who won the toss?" })
      .expect(200)
      .expect(({ body }) => {
        expect(body.answer).toContain("does not include toss");
      });
    const sentBody = JSON.parse(globalThis.fetch.mock.calls[0][1].body);
    expect(sentBody.contents[0].parts[0].text).toContain("dataLimitations");

    // Missing API key -> explicit 503.
    delete process.env.GEMINI_API_KEY;
    await request(app)
      .post(`/api/matches/${match.id}/ask`)
      .set("Authorization", auth)
      .send({ question: "Score?" })
      .expect(503)
      .expect(({ body }) => {
        expect(body).toEqual({
          success: false,
          message: "AI service unavailable",
        });
      });

    // Malformed Gemini output -> 503.
    process.env.GEMINI_API_KEY = "ask-test-key";
    globalThis.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [{ finishReason: "STOP", content: { parts: [{ text: "{bad" }] } }],
      }),
    }));
    await request(app)
      .post(`/api/matches/${match.id}/ask`)
      .set("Authorization", auth)
      .send({ question: "Score?" })
      .expect(503);

    // Timeout / outage via direct service call -> 503.
    await expect(
      askMatchQuestion(
        { matchId: match.id, question: "Score?" },
        {
          fetchImpl: async () => {
            throw new TypeError("network down");
          },
        },
      ),
    ).rejects.toMatchObject({ statusCode: 503, message: "AI service unavailable" });
  });
});
