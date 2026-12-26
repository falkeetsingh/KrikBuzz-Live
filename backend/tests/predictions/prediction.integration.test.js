import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import request from "supertest";
import prisma from "../../src/config/database.js";
import app from "../../src/app.js";
import { recordDelivery } from "../../src/modules/matches/delivery.service.js";
import { scoreCompletedOver } from "../../src/modules/predictions/prediction.service.js";
import {
  assertLocalTestDatabase,
  restoreEnvironmentVariable,
  uniqueTestEmail,
} from "../auth/test-support.js";

const createdUserIds = new Set();
const createdMatchIds = new Set();
const createdInningsIds = new Set();
const DEMO_FEED_ID = "demo";
const JWT_SECRET = `prediction-integration-${randomUUID()}`;
let oldJwtSecret;
let fan;
let admin;

async function createUser(name, role = "fan") {
  const user = await prisma.appUser.create({
    data: {
      email: uniqueTestEmail(`prediction-${name}`),
      passwordHash: "not-a-real-password-hash",
      name,
      role,
    },
    select: { id: true, name: true, role: true },
  });
  createdUserIds.add(user.id);
  return user;
}

function tokenFor(user) {
  return jwt.sign({}, JWT_SECRET, {
    subject: user.id,
    expiresIn: "1h",
  });
}

async function createFixture({
  firstInningsStatus = "in_progress",
  firstInningsRuns = 0,
  firstInningsWickets = 0,
  secondInnings = true,
  matchStatus = "live",
  demoFeedId = null,
} = {}) {
  const match = await prisma.cricketMatch.create({
    data: {
      sideAName: `Prediction A ${randomUUID()}`,
      sideBName: "Prediction B",
      demoFeedId,
      status: matchStatus,
      ...(matchStatus === "completed" ? { completedAt: new Date() } : {}),
    },
    select: { id: true },
  });
  createdMatchIds.add(match.id);

  const first = await prisma.innings.create({
    data: {
      matchId: match.id,
      inningsNo: 1,
      battingSide: "side_a",
      status: firstInningsStatus,
      runs: firstInningsRuns,
      wickets: firstInningsWickets,
      ...(firstInningsStatus === "completed"
        ? { completedAt: new Date() }
        : {}),
    },
    select: { id: true },
  });
  createdInningsIds.add(first.id);

  let second = null;
  if (secondInnings) {
    second = await prisma.innings.create({
      data: {
        matchId: match.id,
        inningsNo: 2,
        battingSide: "side_b",
      },
      select: { id: true },
    });
    createdInningsIds.add(second.id);
  }

  return { matchId: match.id, firstInningsId: first.id, secondInningsId: second?.id };
}

async function createDemoFixture() {
  const originalFeed = await prisma.demoFeedState.findUnique({
    where: { id: DEMO_FEED_ID },
  });
  if (!originalFeed) {
    throw new Error("Expected the seeded demo feed state to exist");
  }

  const liveMatches = await prisma.cricketMatch.findMany({
    where: { demoFeedId: DEMO_FEED_ID, status: "live" },
    select: { id: true },
  });
  if (originalFeed.currentMatchId !== null || liveMatches.length > 0) {
    throw new Error(
      "Prediction rollback test requires an empty demo feed; no existing match was changed.",
    );
  }

  const fixture = await createFixture({ demoFeedId: DEMO_FEED_ID });
  await prisma.$transaction(async (tx) => {
    const feedLocks = await tx.$queryRaw`
      SELECT "id"
      FROM "demo_feed_state"
      WHERE "id" = ${DEMO_FEED_ID}
      FOR UPDATE
    `;
    if (feedLocks.length === 0) {
      throw new Error("Demo feed state is unavailable");
    }

    const feed = await tx.demoFeedState.findUnique({
      where: { id: DEMO_FEED_ID },
      select: { currentMatchId: true },
    });
    if (feed?.currentMatchId !== null) {
      throw new Error("Demo feed became owned during rollback test setup");
    }

    await tx.demoFeedState.update({
      where: { id: DEMO_FEED_ID },
      data: { currentMatchId: fixture.matchId },
    });
  });

  return { fixture, originalFeed };
}

async function cleanupDemoFixture(fixture, originalFeed) {
  const inningsIds = [fixture.firstInningsId, fixture.secondInningsId].filter(
    Boolean,
  );

  await prisma.$transaction(async (tx) => {
    const feedLocks = await tx.$queryRaw`
      SELECT "id"
      FROM "demo_feed_state"
      WHERE "id" = ${DEMO_FEED_ID}
      FOR UPDATE
    `;
    if (feedLocks.length === 0) {
      throw new Error("Demo feed state is unavailable during test cleanup");
    }

    const feed = await tx.demoFeedState.findUnique({
      where: { id: DEMO_FEED_ID },
    });
    if (feed?.currentMatchId === fixture.matchId) {
      const expectedLastSeq = originalFeed.lastSeq + 5n;
      await tx.demoFeedState.update({
        where: { id: DEMO_FEED_ID },
        data: {
          currentMatchId: originalFeed.currentMatchId,
          ...(feed.lastSeq === expectedLastSeq
            ? {
                lastSeq: originalFeed.lastSeq,
                lastCommentarySeq: originalFeed.lastCommentarySeq,
                updatedAt: originalFeed.updatedAt,
              }
            : {}),
        },
      });
    }

    await tx.prediction.deleteMany({
      where: { inningsId: { in: inningsIds } },
    });
    await tx.ball.deleteMany({ where: { matchId: fixture.matchId } });
    await tx.innings.deleteMany({
      where: { id: { in: inningsIds }, matchId: fixture.matchId },
    });
    await tx.cricketMatch.deleteMany({
      where: { id: fixture.matchId, demoFeedId: DEMO_FEED_ID },
    });
  });
}

async function submitPrediction(fixture, user, body, matchId = fixture.matchId) {
  return request(app)
    .post(`/api/matches/${matchId}/predictions`)
    .set("Authorization", `Bearer ${tokenFor(user)}`)
    .send(body);
}

async function deliver(fixture, inningsId, overrides = {}) {
  return recordDelivery({
    matchId: fixture.matchId,
    inningsId,
    delivery: {
      deliveryKind: "legal",
      batterRuns: 0,
      extraRuns: 0,
      wickets: 0,
      ...overrides,
    },
  });
}

async function deliverLegalBalls(fixture, inningsId, count, overrides = {}) {
  for (let index = 0; index < count; index += 1) {
    await deliver(fixture, inningsId, overrides);
  }
}

async function createPersistedLegalHistory(fixture, inningsId, count) {
  await prisma.$transaction(async (tx) => {
    await tx.ball.createMany({
      data: Array.from({ length: count }, (_, index) => ({
        matchId: fixture.matchId,
        inningsId,
        matchSeq: BigInt(index + 1),
        deliveryKind: "legal",
        batterRuns: 0,
        extraRuns: 0,
        wickets: 0,
      })),
    });
    await tx.cricketMatch.update({
      where: { id: fixture.matchId },
      data: { lastBallSeq: BigInt(count) },
    });
    await tx.innings.update({
      where: { id: inningsId },
      data: { legalBalls: count },
    });
  });
}

beforeAll(async () => {
  assertLocalTestDatabase();
  oldJwtSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = JWT_SECRET;
  fan = await createUser("Prediction Fan");
  admin = await createUser("Prediction Admin", "admin");
});

afterAll(async () => {
  try {
    const inningsIds = [...createdInningsIds];
    const matchIds = [...createdMatchIds];

    if (inningsIds.length > 0) {
      await prisma.prediction.deleteMany({
        where: { inningsId: { in: inningsIds } },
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
    if (createdUserIds.size > 0) {
      await prisma.appUser.deleteMany({
        where: { id: { in: [...createdUserIds] } },
      });
    }
  } finally {
    restoreEnvironmentVariable("JWT_SECRET", oldJwtSecret);
    await prisma.$disconnect();
  }
});

describe("prediction API", () => {
  it("creates a prediction and derives its user from the authenticated request", async () => {
    const fixture = await createFixture();
    const response = await submitPrediction(fixture, fan, {
      innings: 1,
      over: 1,
      bucket: "6-10",
      userId: admin.id,
    });

    expect(response.status).toBe(201);
    expect(response.body.prediction).toMatchObject({
      innings: 1,
      over: 1,
      bucket: "6-10",
      points: null,
      status: "pending",
    });
    const stored = await prisma.prediction.findUnique({
      where: { id: response.body.prediction.id },
      select: { userId: true, inningsId: true },
    });
    expect(stored).toEqual({
      userId: fan.id,
      inningsId: fixture.firstInningsId,
    });
  });

  it.each([
    [{ innings: 0, over: 1, bucket: "0-5" }],
    [{ innings: 3, over: 1, bucket: "0-5" }],
    [{ innings: 1, over: 0, bucket: "0-5" }],
    [{ innings: 1, over: 21, bucket: "0-5" }],
    [{ innings: 1, over: 1.5, bucket: "0-5" }],
    [{ innings: 1, over: 1, bucket: "0-6" }],
  ])("rejects invalid prediction input %#", async (body) => {
    const fixture = await createFixture();
    const response = await submitPrediction(fixture, fan, body);
    expect(response.status).toBe(400);
  });

  it("rejects malformed match IDs and invalid or missing authentication", async () => {
    const fixture = await createFixture();
    const payload = { innings: 1, over: 1, bucket: "0-5" };

    const malformed = await submitPrediction(
      fixture,
      fan,
      payload,
      "not-a-uuid",
    );
    expect(malformed.status).toBe(400);

    const missing = await request(app)
      .post(`/api/matches/${fixture.matchId}/predictions`)
      .send(payload);
    expect(missing.status).toBe(401);

    const invalid = await request(app)
      .post(`/api/matches/${fixture.matchId}/predictions`)
      .set("Authorization", "Bearer invalid-token")
      .send(payload);
    expect(invalid.status).toBe(401);
  });

  it("rejects admin prediction submissions", async () => {
    const fixture = await createFixture();
    const response = await submitPrediction(fixture, admin, {
      innings: 1,
      over: 1,
      bucket: "0-5",
    });
    expect(response.status).toBe(403);
  });

  it("updates the unique prediction while the target over is still unstarted", async () => {
    const fixture = await createFixture();
    const initial = await submitPrediction(fixture, fan, {
      innings: 1,
      over: 1,
      bucket: "0-5",
    });
    const updated = await submitPrediction(fixture, fan, {
      innings: 1,
      over: 1,
      bucket: "11+",
    });

    expect(initial.status).toBe(201);
    expect(updated.status).toBe(200);
    expect(updated.body.prediction).toMatchObject({
      id: initial.body.prediction.id,
      bucket: "11+",
      points: null,
      status: "pending",
    });
    expect(
      await prisma.prediction.count({
        where: { inningsId: fixture.firstInningsId, userId: fan.id, overNo: 1 },
      }),
    ).toBe(1);
  });

  it("resolves innings from the match and ignores caller-supplied user or innings IDs", async () => {
    const firstFixture = await createFixture();
    const otherFixture = await createFixture();
    const response = await submitPrediction(firstFixture, fan, {
      innings: 1,
      over: 1,
      bucket: "0-5",
      inningsId: otherFixture.firstInningsId,
      userId: admin.id,
    });

    expect(response.status).toBe(201);
    const stored = await prisma.prediction.findUnique({
      where: { id: response.body.prediction.id },
      select: { userId: true, inningsId: true },
    });
    expect(stored).toEqual({
      userId: fan.id,
      inningsId: firstFixture.firstInningsId,
    });
  });

  it("rejects missing innings and predictions for an inactive future innings", async () => {
    const noSecondInnings = await createFixture({ secondInnings: false });
    const missing = await submitPrediction(noSecondInnings, fan, {
      innings: 2,
      over: 1,
      bucket: "0-5",
    });
    expect(missing.status).toBe(404);

    const fixture = await createFixture();
    const future = await submitPrediction(fixture, fan, {
      innings: 2,
      over: 1,
      bucket: "0-5",
    });
    expect(future.status).toBe(409);
  });

  it("rejects predictions for completed matches or innings", async () => {
    const completedMatch = await createFixture({
      matchStatus: "completed",
    });
    const endedMatch = await submitPrediction(completedMatch, fan, {
      innings: 1,
      over: 1,
      bucket: "0-5",
    });
    expect(endedMatch.status).toBe(409);

    const completedInnings = await createFixture({
      firstInningsStatus: "completed",
    });
    const endedInnings = await submitPrediction(completedInnings, fan, {
      innings: 1,
      over: 1,
      bucket: "0-5",
    });
    expect(endedInnings.status).toBe(409);
  });

  it("serializes concurrent submissions into one updateable prediction", async () => {
    const fixture = await createFixture();
    const responses = await Promise.all([
      submitPrediction(fixture, fan, {
        innings: 1,
        over: 1,
        bucket: "0-5",
      }),
      submitPrediction(fixture, fan, {
        innings: 1,
        over: 1,
        bucket: "11+",
      }),
    ]);

    expect(responses.map(({ status }) => status).sort()).toEqual([200, 201]);
    expect(
      await prisma.prediction.count({
        where: { inningsId: fixture.firstInningsId, userId: fan.id, overNo: 1 },
      }),
    ).toBe(1);
  });
});

describe("prediction over locking and scoring", () => {
  it.each([
    ["legal", { deliveryKind: "legal" }],
    ["wide", { deliveryKind: "wide", extraRuns: 1 }],
    ["no-ball", { deliveryKind: "no_ball", extraRuns: 1 }],
  ])("locks an over on its first %s delivery", async (_name, delivery) => {
    const fixture = await createFixture();
    const initial = await submitPrediction(fixture, fan, {
      innings: 1,
      over: 1,
      bucket: "0-5",
    });
    expect(initial.status).toBe(201);

    await deliver(fixture, fixture.firstInningsId, delivery);
    const update = await submitPrediction(fixture, fan, {
      innings: 1,
      over: 1,
      bucket: "6-10",
    });
    expect(update.status).toBe(409);
  });

  it("accepts only the next unstarted over after six legal deliveries", async () => {
    const fixture = await createFixture();
    await deliverLegalBalls(fixture, fixture.firstInningsId, 6);

    const next = await submitPrediction(fixture, fan, {
      innings: 1,
      over: 2,
      bucket: "0-5",
    });
    const old = await submitPrediction(fixture, fan, {
      innings: 1,
      over: 1,
      bucket: "0-5",
    });
    const tooFarAhead = await submitPrediction(fixture, admin, {
      innings: 1,
      over: 3,
      bucket: "0-5",
    });

    expect(next.status).toBe(201);
    expect(old.status).toBe(409);
    expect(tooFarAhead.status).toBe(403);
  });

  it("allows over two after an illegal first delivery starts over one", async () => {
    const fixture = await createFixture();
    await deliver(fixture, fixture.firstInningsId, {
      deliveryKind: "wide",
      extraRuns: 1,
    });

    const next = await submitPrediction(fixture, fan, {
      innings: 1,
      over: 2,
      bucket: "0-5",
    });
    expect(next.status).toBe(201);
  });

  it("serializes prediction submission against the first delivery of its over", async () => {
    const fixture = await createFixture();
    await deliverLegalBalls(fixture, fixture.firstInningsId, 6);

    const [response] = await Promise.all([
      submitPrediction(fixture, fan, {
        innings: 1,
        over: 2,
        bucket: "0-5",
      }),
      deliver(fixture, fixture.firstInningsId, {
        deliveryKind: "wide",
        extraRuns: 1,
      }),
    ]);

    expect([201, 409]).toContain(response.status);
    const stored = await prisma.prediction.findUnique({
      where: {
        userId_inningsId_overNo: {
          userId: fan.id,
          inningsId: fixture.firstInningsId,
          overNo: 2,
        },
      },
    });
    expect(response.status === 201).toBe(stored !== null);
  });

  it("scores only after six legal deliveries and includes wide and no-ball runs", async () => {
    const fixture = await createFixture();
    const response = await submitPrediction(fixture, fan, {
      innings: 1,
      over: 1,
      bucket: "11+",
    });
    for (let index = 0; index < 5; index += 1) {
      await deliver(fixture, fixture.firstInningsId, { batterRuns: 2 });
    }
    await deliver(fixture, fixture.firstInningsId, {
      deliveryKind: "wide",
      extraRuns: 1,
    });
    await deliver(fixture, fixture.firstInningsId, {
      deliveryKind: "no_ball",
      extraRuns: 1,
    });
    expect(
      (await prisma.prediction.findUnique({
        where: { id: response.body.prediction.id },
        select: { points: true },
      })).points,
    ).toBeNull();

    await deliver(fixture, fixture.firstInningsId);
    const scored = await prisma.prediction.findUnique({
      where: { id: response.body.prediction.id },
      select: { points: true, scoredAt: true },
    });
    expect(scored).toMatchObject({ points: 10 });
    expect(scored.scoredAt).toBeInstanceOf(Date);
    const innings = await prisma.innings.findUnique({
      where: { id: fixture.firstInningsId },
      select: { legalBalls: true, runs: true },
    });
    expect(innings).toEqual({ legalBalls: 6, runs: 12 });
  });

  it("rolls back delivery and scoring writes when prediction scoring fails", async () => {
    let fixture;
    let originalFeed;
    let transactionSpy;
    let scoringUpdateCount = 0;

    try {
      ({ fixture, originalFeed } = await createDemoFixture());
      const prediction = await submitPrediction(fixture, fan, {
        innings: 1,
        over: 1,
        bucket: "0-5",
      });
      expect(prediction.status).toBe(201);

      await deliverLegalBalls(fixture, fixture.firstInningsId, 5);
      const [inningsBefore, matchBefore, feedBefore, ballCountBefore] =
        await Promise.all([
          prisma.innings.findUnique({
            where: { id: fixture.firstInningsId },
            select: { runs: true, wickets: true, legalBalls: true },
          }),
          prisma.cricketMatch.findUnique({
            where: { id: fixture.matchId },
            select: { lastBallSeq: true },
          }),
          prisma.demoFeedState.findUnique({
            where: { id: DEMO_FEED_ID },
            select: { lastSeq: true },
          }),
          prisma.ball.count({ where: { matchId: fixture.matchId } }),
        ]);

      const originalTransaction = prisma.$transaction.bind(prisma);
      transactionSpy = jest
        .spyOn(prisma, "$transaction")
        .mockImplementation((callback, ...options) =>
          originalTransaction(
            async (tx) => {
              const predictionModel = tx.prediction;
              const txWithFailingScoring = new Proxy(tx, {
                get(target, property) {
                  if (property === "prediction") {
                    return new Proxy(predictionModel, {
                      get(modelTarget, method) {
                        if (method === "updateMany") {
                          return async (...args) => {
                            const result =
                              await modelTarget.updateMany.bind(modelTarget)(
                                ...args,
                              );
                            scoringUpdateCount = result.count;
                            throw new Error("Injected prediction scoring failure");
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
                  return typeof value === "function"
                    ? value.bind(target)
                    : value;
                },
              });
              return callback(txWithFailingScoring);
            },
            ...options,
          ),
        );

      try {
        await expect(
          deliver(fixture, fixture.firstInningsId),
        ).rejects.toThrow("Injected prediction scoring failure");
      } finally {
        transactionSpy.mockRestore();
      }

      expect(scoringUpdateCount).toBe(1);

      const [inningsAfter, matchAfter, feedAfter, ballCountAfter, scored] =
        await Promise.all([
          prisma.innings.findUnique({
            where: { id: fixture.firstInningsId },
            select: { runs: true, wickets: true, legalBalls: true },
          }),
          prisma.cricketMatch.findUnique({
            where: { id: fixture.matchId },
            select: { lastBallSeq: true },
          }),
          prisma.demoFeedState.findUnique({
            where: { id: DEMO_FEED_ID },
            select: { lastSeq: true },
          }),
          prisma.ball.count({ where: { matchId: fixture.matchId } }),
          prisma.prediction.findUnique({
            where: { id: prediction.body.prediction.id },
            select: { points: true, scoredAt: true },
          }),
        ]);

      expect(inningsAfter).toEqual(inningsBefore);
      expect(matchAfter.lastBallSeq).toBe(matchBefore.lastBallSeq);
      expect(feedAfter.lastSeq).toBe(feedBefore.lastSeq);
      expect(ballCountAfter).toBe(ballCountBefore);
      expect(scored).toEqual({ points: null, scoredAt: null });
    } finally {
      transactionSpy?.mockRestore();
      if (fixture && originalFeed) {
        await cleanupDemoFixture(fixture, originalFeed);
      }
    }
  });

  it("scores an innings-ending partial over and leaves never-started predictions pending", async () => {
    const fixture = await createFixture();
    const firstOverPrediction = await submitPrediction(fixture, fan, {
      innings: 1,
      over: 1,
      bucket: "0-5",
    });
    await deliverLegalBalls(fixture, fixture.firstInningsId, 6, { wickets: 1 });
    const firstOver = await prisma.prediction.findUnique({
      where: { id: firstOverPrediction.body.prediction.id },
      select: { points: true },
    });
    expect(firstOver.points).toBe(10);

    await deliver(fixture, fixture.firstInningsId, { wickets: 1 });
    const pendingFan = await createUser("Pending Over Fan");
    const pendingPrediction = await submitPrediction(fixture, pendingFan, {
      innings: 1,
      over: 3,
      bucket: "0-5",
    });
    expect(pendingPrediction.status).toBe(201);

    await deliverLegalBalls(fixture, fixture.firstInningsId, 3, { wickets: 1 });
    const finalInnings = await prisma.innings.findUnique({
      where: { id: fixture.firstInningsId },
      select: { status: true, wickets: true, legalBalls: true },
    });
    expect(finalInnings).toMatchObject({
      status: "completed",
      wickets: 10,
      legalBalls: 10,
    });
    const stillPending = await prisma.prediction.findUnique({
      where: { id: pendingPrediction.body.prediction.id },
      select: { points: true, scoredAt: true },
    });
    expect(stillPending).toEqual({ points: null, scoredAt: null });
  });

  it("scores a second-innings target-reaching partial over", async () => {
    const fixture = await createFixture({
      firstInningsStatus: "completed",
      firstInningsRuns: 5,
    });
    await createPersistedLegalHistory(fixture, fixture.firstInningsId, 1);
    await prisma.ball.updateMany({
      where: { inningsId: fixture.firstInningsId },
      data: { batterRuns: 5 },
    });
    await prisma.innings.update({
      where: { id: fixture.firstInningsId },
      data: { runs: 5 },
    });
    const prediction = await submitPrediction(fixture, fan, {
      innings: 2,
      over: 1,
      bucket: "6-10",
    });
    expect(prediction.status).toBe(201);

    const result = await deliver(fixture, fixture.secondInningsId, {
      batterRuns: 6,
    });
    expect(result.innings.status).toBe("completed");
    const scored = await prisma.prediction.findUnique({
      where: { id: prediction.body.prediction.id },
      select: { points: true, scoredAt: true },
    });
    expect(scored.points).toBe(10);
    expect(scored.scoredAt).toBeInstanceOf(Date);
  });

  it("scores over twenty at the legal-ball limit", async () => {
    const fixture = await createFixture();
    await createPersistedLegalHistory(fixture, fixture.firstInningsId, 114);
    const prediction = await submitPrediction(fixture, fan, {
      innings: 1,
      over: 20,
      bucket: "0-5",
    });
    expect(prediction.status).toBe(201);

    await deliverLegalBalls(fixture, fixture.firstInningsId, 6);
    const innings = await prisma.innings.findUnique({
      where: { id: fixture.firstInningsId },
      select: { status: true, legalBalls: true },
    });
    const scored = await prisma.prediction.findUnique({
      where: { id: prediction.body.prediction.id },
      select: { points: true, scoredAt: true },
    });
    expect(innings).toEqual({ status: "completed", legalBalls: 120 });
    expect(scored.points).toBe(10);
    expect(scored.scoredAt).toBeInstanceOf(Date);
  });

  it("does not score a completed prediction a second time", async () => {
    const fixture = await createFixture();
    const prediction = await submitPrediction(fixture, fan, {
      innings: 1,
      over: 1,
      bucket: "0-5",
    });
    await deliverLegalBalls(fixture, fixture.firstInningsId, 6);
    const before = await prisma.prediction.findUnique({
      where: { id: prediction.body.prediction.id },
      select: { points: true, scoredAt: true },
    });

    await prisma.$transaction((tx) =>
      scoreCompletedOver(tx, fixture.firstInningsId, 1),
    );
    const after = await prisma.prediction.findUnique({
      where: { id: prediction.body.prediction.id },
      select: { points: true, scoredAt: true },
    });
    expect(after).toEqual(before);
  });

  it("scores concurrent deliveries at an over boundary from committed ordered history", async () => {
    const fixture = await createFixture();
    const prediction = await submitPrediction(fixture, fan, {
      innings: 1,
      over: 1,
      bucket: "6-10",
    });
    await deliverLegalBalls(fixture, fixture.firstInningsId, 5, { batterRuns: 1 });
    await Promise.all([
      deliver(fixture, fixture.firstInningsId, { batterRuns: 1 }),
      deliver(fixture, fixture.firstInningsId, { batterRuns: 1 }),
    ]);

    const scored = await prisma.prediction.findUnique({
      where: { id: prediction.body.prediction.id },
      select: { points: true },
    });
    const innings = await prisma.innings.findUnique({
      where: { id: fixture.firstInningsId },
      select: { legalBalls: true },
    });
    expect(scored.points).toBe(10);
    expect(innings.legalBalls).toBe(7);
  });
});

describe("match leaderboard", () => {
  it("aggregates both innings, includes zero points, excludes pending, and scopes by match", async () => {
    const fixture = await createFixture();
    const top = await createUser("Prediction Top");
    const zeroB = await createUser("Prediction Zero B");
    const zeroA = await createUser("Prediction Zero A");
    const pending = await createUser("Prediction Pending");

    const topFirst = await submitPrediction(fixture, top, {
      innings: 1,
      over: 1,
      bucket: "0-5",
    });
    const zeroFirst = await submitPrediction(fixture, zeroA, {
      innings: 1,
      over: 1,
      bucket: "11+",
    });
    const zeroSecond = await submitPrediction(fixture, zeroB, {
      innings: 1,
      over: 1,
      bucket: "11+",
    });
    expect([topFirst.status, zeroFirst.status, zeroSecond.status]).toEqual([
      201,
      201,
      201,
    ]);

    await deliverLegalBalls(fixture, fixture.firstInningsId, 6, { wickets: 1 });
    await deliver(fixture, fixture.firstInningsId, { wickets: 1 });
    const pendingPrediction = await submitPrediction(fixture, pending, {
      innings: 1,
      over: 3,
      bucket: "0-5",
    });
    expect(pendingPrediction.status).toBe(201);
    await deliverLegalBalls(fixture, fixture.firstInningsId, 3, { wickets: 1 });

    const topSecond = await submitPrediction(fixture, top, {
      innings: 2,
      over: 1,
      bucket: "0-5",
    });
    expect(topSecond.status).toBe(201);
    await deliverLegalBalls(fixture, fixture.secondInningsId, 6);

    const otherMatch = await createFixture();
    const otherPrediction = await submitPrediction(otherMatch, zeroA, {
      innings: 1,
      over: 1,
      bucket: "0-5",
    });
    await deliverLegalBalls(otherMatch, otherMatch.firstInningsId, 6, {
      batterRuns: 1,
    });
    expect(otherPrediction.status).toBe(201);

    const response = await request(app)
      .get(`/api/matches/${fixture.matchId}/leaderboard`)
      .set("Authorization", `Bearer ${tokenFor(admin)}`);
    expect(response.status).toBe(200);
    expect(response.body.leaderboard).toEqual([
      { rank: 1, userId: top.id, name: top.name, points: 20 },
      { rank: 2, userId: zeroA.id, name: zeroA.name, points: 0 },
      { rank: 2, userId: zeroB.id, name: zeroB.name, points: 0 },
    ]);

    const otherResponse = await request(app)
      .get(`/api/matches/${otherMatch.matchId}/leaderboard`)
      .set("Authorization", `Bearer ${tokenFor(fan)}`);
    expect(otherResponse.body.leaderboard).toEqual([
      { rank: 1, userId: zeroA.id, name: zeroA.name, points: 3 },
    ]);

    const unauthenticated = await request(app).get(
      `/api/matches/${fixture.matchId}/leaderboard`,
    );
    expect(unauthenticated.status).toBe(401);

    const pendingRow = await prisma.prediction.findUnique({
      where: { id: pendingPrediction.body.prediction.id },
      select: { points: true, scoredAt: true },
    });
    expect(pendingRow).toEqual({ points: null, scoredAt: null });
    expect(topSecond.body.prediction.innings).toBe(2);
  });
});

describe("GET /api/matches/:id/predictions/me", () => {
  it("requires authentication and ignores client-supplied userId query params", async () => {
    const fixture = await createFixture();
    const userA = await createUser("Me User A");
    const userB = await createUser("Me User B");

    const unauth = await request(app).get(
      `/api/matches/${fixture.matchId}/predictions/me?innings=1&overNo=1`,
    );
    expect(unauth.status).toBe(401);

    const saved = await submitPrediction(fixture, userB, {
      innings: 1,
      over: 1,
      bucket: "6-10",
    });
    expect(saved.status).toBe(201);

    const userALookup = await request(app)
      .get(
        `/api/matches/${fixture.matchId}/predictions/me?innings=1&overNo=1&userId=${userB.id}`,
      )
      .set("Authorization", `Bearer ${tokenFor(userA)}`);
    expect(userALookup.status).toBe(200);
    expect(userALookup.body).toEqual({ prediction: null });

    const userBLookup = await request(app)
      .get(`/api/matches/${fixture.matchId}/predictions/me?innings=1&overNo=1`)
      .set("Authorization", `Bearer ${tokenFor(userB)}`);
    expect(userBLookup.status).toBe(200);
    expect(userBLookup.body.prediction).toMatchObject({
      id: saved.body.prediction.id,
      matchId: fixture.matchId,
      innings: 1,
      over: 1,
      bucket: "6-10",
      points: null,
      status: "pending",
      locked: false,
      canUpdate: true,
    });
  });

  it("validates innings, overNo, and matchId strictly", async () => {
    const fixture = await createFixture();
    const auth = `Bearer ${tokenFor(fan)}`;

    for (const query of [
      "innings=0&overNo=1",
      "innings=3&overNo=1",
      "innings=1.5&overNo=1",
      "overNo=1",
      "innings=1&overNo=0",
      "innings=1&overNo=21",
      "innings=1&overNo=1.5",
      "innings=1",
    ]) {
      const res = await request(app)
        .get(`/api/matches/${fixture.matchId}/predictions/me?${query}`)
        .set("Authorization", auth);
      expect(res.status).toBe(400);
    }

    const badMatch = await request(app)
      .get("/api/matches/not-a-uuid/predictions/me?innings=1&overNo=1")
      .set("Authorization", auth);
    expect(badMatch.status).toBe(400);
  });

  it("transitions accurately across pending, locked (wide starts over), and scored without mutating DB", async () => {
    const fixture = await createFixture();
    const user = await createUser("Me Lifecycle");
    const auth = `Bearer ${tokenFor(user)}`;

    const created = await submitPrediction(fixture, user, {
      innings: 1,
      over: 1,
      bucket: "0-5",
    });
    expect(created.status).toBe(201);

    const beforeRow = await prisma.prediction.findUnique({
      where: { id: created.body.prediction.id },
    });

    // Pending before over starts.
    const pending = await request(app)
      .get(`/api/matches/${fixture.matchId}/predictions/me?innings=1&overNo=1`)
      .set("Authorization", auth);
    expect(pending.status).toBe(200);
    expect(pending.body.prediction).toMatchObject({
      bucket: "0-5",
      status: "pending",
      locked: false,
      canUpdate: true,
      points: null,
      scoredAt: null,
    });

    // Wide starts and locks over 1.
    await deliver(fixture, fixture.firstInningsId, {
      deliveryKind: "wide",
      batterRuns: 0,
      extraRuns: 1,
      wickets: 0,
    });
    const locked = await request(app)
      .get(`/api/matches/${fixture.matchId}/predictions/me?innings=1&overNo=1`)
      .set("Authorization", auth);
    expect(locked.status).toBe(200);
    expect(locked.body.prediction).toMatchObject({
      bucket: "0-5",
      status: "locked",
      locked: true,
      canUpdate: false,
      points: null,
      scoredAt: null,
    });

    const afterLockedRow = await prisma.prediction.findUnique({
      where: { id: created.body.prediction.id },
    });
    expect(afterLockedRow).toEqual(beforeRow);

    // Complete over 1 (total 1 run -> 0-5 bucket exact = 10 pts).
    await deliverLegalBalls(fixture, fixture.firstInningsId, 6);
    const scored = await request(app)
      .get(`/api/matches/${fixture.matchId}/predictions/me?innings=1&overNo=1`)
      .set("Authorization", auth);
    expect(scored.status).toBe(200);
    expect(scored.body.prediction).toMatchObject({
      bucket: "0-5",
      status: "scored",
      locked: false,
      canUpdate: false,
      points: 10,
    });
    expect(scored.body.prediction.scoredAt).not.toBeNull();
  });

  it("supports the permanent demo sentinel to retrieve the active demo match prediction", async () => {
    const existingFeed = await prisma.demoFeedState.findUnique({
      where: { id: DEMO_FEED_ID },
      select: { currentMatchId: true },
    });
    if (!existingFeed?.currentMatchId) {
      return;
    }

    const res = await request(app)
      .get("/api/matches/demo/predictions/me?innings=1&overNo=1")
      .set("Authorization", `Bearer ${tokenFor(fan)}`);
    expect(res.status).toBe(200);
    expect(res.body).toHaveProperty("prediction");
  });
});
