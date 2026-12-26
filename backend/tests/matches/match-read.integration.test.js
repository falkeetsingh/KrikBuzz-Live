import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
} from "@jest/globals";
import { randomUUID } from "node:crypto";
import request from "supertest";
import app from "../../src/app.js";
import prisma from "../../src/config/database.js";
import {
  getMatchBalls,
  listMatches,
  parseSinceCursor,
  toSafeSequenceNumber,
} from "../../src/modules/matches/match.service.js";
import { assertLocalTestDatabase } from "../auth/test-support.js";

const DEMO_FEED_ID = "demo";
const createdMatchIds = new Set();
const createdInningsIds = new Set();

let originalFeed;
let kohli;
let rohit;
let starc;

async function createFixture({
  sideAName = "India",
  sideBName = "Australia",
  status = "live",
  demoFeedId = null,
  startedAt = new Date(),
  lastBallSeq = 0n,
  lastCommentarySeq = 0n,
  firstRuns = 0,
  firstWickets = 0,
  firstLegalBalls = 0,
  firstStatus = status === "completed" ? "completed" : "in_progress",
  secondRuns = 0,
  secondWickets = 0,
  secondLegalBalls = 0,
  secondStatus = status === "completed" ? "completed" : "in_progress",
} = {}) {
  const completedAt = status === "completed" ? new Date() : null;
  const match = await prisma.cricketMatch.create({
    data: {
      sideAName,
      sideBName,
      status,
      demoFeedId,
      startedAt,
      completedAt,
      lastBallSeq,
      lastCommentarySeq,
    },
  });
  createdMatchIds.add(match.id);

  const first = await prisma.innings.create({
    data: {
      matchId: match.id,
      inningsNo: 1,
      battingSide: "side_a",
      status: firstStatus,
      runs: firstRuns,
      wickets: firstWickets,
      legalBalls: firstLegalBalls,
      completedAt: firstStatus === "completed" ? new Date() : null,
    },
  });
  createdInningsIds.add(first.id);

  const second = await prisma.innings.create({
    data: {
      matchId: match.id,
      inningsNo: 2,
      battingSide: "side_b",
      status: secondStatus,
      runs: secondRuns,
      wickets: secondWickets,
      legalBalls: secondLegalBalls,
      completedAt: secondStatus === "completed" ? new Date() : null,
    },
  });
  createdInningsIds.add(second.id);

  return { match, first, second };
}

beforeAll(async () => {
  assertLocalTestDatabase();

  originalFeed = await prisma.demoFeedState.findUnique({
    where: { id: DEMO_FEED_ID },
  });
  if (!originalFeed) {
    throw new Error("Expected seeded demo feed state to exist");
  }
  const existingLiveDemo = await prisma.cricketMatch.findMany({
    where: { demoFeedId: DEMO_FEED_ID, status: "live" },
    select: { id: true },
  });
  if (originalFeed.currentMatchId !== null || existingLiveDemo.length > 0) {
    throw new Error("Match read integration tests require an empty demo feed.");
  }

  kohli = await prisma.player.findUnique({ where: { seedKey: "india_virat_kohli" } });
  rohit = await prisma.player.findUnique({ where: { seedKey: "india_rohit_sharma" } });
  starc = await prisma.player.findUnique({ where: { seedKey: "australia_mitchell_starc" } });
});

afterAll(async () => {
  try {
    if (originalFeed) {
      await prisma.demoFeedState.update({
        where: { id: DEMO_FEED_ID },
        data: {
          currentMatchId: originalFeed.currentMatchId,
          lastSeq: originalFeed.lastSeq,
          lastCommentarySeq: originalFeed.lastCommentarySeq,
          updatedAt: originalFeed.updatedAt,
        },
      });
    }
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
  } finally {
    await prisma.$disconnect();
  }
});

describe("BigInt and cursor safety helpers", () => {
  it("accepts safe BigInt sequences and rejects unsafe/invalid values", () => {
    expect(toSafeSequenceNumber(0n)).toBe(0);
    expect(toSafeSequenceNumber(9007199254740991n)).toBe(9007199254740991);
    expect(() => toSafeSequenceNumber(9007199254740992n)).toThrow(
      expect.objectContaining({ statusCode: 500 }),
    );
    expect(() => toSafeSequenceNumber(-1n)).toThrow(
      expect.objectContaining({ statusCode: 500 }),
    );
    expect(() => toSafeSequenceNumber(42)).toThrow(
      expect.objectContaining({ statusCode: 500 }),
    );
  });

  it("parses decimal since cursors without precision loss and rejects invalid cursors", () => {
    expect(parseSinceCursor(undefined)).toBe(0n);
    expect(parseSinceCursor("")).toBe(0n);
    expect(parseSinceCursor("0")).toBe(0n);
    expect(parseSinceCursor("9007199254740991")).toBe(9007199254740991n);

    for (const bad of ["-1", "1.5", "01", "abc", " 5", "9007199254740992", "9007199254740993"]) {
      expect(() => parseSinceCursor(bad)).toThrow(
        expect.objectContaining({ statusCode: 400 }),
      );
    }
  });
});

describe("GET /api/matches", () => {
  it("handles empty state safely inside a RepeatableRead transaction using tx for all reads", async () => {
    let seenOptions = null;
    const tx = {
      demoFeedState: { findUnique: async () => null },
      cricketMatch: {
        findMany: async () => [],
        findUnique: async () => {
          throw new Error("Unexpected fallback lookup");
        },
      },
      player: { findMany: async () => [] },
    };
    const emptyClient = {
      demoFeedState: {
        findUnique: async () => {
          throw new Error("Must read through tx, not outer client");
        },
      },
      cricketMatch: {
        findMany: async () => {
          throw new Error("Must read through tx, not outer client");
        },
      },
      player: {
        findMany: async () => {
          throw new Error("Must read through tx, not outer client");
        },
      },
      $transaction: async (callback, options) => {
        seenOptions = options;
        return callback(tx);
      },
    };
    const result = await listMatches({}, { client: emptyClient });
    expect(seenOptions).toEqual({ isolationLevel: "RepeatableRead" });
    expect(result).toEqual({
      demoFeed: null,
      currentDemoMatchId: null,
      matches: [],
      players: [],
    });
  });

  it("returns null active demo fields and false flags when no demo match is active", async () => {
    const completed = await createFixture({
      status: "completed",
      demoFeedId: DEMO_FEED_ID,
      startedAt: new Date("2026-12-21T10:00:00.000Z"),
    });
    await prisma.demoFeedState.update({
      where: { id: DEMO_FEED_ID },
      data: { currentMatchId: null },
    });

    const res = await request(app).get("/api/matches").expect(200);
    expect(res.body.currentDemoMatchId).toBeNull();
    expect(res.body.demoFeed.currentMatchId).toBeNull();
    const found = res.body.matches.find((m) => m.id === completed.match.id);
    expect(found).toMatchObject({
      status: "completed",
      isCurrentDemoMatch: false,
    });
    for (const match of res.body.matches) {
      expect(match.isCurrentDemoMatch).toBe(false);
    }
  });

  it("prioritizes live matches ahead of >20 completed matches using enum ASC order", async () => {
    const baseMs = Date.parse("2026-11-01T00:00:00.000Z");
    const completedFixtures = [];
    for (let i = 0; i < 22; i += 1) {
      completedFixtures.push(
        await createFixture({
          status: "completed",
          demoFeedId: DEMO_FEED_ID,
          startedAt: new Date(baseMs + i * 60_000),
        }),
      );
    }
    const liveNonDemo = await createFixture({
      status: "live",
      demoFeedId: null,
      startedAt: new Date(baseMs - 60_000),
    });
    const liveDemo = await createFixture({
      status: "live",
      demoFeedId: DEMO_FEED_ID,
      startedAt: new Date(baseMs - 120_000),
    });

    await prisma.demoFeedState.update({
      where: { id: DEMO_FEED_ID },
      data: { currentMatchId: liveDemo.match.id },
    });

    try {
      const res = await request(app).get("/api/matches").expect(200);
      expect(res.body.matches).toHaveLength(20);
      expect(res.body.matches[0]).toMatchObject({
        id: liveDemo.match.id,
        status: "live",
        isCurrentDemoMatch: true,
      });
      expect(res.body.matches[1]).toMatchObject({
        id: liveNonDemo.match.id,
        status: "live",
        isCurrentDemoMatch: false,
      });
      expect(
        res.body.matches.slice(2).every((m) => m.status === "completed"),
      ).toBe(true);
      expect(res.body.matches.slice(2)).toHaveLength(18);
    } finally {
      await prisma.demoFeedState.update({
        where: { id: DEMO_FEED_ID },
        data: { currentMatchId: null },
      });
      await prisma.cricketMatch.update({
        where: { id: liveDemo.match.id },
        data: { status: "completed", completedAt: new Date() },
      });
    }
  });

  it("rejects unsafe BigInt sequence values with HTTP 500 rather than rounding", async () => {
    const unsafeSeq = 9007199254740992n;
    const unsafeListClient = {
      $transaction: async (callback) =>
        callback({
          demoFeedState: {
            findUnique: async () => ({
              id: DEMO_FEED_ID,
              currentMatchId: null,
              lastSeq: unsafeSeq,
              lastCommentarySeq: 0n,
            }),
          },
          cricketMatch: { findMany: async () => [] },
          player: { findMany: async () => [] },
        }),
    };
    await expect(
      listMatches({}, { client: unsafeListClient }),
    ).rejects.toMatchObject({ statusCode: 500 });

    const fakeMatchId = randomUUID();
    const unsafeBallClient = {
      cricketMatch: { findUnique: async () => ({ id: fakeMatchId }) },
      ball: {
        findMany: async () => [
          {
            id: randomUUID(),
            matchId: fakeMatchId,
            inningsId: randomUUID(),
            matchSeq: unsafeSeq,
            demoFeedId: null,
            demoFeedSeq: null,
            deliveryKind: "legal",
            batterRuns: 1,
            extraRuns: 0,
            wickets: 0,
            deliveredAt: new Date(),
            commentary: null,
            commentaryStatus: "pending",
            commentarySeq: null,
            strikerPlayerId: null,
            nonStrikerPlayerId: null,
            bowlerPlayerId: null,
            owningInnings: { inningsNo: 1, battingSide: "side_a" },
            strikerPlayer: null,
            nonStrikerPlayer: null,
            bowlerPlayer: null,
          },
        ],
        count: async () => 0,
      },
    };
    await expect(
      getMatchBalls(fakeMatchId, { since: "0" }, { client: unsafeBallClient }),
    ).rejects.toMatchObject({ statusCode: 500 });
  });

  it("returns active demo match first, preserves completed matches, exposes innings projections, and leaks no PII", async () => {
    const olderCompleted = await createFixture({
      status: "completed",
      demoFeedId: DEMO_FEED_ID,
      startedAt: new Date("2026-12-20T10:00:00.000Z"),
      lastBallSeq: 2n,
      firstRuns: 150,
      firstWickets: 7,
      firstLegalBalls: 120,
      secondRuns: 140,
      secondWickets: 10,
      secondLegalBalls: 114,
    });
    const activeDemo = await createFixture({
      status: "live",
      demoFeedId: DEMO_FEED_ID,
      startedAt: new Date("2026-12-26T10:00:00.000Z"),
      lastBallSeq: 3n,
      firstRuns: 120,
      firstWickets: 10,
      firstLegalBalls: 102,
      firstStatus: "completed",
      secondRuns: 25,
      secondWickets: 1,
      secondLegalBalls: 14,
      secondStatus: "in_progress",
    });
    await prisma.demoFeedState.update({
      where: { id: DEMO_FEED_ID },
      data: {
        currentMatchId: activeDemo.match.id,
        lastSeq: 5n,
        lastCommentarySeq: 0n,
      },
    });

    try {
      const res = await request(app).get("/api/matches").expect(200);
      expect(res.body.currentDemoMatchId).toBe(activeDemo.match.id);
      expect(res.body.demoFeed).toEqual({
        id: DEMO_FEED_ID,
        currentMatchId: activeDemo.match.id,
        lastBallSeq: 5,
        lastCommentarySeq: 0,
      });

      const active = res.body.matches[0];
      expect(active).toMatchObject({
        id: activeDemo.match.id,
        sideAName: "India",
        sideBName: "Australia",
        status: "live",
        demoFeedId: DEMO_FEED_ID,
        isCurrentDemoMatch: true,
        lastBallSeq: 3,
        currentInningsNo: 2,
        target: 121,
      });
      expect(active.currentInnings).toMatchObject({
        inningsNo: 2,
        battingSide: "side_b",
        battingTeam: "Australia",
        bowlingTeam: "India",
        runs: 25,
        wickets: 1,
        legalBalls: 14,
        overs: "2.2",
        runRate: 10.71,
        status: "in_progress",
      });

      const completed = res.body.matches.find((m) => m.id === olderCompleted.match.id);
      expect(completed).toMatchObject({
        id: olderCompleted.match.id,
        status: "completed",
        isCurrentDemoMatch: false,
        currentInningsNo: null,
        currentInnings: null,
        target: 151,
      });

      expect(Array.isArray(res.body.players)).toBe(true);
      const serialized = JSON.stringify(res.body);
      expect(serialized).not.toContain("passwordHash");
      expect(serialized).not.toContain("email");
    } finally {
      await prisma.demoFeedState.update({
        where: { id: DEMO_FEED_ID },
        data: { currentMatchId: null, lastSeq: originalFeed.lastSeq },
      });
      await prisma.cricketMatch.update({
        where: { id: activeDemo.match.id },
        data: { status: "completed", completedAt: new Date() },
      });
    }
  });
});

describe("GET /api/matches/:id/balls", () => {
  it("separates demoFeedSeq from matchSeq, resolves player names, paginates safely, and validates input", async () => {
    const firstDemo = await createFixture({
      status: "completed",
      demoFeedId: DEMO_FEED_ID,
      lastBallSeq: 2n,
    });
    const secondDemo = await createFixture({
      status: "live",
      demoFeedId: DEMO_FEED_ID,
      lastBallSeq: 3n,
    });
    const emptyMatch = await createFixture({ status: "live", demoFeedId: null });

    await prisma.demoFeedState.update({
      where: { id: DEMO_FEED_ID },
      data: { currentMatchId: secondDemo.match.id, lastSeq: 5n },
    });

    try {
      await prisma.ball.createMany({
        data: [
          {
            matchId: firstDemo.match.id,
            inningsId: firstDemo.first.id,
            matchSeq: 1n,
            demoFeedId: DEMO_FEED_ID,
            demoFeedSeq: 1n,
            deliveryKind: "legal",
            batterRuns: 1,
            extraRuns: 0,
            wickets: 0,
            strikerPlayerId: kohli?.id ?? null,
            nonStrikerPlayerId: rohit?.id ?? null,
            bowlerPlayerId: starc?.id ?? null,
          },
          {
            matchId: firstDemo.match.id,
            inningsId: firstDemo.first.id,
            matchSeq: 2n,
            demoFeedId: DEMO_FEED_ID,
            demoFeedSeq: 2n,
            deliveryKind: "wide",
            batterRuns: 0,
            extraRuns: 1,
            wickets: 0,
            strikerPlayerId: rohit?.id ?? null,
            nonStrikerPlayerId: kohli?.id ?? null,
            bowlerPlayerId: starc?.id ?? null,
          },
          {
            matchId: secondDemo.match.id,
            inningsId: secondDemo.first.id,
            matchSeq: 1n,
            demoFeedId: DEMO_FEED_ID,
            demoFeedSeq: 3n,
            deliveryKind: "legal",
            batterRuns: 4,
            extraRuns: 0,
            wickets: 0,
            strikerPlayerId: kohli?.id ?? null,
            nonStrikerPlayerId: rohit?.id ?? null,
            bowlerPlayerId: starc?.id ?? null,
          },
          {
            matchId: secondDemo.match.id,
            inningsId: secondDemo.first.id,
            matchSeq: 2n,
            demoFeedId: DEMO_FEED_ID,
            demoFeedSeq: 4n,
            deliveryKind: "no_ball",
            batterRuns: 6,
            extraRuns: 1,
            wickets: 0,
            strikerPlayerId: kohli?.id ?? null,
            nonStrikerPlayerId: rohit?.id ?? null,
            bowlerPlayerId: starc?.id ?? null,
          },
          {
            matchId: secondDemo.match.id,
            inningsId: secondDemo.first.id,
            matchSeq: 3n,
            demoFeedId: DEMO_FEED_ID,
            demoFeedSeq: 5n,
            deliveryKind: "legal",
            batterRuns: 0,
            extraRuns: 0,
            wickets: 1,
            strikerPlayerId: kohli?.id ?? null,
            nonStrikerPlayerId: rohit?.id ?? null,
            bowlerPlayerId: starc?.id ?? null,
          },
        ],
      });

      // Validation errors
      await request(app).get("/api/matches/not-a-uuid/balls").expect(400);
      await request(app).get(`/api/matches/${randomUUID()}/balls`).expect(404);
      for (const badSince of ["-1", "1.5", "abc", "9007199254740992"]) {
        await request(app)
          .get(`/api/matches/demo/balls?since=${badSince}`)
          .expect(400);
      }
      for (const badLimit of ["0", "-5", "201", "1.2", "abc"]) {
        await request(app)
          .get(`/api/matches/demo/balls?limit=${badLimit}`)
          .expect(400);
      }

      // Empty history
      const emptyRes = await request(app)
        .get(`/api/matches/${emptyMatch.match.id}/balls?since=0`)
        .expect(200);
      expect(emptyRes.body).toEqual({
        balls: [],
        hasMore: false,
        nextSince: 0,
      });

      // Demo pagination uses continuous demoFeedSeq across both matches (no skips/duplicates).
      const collected = [];
      let cursor = 0;
      let hasMore = true;
      while (hasMore) {
        const pageRes = await request(app)
          .get(`/api/matches/demo/balls?since=${cursor}&limit=2`)
          .expect(200);
        collected.push(...pageRes.body.balls);
        hasMore = pageRes.body.hasMore;
        cursor = pageRes.body.nextSince;
      }

      expect(collected.map((b) => b.seq)).toEqual([1, 2, 3, 4, 5]);
      expect(collected.map((b) => [b.matchId, b.matchSeq])).toEqual([
        [firstDemo.match.id, 1],
        [firstDemo.match.id, 2],
        [secondDemo.match.id, 1],
        [secondDemo.match.id, 2],
        [secondDemo.match.id, 3],
      ]);

      // Actual match uses matchSeq (1..3), NOT demoFeedSeq (3..5).
      const actualRes = await request(app)
        .get(`/api/matches/${secondDemo.match.id}/balls?since=1`)
        .expect(200);
      expect(actualRes.body.hasMore).toBe(false);
      expect(actualRes.body.nextSince).toBe(3);
      expect(actualRes.body.balls.map((b) => b.seq)).toEqual([2, 3]);
      expect(actualRes.body.balls.map((b) => b.demoFeedSeq)).toEqual([4, 5]);
      expect(actualRes.body.balls[0]).toMatchObject({
        inningsNo: 1,
        overNo: 1,
        ballInOver: 1,
        deliveryKind: "no_ball",
        batterRuns: 6,
        extraRuns: 1,
        totalRuns: 7,
        wickets: 0,
      });
      expect(actualRes.body.balls[1]).toMatchObject({
        inningsNo: 1,
        overNo: 1,
        ballInOver: 2,
        deliveryKind: "legal",
        wickets: 1,
      });

      if (kohli && rohit && starc) {
        expect(actualRes.body.balls[0]).toMatchObject({
          strikerName: kohli.displayName,
          nonStrikerName: rohit.displayName,
          bowlerName: starc.displayName,
        });
      }
    } finally {
      await prisma.ball.deleteMany({
        where: { matchId: { in: [firstDemo.match.id, secondDemo.match.id] } },
      });
      await prisma.demoFeedState.update({
        where: { id: DEMO_FEED_ID },
        data: {
          currentMatchId: null,
          lastSeq: originalFeed.lastSeq,
          lastCommentarySeq: originalFeed.lastCommentarySeq,
        },
      });
      await prisma.cricketMatch.update({
        where: { id: secondDemo.match.id },
        data: { status: "completed", completedAt: new Date() },
      });
    }
  });

  it("handles exact-full-page pagination and mid-innings over-boundary positions with wides and no-balls", async () => {
    const { match, first, second } = await createFixture({ status: "live" });

    // Innings 1: 6 legal balls (over 1), then wide (over 2.0), no-ball (over 2.0), legal (over 2.1).
    // Innings 2: 1 legal ball (over 1.1).
    const ballsData = [
      ...Array.from({ length: 6 }, (_, i) => ({
        matchId: match.id,
        inningsId: first.id,
        matchSeq: BigInt(i + 1),
        deliveryKind: "legal",
        batterRuns: 1,
        extraRuns: 0,
        wickets: 0,
      })),
      {
        matchId: match.id,
        inningsId: first.id,
        matchSeq: 7n,
        deliveryKind: "wide",
        batterRuns: 0,
        extraRuns: 1,
        wickets: 0,
      },
      {
        matchId: match.id,
        inningsId: first.id,
        matchSeq: 8n,
        deliveryKind: "no_ball",
        batterRuns: 2,
        extraRuns: 1,
        wickets: 0,
      },
      {
        matchId: match.id,
        inningsId: first.id,
        matchSeq: 9n,
        deliveryKind: "legal",
        batterRuns: 4,
        extraRuns: 0,
        wickets: 0,
      },
      {
        matchId: match.id,
        inningsId: second.id,
        matchSeq: 10n,
        deliveryKind: "legal",
        batterRuns: 0,
        extraRuns: 0,
        wickets: 0,
      },
    ];
    await prisma.ball.createMany({ data: ballsData });

    // Exact-full-page: 4 remaining balls after seq 6 with limit=4 -> hasMore: false.
    const exactPage = await request(app)
      .get(`/api/matches/${match.id}/balls?since=6&limit=4`)
      .expect(200);
    expect(exactPage.body.hasMore).toBe(false);
    expect(exactPage.body.nextSince).toBe(10);
    expect(
      exactPage.body.balls.map((b) => [
        b.seq,
        b.inningsNo,
        b.overNo,
        b.ballInOver,
        b.deliveryKind,
      ]),
    ).toEqual([
      [7, 1, 2, 0, "wide"],
      [8, 1, 2, 0, "no_ball"],
      [9, 1, 2, 1, "legal"],
      [10, 2, 1, 1, "legal"],
    ]);
  });
});
