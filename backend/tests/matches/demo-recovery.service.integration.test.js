import { afterAll, beforeAll, describe, expect, it, jest } from "@jest/globals";
import { randomUUID } from "node:crypto";
import prisma from "../../src/config/database.js";
import { recoverDemoMatch } from "../../src/modules/matches/demo-recovery.service.js";
import { ensureActiveDemoMatch } from "../../src/modules/matches/demo-match.service.js";
import { assertLocalTestDatabase } from "../auth/test-support.js";

const DEMO_FEED_ID = "demo";
const createdMatchIds = new Set();
const createdInningsIds = new Set();
let originalCurrentMatchId;
let originalLastSeq;
let originalLastCommentarySeq;
let setupComplete = false;

function trackMatch(match) {
  createdMatchIds.add(match.id);
  for (const innings of match.innings ?? []) {
    createdInningsIds.add(innings.id);
  }
}

async function ensureAndTrackMatch() {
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
    throw new Error("Demo recovery test encountered a match it does not own");
  }
}

async function setInningsStatus(matchId, inningsNo, status) {
  await prisma.innings.update({
    where: { matchId_inningsNo: { matchId, inningsNo } },
    data: {
      status,
      completedAt: status === "completed" ? new Date() : null,
    },
  });
}

async function createPersistedBallFixture(matchId) {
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

    await tx.$queryRaw`
      SELECT "id"
      FROM "cricket_match"
      WHERE "id" = ${matchId}::uuid
      FOR UPDATE
    `;
    const inningsLocks = await tx.$queryRaw`
      SELECT "id"
      FROM "innings"
      WHERE "match_id" = ${matchId}::uuid
        AND "innings_no" = 1
      FOR UPDATE
    `;
    if (inningsLocks.length === 0) {
      throw new Error("Expected first innings to exist");
    }

    const [feedState, match, innings] = await Promise.all([
      tx.demoFeedState.findUnique({ where: { id: DEMO_FEED_ID } }),
      tx.cricketMatch.findUnique({ where: { id: matchId } }),
      tx.innings.findUnique({
        where: { matchId_inningsNo: { matchId, inningsNo: 1 } },
        select: { id: true, runs: true, wickets: true, legalBalls: true },
      }),
    ]);
    if (!innings) {
      throw new Error("Expected first innings to exist");
    }
    const matchSeq = match.lastBallSeq;
    const demoFeedSeq = feedState.lastSeq;
    const commentarySeq = feedState.lastCommentarySeq + 1n;

    await tx.ball.createMany({
      data: [
        {
          matchId,
          inningsId: innings.id,
          matchSeq: matchSeq + 1n,
          demoFeedId: DEMO_FEED_ID,
          demoFeedSeq: demoFeedSeq + 1n,
          deliveryKind: "legal",
          batterRuns: 2,
          extraRuns: 1,
          commentary: "Recovery fixture commentary",
          commentaryStatus: "completed",
          commentarySeq,
        },
        {
          matchId,
          inningsId: innings.id,
          matchSeq: matchSeq + 2n,
          demoFeedId: DEMO_FEED_ID,
          demoFeedSeq: demoFeedSeq + 2n,
          deliveryKind: "wide",
          batterRuns: 0,
          extraRuns: 1,
        },
        {
          matchId,
          inningsId: innings.id,
          matchSeq: matchSeq + 3n,
          demoFeedId: DEMO_FEED_ID,
          demoFeedSeq: demoFeedSeq + 3n,
          deliveryKind: "legal",
          batterRuns: 0,
          extraRuns: 0,
          wickets: 1,
        },
      ],
    });

    await tx.cricketMatch.update({
      where: { id: matchId },
      data: { lastBallSeq: matchSeq + 3n },
    });
    await tx.demoFeedState.update({
      where: { id: DEMO_FEED_ID },
      data: {
        lastSeq: demoFeedSeq + 3n,
        lastCommentarySeq: commentarySeq,
      },
    });
    await tx.innings.update({
      where: { matchId_inningsNo: { matchId, inningsNo: 1 } },
      data: {
        runs: innings.runs + 4,
        wickets: innings.wickets + 1,
        legalBalls: innings.legalBalls + 2,
      },
    });
  });
}

async function lockAndUpdateFeed(data) {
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
      data,
    });
  });
}

async function lockAndUpdateSequences({
  matchId,
  ballId,
  ballData,
  matchData,
  feedData,
}) {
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

    await tx.$queryRaw`
      SELECT "id"
      FROM "cricket_match"
      WHERE "id" = ${matchId}::uuid
      FOR UPDATE
    `;
    if (ballData) {
      await tx.ball.update({ where: { id: ballId }, data: ballData });
    }
    if (matchData) {
      await tx.cricketMatch.update({ where: { id: matchId }, data: matchData });
    }
    if (feedData) {
      await tx.demoFeedState.update({
        where: { id: DEMO_FEED_ID },
        data: feedData,
      });
    }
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

  const liveMatches = await prisma.cricketMatch.findMany({
    where: { demoFeedId: DEMO_FEED_ID, status: "live" },
    select: { id: true },
  });
  if (originalCurrentMatchId !== null || liveMatches.length > 0) {
    throw new Error(
      "Demo recovery tests require an empty current demo feed; no existing match was changed.",
    );
  }

  setupComplete = true;
});

afterAll(async () => {
  try {
    if (setupComplete) {
      const matchIds = [...createdMatchIds];
      const inningsIds = [...createdInningsIds];

      const feedState = await prisma.demoFeedState.findUnique({
        where: { id: DEMO_FEED_ID },
        select: { currentMatchId: true },
      });
      if (createdMatchIds.has(feedState?.currentMatchId)) {
        await lockAndUpdateFeed({
          currentMatchId: originalCurrentMatchId ?? null,
        });
      }

      if (matchIds.length > 0) {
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

      await lockAndUpdateFeed({
        lastSeq: originalLastSeq,
        lastCommentarySeq: originalLastCommentarySeq,
      });
    }
  } finally {
    await prisma.$disconnect();
  }
});

describe("recoverDemoMatch integration", () => {
  it("creates the initial match when the feed has no current match", async () => {
    await assertCurrentFeedIsOwnedOrEmpty();
    const recovery = await recoverDemoMatch();
    trackMatch(recovery.match);

    expect(recovery).toMatchObject({
      state: "active",
      match: {
        sideAName: "India",
        sideBName: "Australia",
        demoFeedId: DEMO_FEED_ID,
        status: "live",
      },
    });
    expect(recovery.innings).toHaveLength(2);
    expect(recovery.currentInnings.inningsNo).toBe(1);
    expect(recovery.inningsScores).toEqual([
      { inningsNo: 1, runs: 0, wickets: 0, legalBalls: 0 },
      { inningsNo: 2, runs: 0, wickets: 0, legalBalls: 0 },
    ]);

    const feedState = await prisma.demoFeedState.findUnique({
      where: { id: DEMO_FEED_ID },
      select: { currentMatchId: true },
    });
    expect(feedState.currentMatchId).toBe(recovery.match.id);
  });

  it("recovers persisted scores and the distinct demo-feed sequence scopes", async () => {
    const match = await ensureAndTrackMatch();
    await createPersistedBallFixture(match.id);
    const recovery = await recoverDemoMatch();
    const feedState = await prisma.demoFeedState.findUnique({
      where: { id: DEMO_FEED_ID },
    });

    expect(recovery.match.id).toBe(match.id);
    expect(recovery.state).toBe("active");
    expect(recovery.innings).toHaveLength(2);
    expect(recovery.inningsScores).toEqual([
      { inningsNo: 1, runs: 4, wickets: 1, legalBalls: 2 },
      { inningsNo: 2, runs: 0, wickets: 0, legalBalls: 0 },
    ]);
    expect(recovery.sequenceCounters).toEqual({
      match: {
        lastBallSeq: match.lastBallSeq + 3n,
        lastCommentarySeq: match.lastCommentarySeq,
      },
      demoFeed: {
        lastSeq: feedState.lastSeq,
        lastCommentarySeq: feedState.lastCommentarySeq,
      },
    });
    expect(recovery.sequenceCounters.match.lastCommentarySeq).toBe(0n);
    expect(recovery.sequenceCounters.demoFeed.lastCommentarySeq).toBeGreaterThan(
      0n,
    );
  });

  it("resumes the second innings when only the first is completed", async () => {
    const match = await ensureAndTrackMatch();
    await setInningsStatus(match.id, 1, "completed");

    try {
      const recovery = await recoverDemoMatch();
      expect(recovery.state).toBe("active");
      expect(recovery.currentInnings.inningsNo).toBe(2);
      expect(recovery.innings[0].status).toBe("completed");
      expect(recovery.innings[1].status).toBe("in_progress");
    } finally {
      await setInningsStatus(match.id, 1, "in_progress");
    }
  });

  it("identifies a match with both innings completed without transitioning it", async () => {
    const match = await ensureAndTrackMatch();
    await setInningsStatus(match.id, 1, "completed");
    await setInningsStatus(match.id, 2, "completed");

    try {
      const recovery = await recoverDemoMatch();
      expect(recovery.state).toBe("completed");
      expect(recovery.currentInnings).toBeNull();
      expect(recovery.match.status).toBe("live");
      expect(recovery.innings.every(({ status }) => status === "completed"))
        .toBe(true);
    } finally {
      await setInningsStatus(match.id, 1, "in_progress");
      await setInningsStatus(match.id, 2, "in_progress");
    }
  });

  it("rejects a score projection that differs from persisted balls", async () => {
    const match = await ensureAndTrackMatch();
    const innings = await prisma.innings.findUnique({
      where: { matchId_inningsNo: { matchId: match.id, inningsNo: 1 } },
    });
    await prisma.innings.update({
      where: { matchId_inningsNo: { matchId: match.id, inningsNo: 1 } },
      data: { runs: innings.runs + 1 },
    });

    try {
      await expect(recoverDemoMatch()).rejects.toMatchObject({
        statusCode: 409,
      });
    } finally {
      await prisma.innings.update({
        where: { matchId_inningsNo: { matchId: match.id, inningsNo: 1 } },
        data: { runs: innings.runs },
      });
    }
  });

  it("rejects a match-local sequence counter that differs from persisted balls", async () => {
    const match = await ensureAndTrackMatch();
    const lastBallSeq = match.lastBallSeq;
    await prisma.cricketMatch.update({
      where: { id: match.id },
      data: { lastBallSeq: lastBallSeq + 1n },
    });

    try {
      await expect(recoverDemoMatch()).rejects.toMatchObject({
        statusCode: 409,
      });
    } finally {
      await prisma.cricketMatch.update({
        where: { id: match.id },
        data: { lastBallSeq },
      });
    }
  });

  it("rejects a demo-feed sequence counter that differs from persisted balls", async () => {
    await ensureAndTrackMatch();
    const before = await prisma.demoFeedState.findUnique({
      where: { id: DEMO_FEED_ID },
      select: { lastSeq: true },
    });
    await lockAndUpdateFeed({ lastSeq: before.lastSeq + 1n });

    try {
      await expect(recoverDemoMatch()).rejects.toMatchObject({
        statusCode: 409,
      });
    } finally {
      await lockAndUpdateFeed({ lastSeq: before.lastSeq });
    }
  });

  it("rejects a gap in match-local ball sequences", async () => {
    const match = await ensureAndTrackMatch();
    await createPersistedBallFixture(match.id);
    const matchState = await prisma.cricketMatch.findUnique({
      where: { id: match.id },
      select: { lastBallSeq: true },
    });
    const lastBall = await prisma.ball.findFirst({
      where: { matchId: match.id },
      orderBy: { matchSeq: "desc" },
      select: { id: true, matchSeq: true },
    });
    const gapSequence = matchState.lastBallSeq + 1n;
    await lockAndUpdateSequences({
      matchId: match.id,
      ballId: lastBall.id,
      ballData: { matchSeq: gapSequence },
      matchData: { lastBallSeq: gapSequence },
    });

    try {
      await expect(recoverDemoMatch()).rejects.toMatchObject({
        statusCode: 409,
      });
    } finally {
      await lockAndUpdateSequences({
        matchId: match.id,
        ballId: lastBall.id,
        ballData: { matchSeq: lastBall.matchSeq },
        matchData: { lastBallSeq: matchState.lastBallSeq },
      });
    }
  });

  it("rejects a gap in demo-feed ball sequences", async () => {
    const match = await ensureAndTrackMatch();
    await createPersistedBallFixture(match.id);
    const feedState = await prisma.demoFeedState.findUnique({
      where: { id: DEMO_FEED_ID },
      select: { lastSeq: true },
    });
    const lastBall = await prisma.ball.findFirst({
      where: { matchId: match.id },
      orderBy: { demoFeedSeq: "desc" },
      select: { id: true },
    });
    const gapSequence = feedState.lastSeq + 1n;
    await lockAndUpdateSequences({
      matchId: match.id,
      ballId: lastBall.id,
      ballData: { demoFeedSeq: gapSequence },
      feedData: { lastSeq: gapSequence },
    });

    try {
      await expect(recoverDemoMatch()).rejects.toMatchObject({
        statusCode: 409,
      });
    } finally {
      await lockAndUpdateSequences({
        matchId: match.id,
        ballId: lastBall.id,
        ballData: { demoFeedSeq: feedState.lastSeq },
        feedData: { lastSeq: feedState.lastSeq },
      });
    }
  });

  it("rejects a gap in demo-feed commentary sequences", async () => {
    const match = await ensureAndTrackMatch();
    await createPersistedBallFixture(match.id);
    const feedState = await prisma.demoFeedState.findUnique({
      where: { id: DEMO_FEED_ID },
      select: { lastCommentarySeq: true },
    });
    const lastCommentaryBall = await prisma.ball.findFirst({
      where: { matchId: match.id, commentarySeq: { not: null } },
      orderBy: { commentarySeq: "desc" },
      select: { id: true, commentarySeq: true },
    });
    const gapSequence = feedState.lastCommentarySeq + 1n;
    await lockAndUpdateSequences({
      matchId: match.id,
      ballId: lastCommentaryBall.id,
      ballData: { commentarySeq: gapSequence },
      feedData: { lastCommentarySeq: gapSequence },
    });

    try {
      await expect(recoverDemoMatch()).rejects.toMatchObject({
        statusCode: 409,
      });
    } finally {
      await lockAndUpdateSequences({
        matchId: match.id,
        ballId: lastCommentaryBall.id,
        ballData: { commentarySeq: lastCommentaryBall.commentarySeq },
        feedData: { lastCommentarySeq: feedState.lastCommentarySeq },
      });
    }
  });

  it("rejects a pointer to a completed match without replacing it", async () => {
    const activeMatch = await ensureAndTrackMatch();
    const invalidMatch = await prisma.cricketMatch.create({
      data: {
        sideAName: `Invalid recovery pointer ${randomUUID()}`,
        sideBName: "Australia",
        demoFeedId: DEMO_FEED_ID,
        status: "completed",
        completedAt: new Date(),
      },
      select: { id: true },
    });
    createdMatchIds.add(invalidMatch.id);
    await lockAndUpdateFeed({ currentMatchId: invalidMatch.id });

    try {
      await expect(recoverDemoMatch()).rejects.toMatchObject({
        statusCode: 409,
      });
      const feedState = await prisma.demoFeedState.findUnique({
        where: { id: DEMO_FEED_ID },
        select: { currentMatchId: true },
      });
      expect(feedState.currentMatchId).toBe(invalidMatch.id);
    } finally {
      await lockAndUpdateFeed({ currentMatchId: activeMatch.id });
    }
  });

  it("does not compare a demo match commentary counter with feed commentary", async () => {
    const match = await ensureAndTrackMatch();
    const storedCounter = match.lastCommentarySeq;
    await prisma.cricketMatch.update({
      where: { id: match.id },
      data: { lastCommentarySeq: storedCounter + 1n },
    });

    try {
      const recovery = await recoverDemoMatch();
      expect(recovery.sequenceCounters.match.lastCommentarySeq).toBe(
        storedCounter + 1n,
      );
    } finally {
      await prisma.cricketMatch.update({
        where: { id: match.id },
        data: { lastCommentarySeq: storedCounter },
      });
    }
  });

  it("validates demo commentary with the feed-wide commentary counter", async () => {
    await ensureAndTrackMatch();
    const before = await prisma.demoFeedState.findUnique({
      where: { id: DEMO_FEED_ID },
      select: { lastCommentarySeq: true },
    });
    await lockAndUpdateFeed({
      lastCommentarySeq: before.lastCommentarySeq + 1n,
    });

    try {
      await expect(recoverDemoMatch()).rejects.toMatchObject({
        statusCode: 409,
      });
    } finally {
      await lockAndUpdateFeed({
        lastCommentarySeq: before.lastCommentarySeq,
      });
    }
  });

  it("rejects an unsupported innings status", async () => {
    const match = await ensureAndTrackMatch();
    const originalTransaction = prisma.$transaction.bind(prisma);
    const transactionSpy = jest
      .spyOn(prisma, "$transaction")
      .mockImplementation((callback, ...options) =>
        originalTransaction(
          async (tx) => {
            const cricketMatchModel = tx.cricketMatch;
            const interceptedCricketMatch = new Proxy(cricketMatchModel, {
              get(target, property) {
                if (property === "findUnique") {
                  return async (...args) => {
                    const currentMatch =
                      await target.findUnique.bind(target)(...args);
                    if (currentMatch?.id !== match.id) {
                      return currentMatch;
                    }
                    return {
                      ...currentMatch,
                      innings: currentMatch.innings.map((inning, index) =>
                        index === 0
                          ? { ...inning, status: "unsupported" }
                          : inning,
                      ),
                    };
                  };
                }
                const value = Reflect.get(target, property, target);
                return typeof value === "function"
                  ? value.bind(target)
                  : value;
              },
            });
            const interceptedTransaction = new Proxy(tx, {
              get(target, property) {
                if (property === "cricketMatch") {
                  return interceptedCricketMatch;
                }
                const value = Reflect.get(target, property, target);
                return typeof value === "function"
                  ? value.bind(target)
                  : value;
              },
            });
            return callback(interceptedTransaction);
          },
          ...options,
        ),
      );

    try {
      await expect(recoverDemoMatch()).rejects.toMatchObject({
        statusCode: 409,
        message: expect.stringContaining("Unsupported innings status"),
      });
    } finally {
      transactionSpy.mockRestore();
    }
  });
});
