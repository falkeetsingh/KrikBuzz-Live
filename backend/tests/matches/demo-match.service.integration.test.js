import { afterAll, beforeAll, describe, expect, it, jest } from "@jest/globals";
import { randomUUID } from "node:crypto";
import prisma from "../../src/config/database.js";
import {
  ensureActiveDemoMatch,
  transitionDemoMatch,
} from "../../src/modules/matches/demo-match.service.js";
import { assertLocalTestDatabase } from "../auth/test-support.js";

const DEMO_FEED_ID = "demo";
const createdMatchIds = new Set();
const createdInningsIds = new Set();
let originalCurrentMatchId;
let originalLastSeq;
let originalLastCommentarySeq;

function trackMatch(match) {
  createdMatchIds.add(match.id);
  for (const innings of match.innings ?? []) {
    createdInningsIds.add(innings.id);
  }
}

async function lockAndSetCurrentMatchId(currentMatchId) {
  await prisma.$transaction(async (tx) => {
    const feedLocks = await tx.$queryRaw`
      SELECT "id"
      FROM "demo_feed_state"
      WHERE "id" = ${DEMO_FEED_ID}
      FOR UPDATE
    `;

    if (feedLocks.length === 0) {
      throw new Error("Demo feed state is not initialized");
    }

    await tx.demoFeedState.update({
      where: { id: DEMO_FEED_ID },
      data: { currentMatchId },
    });
  });
}

async function ensureAndTrackTestMatch() {
  await assertCurrentFeedIsOwnedOrEmpty();
  const match = await ensureActiveDemoMatch();
  trackMatch(match);
  return match;
}

async function assertCurrentFeedIsOwnedOrEmpty() {
  const [feedState, liveMatches] = await Promise.all([
    prisma.demoFeedState.findUnique({
      where: { id: DEMO_FEED_ID },
      select: { currentMatchId: true },
    }),
    prisma.cricketMatch.findMany({
      where: { demoFeedId: DEMO_FEED_ID, status: "live" },
      select: { id: true },
    }),
  ]);
  if (!feedState) {
    throw new Error("Expected the seeded demo feed state to exist");
  }
  if (
    (feedState.currentMatchId !== null &&
      !createdMatchIds.has(feedState.currentMatchId)) ||
    liveMatches.some(({ id }) => !createdMatchIds.has(id))
  ) {
    throw new Error("Demo match test encountered a match it does not own");
  }
}

async function completeInnings(match) {
  const completedAt = new Date();
  await prisma.innings.updateMany({
    where: { matchId: match.id },
    data: { status: "completed", completedAt },
  });
  return prisma.innings.findMany({
    where: { matchId: match.id },
    orderBy: { inningsNo: "asc" },
  });
}

beforeAll(async () => {
  assertLocalTestDatabase();

  const feedState = await prisma.demoFeedState.findUnique({
    where: { id: DEMO_FEED_ID },
  });
  if (!feedState) {
    throw new Error("Expected the seeded demo feed state to exist");
  }

  originalCurrentMatchId = feedState.currentMatchId;
  originalLastSeq = feedState.lastSeq;
  originalLastCommentarySeq = feedState.lastCommentarySeq;

  const liveDemoMatches = await prisma.cricketMatch.findMany({
    where: { demoFeedId: DEMO_FEED_ID, status: "live" },
    select: { id: true },
  });

  if (originalCurrentMatchId !== null || liveDemoMatches.length > 0) {
    throw new Error(
      "Demo match lifecycle tests require an empty current demo feed; no existing match was changed.",
    );
  }
});

afterAll(async () => {
  try {
    const matchIds = [...createdMatchIds];
    const inningsIds = [...createdInningsIds];

    if (matchIds.length > 0) {
      const feedState = await prisma.demoFeedState.findUnique({
        where: { id: DEMO_FEED_ID },
        select: { currentMatchId: true },
      });

      if (createdMatchIds.has(feedState?.currentMatchId)) {
        await lockAndSetCurrentMatchId(originalCurrentMatchId ?? null);
      }

      await prisma.ball.deleteMany({
        where: { matchId: { in: matchIds } },
      });
    }

    if (inningsIds.length > 0) {
      await prisma.innings.deleteMany({
        where: { id: { in: inningsIds } },
      });
    }

    if (matchIds.length > 0) {
      await prisma.cricketMatch.deleteMany({
        where: { id: { in: matchIds } },
      });
    }
  } finally {
    await prisma.$disconnect();
  }
});

describe("ensureActiveDemoMatch integration", () => {
  it("creates one active demo match and exactly two initialized innings", async () => {
    const countersBefore = await prisma.demoFeedState.findUnique({
      where: { id: DEMO_FEED_ID },
      select: { lastSeq: true, lastCommentarySeq: true },
    });

    const match = await ensureAndTrackTestMatch();
    const feedState = await prisma.demoFeedState.findUnique({
      where: { id: DEMO_FEED_ID },
    });

    expect(match).toMatchObject({
      sideAName: "India",
      sideBName: "Australia",
      demoFeedId: DEMO_FEED_ID,
      status: "live",
      completedAt: null,
    });
    expect(match.innings).toHaveLength(2);
    expect(match.innings.map(({ inningsNo, battingSide }) => ({
      inningsNo,
      battingSide,
    }))).toEqual([
      { inningsNo: 1, battingSide: "side_a" },
      { inningsNo: 2, battingSide: "side_b" },
    ]);

    for (const innings of match.innings) {
      expect(innings).toMatchObject({
        matchId: match.id,
        status: "in_progress",
        runs: 0,
        wickets: 0,
        legalBalls: 0,
        completedAt: null,
      });
      expect(innings.startedAt).toBeInstanceOf(Date);
    }

    expect(feedState.currentMatchId).toBe(match.id);
    expect(feedState.lastSeq).toBe(countersBefore.lastSeq);
    expect(feedState.lastCommentarySeq).toBe(
      countersBefore.lastCommentarySeq,
    );
  });

  it("returns the same active match on repeat calls without creating another", async () => {
    const first = await ensureAndTrackTestMatch();
    const matchesBefore = await prisma.cricketMatch.count({
      where: { demoFeedId: DEMO_FEED_ID },
    });
    const second = await ensureAndTrackTestMatch();
    const matchesAfter = await prisma.cricketMatch.count({
      where: { demoFeedId: DEMO_FEED_ID },
    });

    expect(second.id).toBe(first.id);
    expect(second.innings.map(({ id }) => id)).toEqual(
      first.innings.map(({ id }) => id),
    );
    expect(matchesAfter).toBe(matchesBefore);
  });

  it("does not reset either existing demo-feed sequence counter", async () => {
    const before = await prisma.demoFeedState.findUnique({
      where: { id: DEMO_FEED_ID },
      select: { lastSeq: true, lastCommentarySeq: true },
    });

    await ensureAndTrackTestMatch();

    const after = await prisma.demoFeedState.findUnique({
      where: { id: DEMO_FEED_ID },
      select: { lastSeq: true, lastCommentarySeq: true },
    });

    expect(after).toEqual(before);
  });

  it("rejects a pointer to a completed demo match without replacing it", async () => {
    const activeMatch = await ensureAndTrackTestMatch();
    const inconsistentMatch = await prisma.cricketMatch.create({
      data: {
        sideAName: `Inconsistent pointer A ${randomUUID()}`,
        sideBName: "Australia",
        demoFeedId: DEMO_FEED_ID,
        status: "completed",
        completedAt: new Date(),
      },
      select: { id: true },
    });
    createdMatchIds.add(inconsistentMatch.id);

    await lockAndSetCurrentMatchId(inconsistentMatch.id);

    try {
      const matchCountBefore = await prisma.cricketMatch.count({
        where: { demoFeedId: DEMO_FEED_ID },
      });

      await expect(ensureActiveDemoMatch()).rejects.toMatchObject({
        statusCode: 409,
      });

      const feedState = await prisma.demoFeedState.findUnique({
        where: { id: DEMO_FEED_ID },
        select: { currentMatchId: true },
      });
      const matchCountAfter = await prisma.cricketMatch.count({
        where: { demoFeedId: DEMO_FEED_ID },
      });

      expect(feedState.currentMatchId).toBe(inconsistentMatch.id);
      expect(matchCountAfter).toBe(matchCountBefore);
    } finally {
      await lockAndSetCurrentMatchId(activeMatch.id);
    }
  });

  it("completes the current match and creates a fresh active successor", async () => {
    const oldMatch = await ensureAndTrackTestMatch();
    const oldInningsBefore = await completeInnings(oldMatch);
    const countersBefore = await prisma.demoFeedState.findUnique({
      where: { id: DEMO_FEED_ID },
      select: { lastSeq: true, lastCommentarySeq: true },
    });

    const result = await transitionDemoMatch();
    trackMatch(result.completedMatch);
    trackMatch(result.newMatch);

    const feedState = await prisma.demoFeedState.findUnique({
      where: { id: DEMO_FEED_ID },
    });
    const oldInningsAfter = await prisma.innings.findMany({
      where: { matchId: oldMatch.id },
      orderBy: { inningsNo: "asc" },
    });

    expect(result.completedMatch.id).toBe(oldMatch.id);
    expect(result.completedMatch.status).toBe("completed");
    expect(result.completedMatch.completedAt).toBeInstanceOf(Date);
    expect(oldInningsAfter).toEqual(oldInningsBefore);
    expect(result.newMatch.id).not.toBe(oldMatch.id);
    expect(result.newMatch).toMatchObject({
      sideAName: "India",
      sideBName: "Australia",
      demoFeedId: DEMO_FEED_ID,
      status: "live",
      lastBallSeq: 0n,
      completedAt: null,
    });
    expect(result.newMatch.innings).toHaveLength(2);
    expect(
      result.newMatch.innings.map(({ inningsNo, battingSide }) => ({
        inningsNo,
        battingSide,
      })),
    ).toEqual([
      { inningsNo: 1, battingSide: "side_a" },
      { inningsNo: 2, battingSide: "side_b" },
    ]);
    for (const innings of result.newMatch.innings) {
      expect(innings).toMatchObject({
        matchId: result.newMatch.id,
        status: "in_progress",
        runs: 0,
        wickets: 0,
        legalBalls: 0,
        completedAt: null,
      });
    }
    expect(feedState.currentMatchId).toBe(result.newMatch.id);
    expect(feedState.lastSeq).toBe(countersBefore.lastSeq);
    expect(feedState.lastCommentarySeq).toBe(
      countersBefore.lastCommentarySeq,
    );
  });

  it("rejects transition until both innings are completed without changing state", async () => {
    const currentMatch = await ensureAndTrackTestMatch();
    await prisma.innings.update({
      where: { matchId_inningsNo: { matchId: currentMatch.id, inningsNo: 1 } },
      data: { status: "completed", completedAt: new Date() },
    });
    const before = await prisma.demoFeedState.findUnique({
      where: { id: DEMO_FEED_ID },
      select: { currentMatchId: true },
    });
    const matchCountBefore = await prisma.cricketMatch.count({
      where: { demoFeedId: DEMO_FEED_ID },
    });

    await expect(transitionDemoMatch()).rejects.toMatchObject({
      statusCode: 409,
    });

    const matchAfter = await prisma.cricketMatch.findUnique({
      where: { id: currentMatch.id },
      include: { innings: { orderBy: { inningsNo: "asc" } } },
    });
    const feedAfter = await prisma.demoFeedState.findUnique({
      where: { id: DEMO_FEED_ID },
      select: { currentMatchId: true },
    });
    const matchCountAfter = await prisma.cricketMatch.count({
      where: { demoFeedId: DEMO_FEED_ID },
    });

    expect(matchAfter.status).toBe("live");
    expect(matchAfter.completedAt).toBeNull();
    expect(matchAfter.innings.map(({ status }) => status)).toEqual([
      "completed",
      "in_progress",
    ]);
    expect(feedAfter.currentMatchId).toBe(before.currentMatchId);
    expect(matchCountAfter).toBe(matchCountBefore);
  });

  it("serializes simultaneous transitions and creates only one successor", async () => {
    const currentMatch = await ensureAndTrackTestMatch();
    await completeInnings(currentMatch);
    const matchCountBefore = await prisma.cricketMatch.count({
      where: { demoFeedId: DEMO_FEED_ID },
    });

    const results = await Promise.allSettled([
      transitionDemoMatch(),
      transitionDemoMatch(),
    ]);
    const successes = results.filter(({ status }) => status === "fulfilled");
    const failures = results.filter(({ status }) => status === "rejected");
    for (const { value } of successes) {
      trackMatch(value.completedMatch);
      trackMatch(value.newMatch);
    }

    const matchCountAfter = await prisma.cricketMatch.count({
      where: { demoFeedId: DEMO_FEED_ID },
    });
    const liveMatches = await prisma.cricketMatch.findMany({
      where: { demoFeedId: DEMO_FEED_ID, status: "live" },
      select: { id: true },
    });

    expect(successes).toHaveLength(1);
    expect(failures).toHaveLength(1);
    expect(failures[0].reason.statusCode).toBe(409);
    expect(matchCountAfter).toBe(matchCountBefore + 1);
    expect(liveMatches).toHaveLength(1);
    expect(liveMatches[0].id).toBe(successes[0].value.newMatch.id);
  });

  it("rolls back match completion and the pointer if successor innings creation fails", async () => {
    const currentMatch = await ensureAndTrackTestMatch();
    await completeInnings(currentMatch);
    const feedBefore = await prisma.demoFeedState.findUnique({
      where: { id: DEMO_FEED_ID },
      select: { currentMatchId: true },
    });
    const matchCountBefore = await prisma.cricketMatch.count({
      where: { demoFeedId: DEMO_FEED_ID },
    });
    const originalTransaction = prisma.$transaction.bind(prisma);
    const transactionSpy = jest
      .spyOn(prisma, "$transaction")
      .mockImplementation((callback, ...options) =>
        originalTransaction(
          async (tx) => {
            const inningsModel = tx.innings;
            const txWithFailingInningsCreate = new Proxy(tx, {
              get(target, property) {
                if (property === "innings") {
                  return new Proxy(inningsModel, {
                    get(modelTarget, method) {
                      if (method === "createMany") {
                        return async (...args) => {
                          await modelTarget.createMany.bind(modelTarget)(...args);
                          throw new Error("Injected successor innings failure");
                        };
                      }
                      const value = Reflect.get(
                        modelTarget,
                        method,
                        modelTarget,
                      );
                      return typeof value === "function"
                        ? value.bind(modelTarget)
                        : value;
                    },
                  });
                }
                const value = Reflect.get(target, property, target);
                return typeof value === "function" ? value.bind(target) : value;
              },
            });
            return callback(txWithFailingInningsCreate);
          },
          ...options,
        ),
      );

    try {
      await expect(transitionDemoMatch()).rejects.toThrow(
        "Injected successor innings failure",
      );
    } finally {
      transactionSpy.mockRestore();
    }

    const matchAfter = await prisma.cricketMatch.findUnique({
      where: { id: currentMatch.id },
      select: { status: true, completedAt: true },
    });
    const feedAfter = await prisma.demoFeedState.findUnique({
      where: { id: DEMO_FEED_ID },
      select: { currentMatchId: true },
    });
    const matchCountAfter = await prisma.cricketMatch.count({
      where: { demoFeedId: DEMO_FEED_ID },
    });

    expect(matchAfter).toEqual({ status: "live", completedAt: null });
    expect(feedAfter.currentMatchId).toBe(feedBefore.currentMatchId);
    expect(matchCountAfter).toBe(matchCountBefore);
  });
});
