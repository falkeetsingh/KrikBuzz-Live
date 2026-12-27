import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import request from "supertest";
import { io as createClient } from "socket.io-client";
import app from "../../src/app.js";
import prisma from "../../src/config/database.js";
import {
  getCommentaryQueueMetrics,
  processNextPendingBall,
  processNextPendingBatch,
  startCommentaryProcessor,
} from "../../src/modules/ai-commentary/commentary-processor.service.js";
import { recordDelivery } from "../../src/modules/matches/delivery.service.js";
import { recoverDemoMatch } from "../../src/modules/matches/demo-recovery.service.js";
import {
  createSocketServer,
  publishCommentary,
} from "../../src/modules/realtime/socket.server.js";
import {
  assertLocalTestDatabase,
  restoreEnvironmentVariable,
  uniqueTestEmail,
} from "../auth/test-support.js";

const DEMO_FEED_ID = "demo";
const JWT_SECRET = `commentary-integration-${randomUUID()}`;
const createdUserIds = new Set();
const createdMatchIds = new Set();
const createdInningsIds = new Set();
const clients = new Set();
const processors = new Set();
const quietLogger = {
  log: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
};

let oldJwtSecret;
let oldFrontendOrigins;
let oldGeminiApiKey;
let originalFeed;
let httpServer;
let socketServer;
let socketAddress;
let fan;

function tokenFor(user) {
  return jwt.sign({}, JWT_SECRET, {
    subject: user.id,
    expiresIn: "1h",
  });
}

async function createUser(name, role = "fan") {
  const user = await prisma.appUser.create({
    data: {
      email: uniqueTestEmail(`commentary-${name}`),
      passwordHash: "not-a-real-password-hash",
      name,
      role,
    },
    select: { id: true, name: true, role: true },
  });
  createdUserIds.add(user.id);
  return user;
}

async function createMatchWithInnings({ demoFeedId = null, status = "live" } = {}) {
  const match = await prisma.cricketMatch.create({
    data: {
      sideAName: "India",
      sideBName: "Australia",
      demoFeedId,
      status,
      ...(status === "completed" ? { completedAt: new Date() } : {}),
    },
    select: { id: true, demoFeedId: true },
  });
  createdMatchIds.add(match.id);

  const first = await prisma.innings.create({
    data: {
      matchId: match.id,
      inningsNo: 1,
      battingSide: "side_a",
      status: status === "completed" ? "completed" : "in_progress",
      ...(status === "completed" ? { completedAt: new Date() } : {}),
    },
    select: { id: true },
  });
  createdInningsIds.add(first.id);

  const second = await prisma.innings.create({
    data: {
      matchId: match.id,
      inningsNo: 2,
      battingSide: "side_b",
      status: status === "completed" ? "completed" : "in_progress",
      ...(status === "completed" ? { completedAt: new Date() } : {}),
    },
    select: { id: true },
  });
  createdInningsIds.add(second.id);

  return { match, firstInnings: first, secondInnings: second };
}

async function createPendingBall({ match, innings, matchSeq, demoFeedSeq = null, batterRuns = 1, deliveredAt = new Date() }) {
  return prisma.ball.create({
    data: {
      matchId: match.id,
      inningsId: innings.id,
      matchSeq: BigInt(matchSeq),
      demoFeedId: match.demoFeedId,
      demoFeedSeq: demoFeedSeq === null ? null : BigInt(demoFeedSeq),
      deliveryKind: "legal",
      batterRuns,
      extraRuns: 0,
      wickets: 0,
      deliveredAt,
    },
  });
}

function connectSocket({ matchId, since = 0, commentarySince = 0 }) {
  const events = [];
  const socket = createClient(socketAddress, {
    autoConnect: false,
    path: "/ws",
    transports: ["websocket"],
    reconnection: false,
    auth: { token: tokenFor(fan) },
    query: {
      matchId,
      since: String(since),
      commentarySince: String(commentarySince),
    },
  });
  socket.on("feed:event", (event, acknowledge) => {
    events.push(event);
    acknowledge?.({ type: event.type, seq: event.seq });
  });
  clients.add(socket);

  return new Promise((resolve, reject) => {
    const onError = (err) => {
      socket.off("connect", onConnect);
      reject(err);
    };
    const onConnect = () => {
      socket.off("connect_error", onError);
      resolve({ socket, events });
    };
    socket.once("connect_error", onError);
    socket.once("connect", onConnect);
    socket.connect();
  });
}

async function waitFor(predicate, timeoutMs = 2_500) {
  const startedAt = Date.now();
  while (!(await predicate())) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

beforeAll(async () => {
  assertLocalTestDatabase();

  oldJwtSecret = process.env.JWT_SECRET;
  oldFrontendOrigins = process.env.FRONTEND_ORIGINS;
  oldGeminiApiKey = process.env.GEMINI_API_KEY;

  process.env.JWT_SECRET = JWT_SECRET;
  process.env.FRONTEND_ORIGINS = "http://localhost:5173";
  delete process.env.GEMINI_API_KEY;

  originalFeed = await prisma.demoFeedState.findUnique({
    where: { id: DEMO_FEED_ID },
  });
  if (!originalFeed) {
    throw new Error("Expected seeded demo feed state to exist");
  }
  const liveDemo = await prisma.cricketMatch.findMany({
    where: { demoFeedId: DEMO_FEED_ID, status: "live" },
    select: { id: true },
  });
  if (originalFeed.currentMatchId !== null || liveDemo.length > 0) {
    throw new Error("Commentary integration tests require an empty demo feed.");
  }

  httpServer = createServer(app);
  socketServer = createSocketServer(httpServer, {
    logger: quietLogger,
    reconciliationIntervalMs: 60_000,
  });
  await new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", resolve);
  });
  socketAddress = `http://127.0.0.1:${httpServer.address().port}`;
  fan = await createUser("Commentary Fan", "fan");
});

afterEach(async () => {
  for (const processor of processors) {
    await processor.stop();
  }
  processors.clear();

  for (const socket of clients) {
    socket.disconnect();
  }
  clients.clear();

  // Park any leftover pending test balls from prior tests so later claims are isolated.
  if (createdMatchIds.size > 0) {
    await prisma.ball.updateMany({
      where: {
        matchId: { in: [...createdMatchIds] },
        commentaryStatus: "pending",
      },
      data: {
        commentaryStatus: "failed",
      },
    });
  }

  delete process.env.GEMINI_API_KEY;
  quietLogger.warn.mockClear();
  quietLogger.error.mockClear();
});

afterAll(async () => {
  try {
    if (socketServer) {
      await socketServer.close();
    }
    if (httpServer?.listening) {
      await new Promise((resolve) => httpServer.close(resolve));
    }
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
    if (createdUserIds.size > 0) {
      await prisma.appUser.deleteMany({
        where: { id: { in: [...createdUserIds] } },
      });
    }
  } finally {
    restoreEnvironmentVariable("JWT_SECRET", oldJwtSecret);
    restoreEnvironmentVariable("FRONTEND_ORIGINS", oldFrontendOrigins);
    restoreEnvironmentVariable("GEMINI_API_KEY", oldGeminiApiKey);
    await prisma.$disconnect();
  }
});

describe("Commentary processor persistence, sequencing, and recovery", () => {
  it("pauses cleanly without consuming attempts when GEMINI_API_KEY is absent", async () => {
    const { match, firstInnings } = await createMatchWithInnings();
    const ball = await createPendingBall({ match, innings: firstInnings, matchSeq: 1 });

    const processor = await startCommentaryProcessor({
      logger: quietLogger,
      pollIntervalMs: 50,
    });
    processors.add(processor);
    expect(processor.paused).toBe(true);
    expect(quietLogger.warn).toHaveBeenCalledTimes(1);

    await new Promise((resolve) => setTimeout(resolve, 120));
    const unchanged = await prisma.ball.findUnique({ where: { id: ball.id } });
    expect(unchanged.commentaryStatus).toBe("pending");
    expect(unchanged.commentaryAttempts).toBe(0);
    expect(unchanged.commentarySeq).toBeNull();
  });

  it("does not block recordDelivery or ball broadcast when Gemini is slow", async () => {
    const { match, firstInnings } = await createMatchWithInnings();
    let releaseGemini;
    const geminiStarted = new Promise((resolve) => {
      releaseGemini = resolve;
    });
    let resolveCommentary;
    const generateCommentary = jest.fn(
      () =>
        new Promise((resolve) => {
          releaseGemini();
          resolveCommentary = resolve;
        }),
    );

    const processor = await startCommentaryProcessor({
      generateCommentary,
      publishCommentary,
      logger: quietLogger,
      pollIntervalMs: 5_000,
    });
    processors.add(processor);

    const subscriber = await connectSocket({ matchId: match.id });
    const startedAt = Date.now();
    const result = await recordDelivery({
      matchId: match.id,
      inningsId: firstInnings.id,
      delivery: { deliveryKind: "legal", batterRuns: 4, extraRuns: 0, wickets: 0 },
    });
    const deliveryElapsedMs = Date.now() - startedAt;

    expect(deliveryElapsedMs).toBeLessThan(1_000);
    expect(result.ball.commentaryStatus).toBe("pending");

    await waitFor(() => subscriber.events.length === 1);
    expect(subscriber.events[0].type).toBe("ball");
    await geminiStarted;

    // Now let Gemini finish; commentary arrives separately.
    resolveCommentary("Sweetly timed four.");
    await waitFor(() => subscriber.events.length === 2);
    expect(subscriber.events[1]).toMatchObject({
      type: "commentary",
      seq: 1,
      ballSeq: 1,
      commentary: "Sweetly timed four.",
    });
  });

  it("allocates demo commentarySeq from demo_feed_state, supports out-of-order completion, and passes demo recovery", async () => {
    const { match, firstInnings } = await createMatchWithInnings({
      demoFeedId: DEMO_FEED_ID,
    });
    await prisma.demoFeedState.update({
      where: { id: DEMO_FEED_ID },
      data: { currentMatchId: match.id },
    });

    try {
      const b1 = await recordDelivery({
        matchId: match.id,
        inningsId: firstInnings.id,
        delivery: { deliveryKind: "legal", batterRuns: 1, extraRuns: 0, wickets: 0 },
      });
      const b2 = await recordDelivery({
        matchId: match.id,
        inningsId: firstInnings.id,
        delivery: { deliveryKind: "legal", batterRuns: 6, extraRuns: 0, wickets: 0 },
      });

      // Make ball 2 eligible before ball 1 to simulate out-of-order completion.
      await prisma.ball.update({
        where: { id: b2.ball.id },
        data: { commentaryNextAttemptAt: new Date(Date.now() - 5_000) },
      });
      await prisma.ball.update({
        where: { id: b1.ball.id },
        data: { commentaryNextAttemptAt: new Date(Date.now() - 1_000) },
      });

      const first = await processNextPendingBall({
        generateCommentary: async () => "Six over long-on!",
        publishCommentary,
        logger: quietLogger,
      });
      const second = await processNextPendingBall({
        generateCommentary: async () => "Single nudged to leg.",
        publishCommentary,
        logger: quietLogger,
      });

      expect(first.ball.id).toBe(b2.ball.id);
      expect(first.ball.commentarySeq).toBe(1n);
      expect(second.ball.id).toBe(b1.ball.id);
      expect(second.ball.commentarySeq).toBe(2n);

      const feed = await prisma.demoFeedState.findUnique({ where: { id: DEMO_FEED_ID } });
      const matchAfter = await prisma.cricketMatch.findUnique({ where: { id: match.id } });
      expect(feed.lastCommentarySeq).toBe(2n);
      expect(matchAfter.lastCommentarySeq).toBe(0n);

      // Reconnecting client with ball cursor already at 2 recovers both commentary rows in order.
      const reconnected = await connectSocket({
        matchId: DEMO_FEED_ID,
        since: 2,
        commentarySince: 0,
      });
      await waitFor(() => reconnected.events.length === 2);
      expect(reconnected.events.map((e) => [e.type, e.seq, e.ballSeq])).toEqual([
        ["commentary", 1, 2],
        ["commentary", 2, 1],
      ]);

      // Verify existing demo recovery invariants still pass.
      const recovery = await recoverDemoMatch();
      expect(recovery.state).toBe("active");
      expect(recovery.sequenceCounters.demoFeed.lastCommentarySeq).toBe(2n);
    } finally {
      await prisma.demoFeedState.update({
        where: { id: DEMO_FEED_ID },
        data: { currentMatchId: null },
      });
      await prisma.cricketMatch.update({
        where: { id: match.id },
        data: { status: "completed", completedAt: new Date() },
      });
      // Reset demo counters back to originalFeed for subsequent tests in this file.
      await prisma.ball.deleteMany({ where: { matchId: match.id } });
      await prisma.demoFeedState.update({
        where: { id: DEMO_FEED_ID },
        data: {
          lastSeq: originalFeed.lastSeq,
          lastCommentarySeq: originalFeed.lastCommentarySeq,
        },
      });
    }
  });

  it("retries transient failures with bounded attempts, falls back deterministically when exhausted, and preserves sequence continuity", async () => {
    const { match, firstInnings } = await createMatchWithInnings();
    const failingBall = await createPendingBall({
      match,
      innings: firstInnings,
      matchSeq: 1,
      batterRuns: 4,
      deliveredAt: new Date(Date.now() - 2_000),
    });
    const okBall = await createPendingBall({
      match,
      innings: firstInnings,
      matchSeq: 2,
      deliveredAt: new Date(Date.now() - 1_000),
    });

    const transientError = Object.assign(new Error("503"), { transient: true });
    const generateFail = jest.fn(async () => {
      throw transientError;
    });
    const published = [];
    const spyPublish = jest.fn((b) => published.push(b));

    // Attempts 1 and 2 reschedule retry; attempt 3 persists deterministic fallback.
    for (const expectedStatus of ["retry", "retry", "completed"]) {
      await prisma.ball.update({
        where: { id: failingBall.id },
        data: { commentaryNextAttemptAt: new Date(Date.now() - 500) },
      });
      const outcome = await processNextPendingBall({
        generateCommentary: generateFail,
        publishCommentary: spyPublish,
        logger: quietLogger,
        maxAttempts: 3,
        retryBackoffMs: [50, 100],
      });
      expect(outcome.status).toBe(expectedStatus);
    }

    const fallbackRow = await prisma.ball.findUnique({ where: { id: failingBall.id } });
    expect(fallbackRow.commentaryStatus).toBe("completed");
    expect(fallbackRow.commentaryAttempts).toBe(3);
    expect(fallbackRow.commentary).toBe("Boundary, four runs.");
    expect(fallbackRow.commentarySeq).toBe(1n);

    // Subsequent AI ball receives commentarySeq = 2 (no sequence gap or duplicate).
    const okOutcome = await processNextPendingBall({
      generateCommentary: async () => "Pushed into the gap.",
      publishCommentary: spyPublish,
      logger: quietLogger,
    });
    expect(okOutcome.status).toBe("completed");
    expect(okOutcome.source).toBe("ai");
    expect(okOutcome.ball.id).toBe(okBall.id);
    expect(okOutcome.ball.commentarySeq).toBe(2n);

    // Non-transient error falls back deterministically immediately on attempt 1.
    const permBall = await createPendingBall({
      match,
      innings: firstInnings,
      matchSeq: 3,
      batterRuns: 0,
    });
    const permOutcome = await processNextPendingBall({
      generateCommentary: async () => {
        throw Object.assign(new Error("bad config"), { transient: false });
      },
      publishCommentary: spyPublish,
      logger: quietLogger,
      maxAttempts: 3,
    });
    expect(permOutcome.status).toBe("completed");
    expect(permOutcome.source).toBe("fallback");
    const permRow = await prisma.ball.findUnique({ where: { id: permBall.id } });
    expect(permRow.commentaryAttempts).toBe(1);
    expect(permRow.commentaryStatus).toBe("completed");
    expect(permRow.commentary).toBe("Dot ball, no run.");
    expect(permRow.commentarySeq).toBe(3n);
    expect(published.map((b) => Number(b.commentarySeq))).toEqual([1, 2, 3]);
  });

  it("prevents stale workers from overwriting completed commentary or emitting duplicates after lease expiry", async () => {
    const { match, firstInnings } = await createMatchWithInnings();
    const ball = await createPendingBall({ match, innings: firstInnings, matchSeq: 1 });
    const published = [];
    const spyPublish = jest.fn((b) => published.push(b));

    let releaseWorker1;
    let signalWorker1Started;
    const worker1Started = new Promise((resolve) => {
      signalWorker1Started = resolve;
    });
    const worker1Gate = new Promise((resolve) => {
      releaseWorker1 = resolve;
    });

    const worker1 = processNextPendingBall({
      generateCommentary: async () => {
        signalWorker1Started();
        await worker1Gate;
        return "Stale worker line";
      },
      publishCommentary: spyPublish,
      logger: quietLogger,
      leaseMs: 50,
    });

    await worker1Started;
    // Wait for worker 1's short lease to expire.
    await new Promise((resolve) => setTimeout(resolve, 100));

    // Worker 2 reclaims and completes first.
    const worker2 = await processNextPendingBall({
      generateCommentary: async () => "Winning worker line",
      publishCommentary: spyPublish,
      logger: quietLogger,
      leaseMs: 30_000,
    });
    expect(worker2.status).toBe("completed");
    expect(worker2.ball.commentarySeq).toBe(1n);

    // Release stale worker 1 — must NOT overwrite or broadcast a duplicate.
    releaseWorker1();
    const outcome1 = await worker1;
    expect(outcome1.status).toBe("stale");
    expect(spyPublish).toHaveBeenCalledTimes(1);

    const stored = await prisma.ball.findUnique({ where: { id: ball.id } });
    expect(stored.commentary).toBe("Winning worker line");
    expect(stored.commentarySeq).toBe(1n);
    const matchAfter = await prisma.cricketMatch.findUnique({ where: { id: match.id } });
    expect(matchAfter.lastCommentarySeq).toBe(1n);
  });

  it("recovers exhausted rows on startup and processes completed-match commentary", async () => {
    const { match, firstInnings } = await createMatchWithInnings({ status: "completed" });
    const exhausted = await prisma.ball.create({
      data: {
        matchId: match.id,
        inningsId: firstInnings.id,
        matchSeq: 1n,
        deliveryKind: "legal",
        batterRuns: 0,
        extraRuns: 0,
        wickets: 0,
        commentaryStatus: "pending",
        commentaryAttempts: 3,
      },
    });
    const pendingCompletedMatch = await createPendingBall({
      match,
      innings: firstInnings,
      matchSeq: 2,
      batterRuns: 2,
    });

    const processor = await startCommentaryProcessor({
      generateCommentary: async () => "Two runs taken on a completed match ball.",
      publishCommentary,
      logger: quietLogger,
      pollIntervalMs: 5_000,
    });
    processors.add(processor);
    await processor.drain();

    const exhaustedAfter = await prisma.ball.findUnique({ where: { id: exhausted.id } });
    const completedAfter = await prisma.ball.findUnique({ where: { id: pendingCompletedMatch.id } });
    expect(exhaustedAfter.commentaryStatus).toBe("completed");
    expect(exhaustedAfter.commentary).toBe("Dot ball, no run.");
    expect(exhaustedAfter.commentarySeq).toBe(1n);
    expect(completedAfter.commentaryStatus).toBe("completed");
    expect(completedAfter.commentarySeq).toBe(2n);
    expect(completedAfter.batterRuns).toBe(2);
  });

  it("does not prematurely fail an active final-attempt lease, reclaims expired leases, and reports queue metrics", async () => {
    const { match, firstInnings } = await createMatchWithInnings();
    const inFlightFinalAttempt = await prisma.ball.create({
      data: {
        matchId: match.id,
        inningsId: firstInnings.id,
        matchSeq: 1n,
        deliveryKind: "legal",
        batterRuns: 1,
        extraRuns: 0,
        wickets: 0,
        deliveredAt: new Date(Date.now() - 5_000),
        commentaryStatus: "pending",
        commentaryAttempts: 3,
        commentaryNextAttemptAt: new Date(Date.now() + 30_000),
      },
    });
    const expiredLeaseBall = await prisma.ball.create({
      data: {
        matchId: match.id,
        inningsId: firstInnings.id,
        matchSeq: 2n,
        deliveryKind: "legal",
        batterRuns: 4,
        extraRuns: 0,
        wickets: 0,
        deliveredAt: new Date(Date.now() - 4_000),
        commentaryStatus: "pending",
        commentaryAttempts: 1,
        commentaryNextAttemptAt: new Date(Date.now() - 2_000),
      },
    });

    // Use PostgreSQL NOW() for lease timestamps (matching production claim SQL)
    // rather than JS Date via Prisma adapter to avoid local-timezone shifts.
    await prisma.$executeRaw`
      UPDATE "ball"
      SET "commentary_next_attempt_at" = NOW() + INTERVAL '30 seconds'
      WHERE "id" = ${inFlightFinalAttempt.id}::uuid
    `;
    await prisma.$executeRaw`
      UPDATE "ball"
      SET "commentary_next_attempt_at" = NOW() - INTERVAL '2 seconds'
      WHERE "id" = ${expiredLeaseBall.id}::uuid
    `;

    const metricsBefore = await getCommentaryQueueMetrics();
    expect(metricsBefore.pendingCount).toBeGreaterThanOrEqual(2);
    expect(metricsBefore.failedCount).toBeGreaterThanOrEqual(0);
    expect(metricsBefore.oldestPendingAgeSeconds).toBeGreaterThan(0);

    // Must reclaim expiredLeaseBall and leave inFlightFinalAttempt untouched as pending.
    const outcome = await processNextPendingBall({
      generateCommentary: async () => "Reclaimed after lease expiry.",
      publishCommentary: jest.fn(),
      logger: quietLogger,
      maxAttempts: 3,
    });
    expect(outcome.status).toBe("completed");
    expect(outcome.ball.id).toBe(expiredLeaseBall.id);
    expect(outcome.ball.commentarySeq).toBe(1n);

    const stillInFlight = await prisma.ball.findUnique({
      where: { id: inFlightFinalAttempt.id },
    });
    expect(stillInFlight.commentaryStatus).toBe("pending");
    expect(stillInFlight.commentarySeq).toBeNull();
  });
});

describe("GET /api/matches/:id/commentary", () => {
  it("enforces auth, validates cursor/limit, and returns safe chronological JSON integers", async () => {
    const { match, firstInnings } = await createMatchWithInnings();
    const b1 = await createPendingBall({ match, innings: firstInnings, matchSeq: 1 });
    const b2 = await createPendingBall({ match, innings: firstInnings, matchSeq: 2 });

    await processNextPendingBall({
      generateCommentary: async () => "First line.",
      publishCommentary: jest.fn(),
      logger: quietLogger,
    });
    await processNextPendingBall({
      generateCommentary: async () => "Second line.",
      publishCommentary: jest.fn(),
      logger: quietLogger,
    });

    await request(app).get(`/api/matches/${match.id}/commentary`).expect(401);

    const auth = `Bearer ${tokenFor(fan)}`;
    await request(app)
      .get("/api/matches/not-a-uuid/commentary")
      .set("Authorization", auth)
      .expect(400);
    await request(app)
      .get(`/api/matches/${randomUUID()}/commentary`)
      .set("Authorization", auth)
      .expect(404);
    await request(app)
      .get(`/api/matches/${match.id}/commentary?since=-1`)
      .set("Authorization", auth)
      .expect(400);
    await request(app)
      .get(`/api/matches/${match.id}/commentary?limit=101`)
      .set("Authorization", auth)
      .expect(400);

    const allRes = await request(app)
      .get(`/api/matches/${match.id}/commentary`)
      .set("Authorization", auth)
      .expect(200);
    expect(allRes.body.commentary).toHaveLength(2);
    expect(allRes.body.commentary[0]).toMatchObject({
      ballId: b1.id,
      matchId: match.id,
      ballSeq: 1,
      commentarySeq: 1,
      commentary: "First line.",
    });
    expect(typeof allRes.body.commentary[0].ballSeq).toBe("number");
    expect(typeof allRes.body.commentary[0].commentarySeq).toBe("number");

    const afterOne = await request(app)
      .get(`/api/matches/${match.id}/commentary?since=1&limit=1`)
      .set("Authorization", auth)
      .expect(200);
    expect(afterOne.body.commentary).toHaveLength(1);
    expect(afterOne.body.commentary[0].ballId).toBe(b2.id);
    expect(afterOne.body.commentary[0].commentarySeq).toBe(2);

    const demoEmpty = await request(app)
      .get("/api/matches/demo/commentary?since=0&limit=50")
      .set("Authorization", auth)
      .expect(200);
    expect(demoEmpty.body).toEqual({ commentary: [] });
  });
});

describe("Batch commentary processing (6 deliveries per request)", () => {
  it("waits until 6 deliveries arrive (counting wides/no-balls), sends 1 request for 6 and 2 requests for 12, and maps out-of-order output", async () => {
    const { match, firstInnings } = await createMatchWithInnings();
    const published = [];
    const generateBatch = jest.fn(async (factsList) =>
      new Map(
        [...factsList]
          .reverse()
          .map((item) => [item.deliverySeq, `Batch line #${item.deliverySeq}`]),
      ),
    );

    // 5 deliveries (including wide + no_ball) must NOT trigger a batch yet.
    const kinds = ["legal", "wide", "no_ball", "legal", "legal"];
    for (let i = 0; i < 5; i += 1) {
      await prisma.ball.create({
        data: {
          matchId: match.id,
          inningsId: firstInnings.id,
          matchSeq: BigInt(i + 1),
          deliveryKind: kinds[i],
          batterRuns: 1,
          extraRuns: kinds[i] === "legal" ? 0 : 1,
          wickets: 0,
        },
      });
    }

    const beforeSix = await processNextPendingBatch({
      generateBatchCommentary: generateBatch,
      publishCommentary: (ball) => published.push(ball),
      logger: quietLogger,
    });
    expect(beforeSix).toBeNull();
    expect(generateBatch).not.toHaveBeenCalled();

    // Deliveries 6..12 make two full batches of 6.
    for (let seq = 6; seq <= 12; seq += 1) {
      await createPendingBall({ match, innings: firstInnings, matchSeq: seq });
    }

    const metrics = {
      deliveriesCollected: 0,
      batchesSubmitted: 0,
      batchesSucceeded: 0,
      batchesFailed: 0,
      partialBatchesFlushed: 0,
      retriesScheduled: 0,
      lastBatchLatencyMs: null,
    };

    const batch1 = await processNextPendingBatch({
      generateBatchCommentary: generateBatch,
      publishCommentary: (ball) => published.push(ball),
      logger: quietLogger,
      metrics,
    });
    const batch2 = await processNextPendingBatch({
      generateBatchCommentary: generateBatch,
      publishCommentary: (ball) => published.push(ball),
      logger: quietLogger,
      metrics,
    });

    expect(batch1.status).toBe("completed");
    expect(batch1.balls).toHaveLength(6);
    expect(batch2.status).toBe("completed");
    expect(batch2.balls).toHaveLength(6);
    expect(generateBatch).toHaveBeenCalledTimes(2);
    expect(published).toHaveLength(12);
    expect(published.map((b) => Number(b.commentarySeq))).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
    ]);
    expect(published[0].commentary).toBe("Batch line #1");
    expect(published[11].commentary).toBe("Batch line #12");
    expect(metrics).toMatchObject({
      deliveriesCollected: 12,
      batchesSubmitted: 2,
      batchesSucceeded: 2,
      batchesFailed: 0,
      partialBatchesFlushed: 0,
    });
  });

  it("flushes partial batches on innings completion, match completion, and graceful shutdown", async () => {
    // 1. Innings completion flush (live match, completed innings, 2 balls).
    const inningsMatch = await createMatchWithInnings();
    await createPendingBall({ match: inningsMatch.match, innings: inningsMatch.firstInnings, matchSeq: 1 });
    await createPendingBall({ match: inningsMatch.match, innings: inningsMatch.firstInnings, matchSeq: 2 });
    await prisma.innings.update({
      where: { id: inningsMatch.firstInnings.id },
      data: { status: "completed", completedAt: new Date() },
    });

    const generatePartial = jest.fn(async (factsList) =>
      factsList.map((f) => ({ deliverySeq: f.deliverySeq, commentary: `Flush ${f.deliverySeq}` })),
    );
    const inningsOutcome = await processNextPendingBatch({
      generateBatchCommentary: generatePartial,
      publishCommentary: jest.fn(),
      logger: quietLogger,
    });
    expect(inningsOutcome.status).toBe("completed");
    expect(inningsOutcome.partial).toBe(true);
    expect(inningsOutcome.balls).toHaveLength(2);

    // 2. Match completion flush (3 balls).
    const completedMatch = await createMatchWithInnings({ status: "completed" });
    for (let seq = 1; seq <= 3; seq += 1) {
      await createPendingBall({ match: completedMatch.match, innings: completedMatch.firstInnings, matchSeq: seq });
    }
    const matchOutcome = await processNextPendingBatch({
      generateBatchCommentary: generatePartial,
      publishCommentary: jest.fn(),
      logger: quietLogger,
    });
    expect(matchOutcome.status).toBe("completed");
    expect(matchOutcome.partial).toBe(true);
    expect(matchOutcome.balls).toHaveLength(3);

    // 3. Graceful shutdown flush (active live match, 2 pending balls).
    const liveMatch = await createMatchWithInnings();
    await createPendingBall({ match: liveMatch.match, innings: liveMatch.firstInnings, matchSeq: 1 });
    await createPendingBall({ match: liveMatch.match, innings: liveMatch.firstInnings, matchSeq: 2 });

    const processor = await startCommentaryProcessor({
      generateBatchCommentary: generatePartial,
      publishCommentary: jest.fn(),
      logger: quietLogger,
      pollIntervalMs: 5_000,
      batchSize: 6,
    });
    processors.add(processor);
    await processor.drain();
    // Before shutdown, partial batch in active innings stays pending.
    expect(
      await prisma.ball.count({ where: { matchId: liveMatch.match.id, commentaryStatus: "pending" } }),
    ).toBe(2);

    // Stopping flushes the partial batch gracefully.
    await processor.stop();
    processors.delete(processor);
    expect(
      await prisma.ball.count({ where: { matchId: liveMatch.match.id, commentaryStatus: "completed" } }),
    ).toBe(2);
  });

  it("prevents concurrent claims of the same batch and retries invalid batch output without duplicates", async () => {
    const { match, firstInnings } = await createMatchWithInnings();
    for (let seq = 1; seq <= 6; seq += 1) {
      await createPendingBall({ match, innings: firstInnings, matchSeq: seq });
    }

    const published = [];
    const spyPublish = jest.fn((ball) => published.push(ball));
    const concurrentOutcomes = await Promise.all([
      processNextPendingBatch({
        generateBatchCommentary: async (factsList) => {
          await new Promise((resolve) => setTimeout(resolve, 40));
          return new Map(factsList.map((f) => [f.deliverySeq, `Concurrent ${f.deliverySeq}`]));
        },
        publishCommentary: spyPublish,
        logger: quietLogger,
      }),
      processNextPendingBatch({
        generateBatchCommentary: async (factsList) => {
          await new Promise((resolve) => setTimeout(resolve, 40));
          return new Map(factsList.map((f) => [f.deliverySeq, `Duplicate ${f.deliverySeq}`]));
        },
        publishCommentary: spyPublish,
        logger: quietLogger,
      }),
    ]);

    const completedCount = concurrentOutcomes.filter((o) => o?.status === "completed").length;
    expect(completedCount).toBe(1);
    expect(spyPublish).toHaveBeenCalledTimes(6);

    // Invalid output triggers bounded retry without partial persistence or duplicates.
    const retryMatch = await createMatchWithInnings();
    for (let seq = 1; seq <= 6; seq += 1) {
      await createPendingBall({ match: retryMatch.match, innings: retryMatch.firstInnings, matchSeq: seq });
    }
    const invalidOutcome = await processNextPendingBatch({
      // Missing deliverySeq 6 -> entire batch rejected.
      generateBatchCommentary: async () => ({
        commentaries: [1, 2, 3, 4, 5].map((seq) => ({ deliverySeq: seq, commentary: `Bad ${seq}` })),
      }),
      publishCommentary: jest.fn(),
      logger: quietLogger,
      retryBackoffMs: [50, 100],
    });
    expect(invalidOutcome.status).toBe("retry");
    expect(
      await prisma.ball.count({ where: { matchId: retryMatch.match.id, commentaryStatus: "pending" } }),
    ).toBe(6);
    expect(
      await prisma.ball.count({ where: { matchId: retryMatch.match.id, commentarySeq: { not: null } } }),
    ).toBe(0);

    // Make retry due immediately and succeed on attempt 2.
    await prisma.$executeRaw`
      UPDATE "ball"
      SET "commentary_next_attempt_at" = NOW() - INTERVAL '1 second'
      WHERE "match_id" = ${retryMatch.match.id}::uuid
    `;
    const retrySuccess = await processNextPendingBatch({
      generateBatchCommentary: async (factsList) =>
        new Map(factsList.map((f) => [f.deliverySeq, `Recovered ${f.deliverySeq}`])),
      publishCommentary: jest.fn(),
      logger: quietLogger,
    });
    expect(retrySuccess.status).toBe("completed");
    expect(retrySuccess.balls).toHaveLength(6);
    expect(retrySuccess.balls.map((b) => Number(b.commentarySeq))).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("flushes pending commentary when a demo match transitions to a new match", async () => {
    const oldMatch = await createMatchWithInnings({ demoFeedId: DEMO_FEED_ID });
    await prisma.demoFeedState.update({
      where: { id: DEMO_FEED_ID },
      data: { currentMatchId: oldMatch.match.id },
    });
    const baseDemoSeq = Number(originalFeed.lastSeq);
    await createPendingBall({ match: oldMatch.match, innings: oldMatch.firstInnings, matchSeq: 1, demoFeedSeq: baseDemoSeq + 1 });
    await createPendingBall({ match: oldMatch.match, innings: oldMatch.firstInnings, matchSeq: 2, demoFeedSeq: baseDemoSeq + 2 });

    // Simulate transition: mark old match completed and point demo feed to new match.
    await prisma.cricketMatch.update({
      where: { id: oldMatch.match.id },
      data: { status: "completed", completedAt: new Date() },
    });
    const newMatch = await createMatchWithInnings({ demoFeedId: DEMO_FEED_ID });
    await prisma.demoFeedState.update({
      where: { id: DEMO_FEED_ID },
      data: { currentMatchId: newMatch.match.id },
    });

    try {
      const outcome = await processNextPendingBatch({
        generateBatchCommentary: async (factsList) =>
          new Map(factsList.map((f) => [f.deliverySeq, `Transitioned ${f.deliverySeq}`])),
        publishCommentary: jest.fn(),
        logger: quietLogger,
      });
      expect(outcome.status).toBe("completed");
      expect(outcome.partial).toBe(true);
      expect(outcome.balls).toHaveLength(2);
    } finally {
      await prisma.demoFeedState.update({
        where: { id: DEMO_FEED_ID },
        data: { currentMatchId: null },
      });
      await prisma.cricketMatch.updateMany({
        where: { id: { in: [oldMatch.match.id, newMatch.match.id] } },
        data: { status: "completed", completedAt: new Date() },
      });
      await prisma.ball.deleteMany({ where: { matchId: oldMatch.match.id } });
      await prisma.demoFeedState.update({
        where: { id: DEMO_FEED_ID },
        data: {
          lastSeq: originalFeed.lastSeq,
          lastCommentarySeq: originalFeed.lastCommentarySeq,
        },
      });
    }
  });

  it("prevents batch 7-12 from overtaking delayed in-flight batch 1-6 under concurrent processor calls", async () => {
    const { match, firstInnings } = await createMatchWithInnings();
    for (let seq = 1; seq <= 12; seq += 1) {
      await createPendingBall({ match, innings: firstInnings, matchSeq: seq });
    }

    const published = [];
    const spyPublish = jest.fn((ball) => published.push(ball));
    let releaseFirstBatch;
    let signalFirstClaimed;
    const firstBatchClaimed = new Promise((resolve) => {
      signalFirstClaimed = resolve;
    });
    const firstBatchGate = new Promise((resolve) => {
      releaseFirstBatch = resolve;
    });

    const worker1 = processNextPendingBatch({
      generateBatchCommentary: async (factsList) => {
        signalFirstClaimed();
        await firstBatchGate;
        return new Map(factsList.map((f) => [f.deliverySeq, `First batch ${f.deliverySeq}`]));
      },
      publishCommentary: spyPublish,
      logger: quietLogger,
    });

    await firstBatchClaimed;

    // While batch 1-6 is in flight, a concurrent call must NOT claim/publish 7-12.
    const overtaken = await processNextPendingBatch({
      generateBatchCommentary: async (factsList) =>
        new Map(factsList.map((f) => [f.deliverySeq, `Second batch ${f.deliverySeq}`])),
      publishCommentary: spyPublish,
      logger: quietLogger,
    });
    expect(overtaken).toBeNull();
    expect(spyPublish).not.toHaveBeenCalled();

    // Let batch 1-6 finish first.
    releaseFirstBatch();
    const res1 = await worker1;
    expect(res1.status).toBe("completed");
    expect(res1.balls.map((b) => Number(b.matchSeq))).toEqual([1, 2, 3, 4, 5, 6]);
    expect(res1.balls.map((b) => Number(b.commentarySeq))).toEqual([1, 2, 3, 4, 5, 6]);

    // Now batch 7-12 claims and publishes cleanly after 1-6.
    const res2 = await processNextPendingBatch({
      generateBatchCommentary: async (factsList) =>
        new Map(factsList.map((f) => [f.deliverySeq, `Second batch ${f.deliverySeq}`])),
      publishCommentary: spyPublish,
      logger: quietLogger,
    });
    expect(res2.status).toBe("completed");
    expect(res2.balls.map((b) => Number(b.matchSeq))).toEqual([7, 8, 9, 10, 11, 12]);
    expect(res2.balls.map((b) => Number(b.commentarySeq))).toEqual([7, 8, 9, 10, 11, 12]);
    expect(published.map((b) => [Number(b.matchSeq), Number(b.commentarySeq)])).toEqual(
      Array.from({ length: 12 }, (_, i) => [i + 1, i + 1]),
    );
  });

  it("retries batch after transient 503 and succeeds with AI commentary on the next attempt", async () => {
    const { match, firstInnings } = await createMatchWithInnings();
    for (let seq = 1; seq <= 6; seq += 1) {
      await createPendingBall({ match, innings: firstInnings, matchSeq: seq, batterRuns: seq === 6 ? 6 : 1 });
    }

    const published = [];
    const generateBatch = jest
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("503 UNAVAILABLE"), { statusCode: 503, transient: true }))
      .mockImplementationOnce(async (factsList) =>
        new Map(factsList.map((f) => [f.deliverySeq, `AI recovered ball ${f.deliverySeq}.`])),
      );

    const first = await processNextPendingBatch({
      generateBatchCommentary: generateBatch,
      publishCommentary: (b) => published.push(b),
      logger: quietLogger,
      retryBackoffMs: [50, 100],
    });
    expect(first.status).toBe("retry");
    expect(published).toHaveLength(0);

    await prisma.$executeRaw`
      UPDATE "ball"
      SET "commentary_next_attempt_at" = NOW() - INTERVAL '1 second'
      WHERE "match_id" = ${match.id}::uuid
    `;

    const second = await processNextPendingBatch({
      generateBatchCommentary: generateBatch,
      publishCommentary: (b) => published.push(b),
      logger: quietLogger,
    });
    expect(second.status).toBe("completed");
    expect(second.source).toBe("ai");
    expect(second.aiCount).toBe(6);
    expect(second.fallbackCount).toBe(0);
    expect(published.map((b) => Number(b.commentarySeq))).toEqual([1, 2, 3, 4, 5, 6]);
    expect(published[5].commentary).toBe("AI recovered ball 6.");
  });

  it("persists deterministic fallback for malformed batch after exhausting retries using only persisted facts", async () => {
    const { match, firstInnings } = await createMatchWithInnings();
    const pant = await prisma.player.findFirst({ where: { displayName: "Rishabh Pant" }, select: { id: true } });
    const marsh = await prisma.player.findFirst({ where: { displayName: "Mitchell Marsh" }, select: { id: true } });

    const specs = [
      { matchSeq: 1, deliveryKind: "legal", batterRuns: 0, extraRuns: 0, wickets: 0 },
      { matchSeq: 2, deliveryKind: "legal", batterRuns: 4, extraRuns: 0, wickets: 0 },
      { matchSeq: 3, deliveryKind: "legal", batterRuns: 6, extraRuns: 0, wickets: 0 },
      { matchSeq: 4, deliveryKind: "wide", batterRuns: 0, extraRuns: 1, wickets: 0 },
      { matchSeq: 5, deliveryKind: "no_ball", batterRuns: 1, extraRuns: 1, wickets: 0 },
      { matchSeq: 6, deliveryKind: "legal", batterRuns: 0, extraRuns: 0, wickets: 1 },
    ];
    for (const s of specs) {
      await prisma.ball.create({
        data: {
          matchId: match.id,
          inningsId: firstInnings.id,
          matchSeq: BigInt(s.matchSeq),
          deliveryKind: s.deliveryKind,
          batterRuns: s.batterRuns,
          extraRuns: s.extraRuns,
          wickets: s.wickets,
          strikerPlayerId: pant?.id ?? null,
          bowlerPlayerId: marsh?.id ?? null,
        },
      });
    }

    const published = [];
    const metrics = {
      deliveriesCollected: 0,
      batchesSubmitted: 0,
      batchesSucceeded: 0,
      batchesFailed: 0,
      partialBatchesFlushed: 0,
      retriesScheduled: 0,
      aiLinesAccepted: 0,
      fallbackLinesUsed: 0,
      fallbackBatchesUsed: 0,
      invalidAiLinesReplaced: 0,
      lastBatchLatencyMs: null,
    };

    const malformed = jest.fn(async () => ({
      commentaries: [1, 2, 3, 4, 5].map((seq) => ({ deliverySeq: seq, commentary: `Partial ${seq}` })),
    }));

    for (const expectedStatus of ["retry", "retry", "completed"]) {
      await prisma.$executeRaw`
        UPDATE "ball"
        SET "commentary_next_attempt_at" = NOW() - INTERVAL '1 second'
        WHERE "match_id" = ${match.id}::uuid
      `;
      const outcome = await processNextPendingBatch({
        generateBatchCommentary: malformed,
        publishCommentary: (b) => published.push(b),
        logger: quietLogger,
        maxAttempts: 3,
        retryBackoffMs: [50, 100],
        metrics,
      });
      expect(outcome.status).toBe(expectedStatus);
    }

    expect(metrics.fallbackBatchesUsed).toBe(1);
    expect(metrics.fallbackLinesUsed).toBe(6);
    expect(metrics.aiLinesAccepted).toBe(0);
    expect(published).toHaveLength(6);
    expect(published.map((b) => Number(b.commentarySeq))).toEqual([1, 2, 3, 4, 5, 6]);
    expect(published[0].commentary).toContain("Dot ball, no run.");
    expect(published[1].commentary).toContain("Boundary, four runs.");
    expect(published[2].commentary).toContain("Six runs.");
    expect(published[3].commentary).toContain("Wide ball, 1 extra run.");
    expect(published[4].commentary).toContain("No-ball, 1 batter run and 1 extra run.");
    expect(published[5].commentary).toContain("Wicket falls, no run.");
    expect(published[5].commentary).not.toMatch(/caught|bowled|lbw|run out|stumped|takes a wicket/i);
  });

  it("replaces only unsupported/wrong AI lines in a batch while preserving valid AI lines atomically", async () => {
    const { match, firstInnings } = await createMatchWithInnings();
    const pant = await prisma.player.findFirst({ where: { displayName: "Rishabh Pant" }, select: { id: true } });
    const marsh = await prisma.player.findFirst({ where: { displayName: "Mitchell Marsh" }, select: { id: true } });

    for (let seq = 1; seq <= 6; seq += 1) {
      await prisma.ball.create({
        data: {
          matchId: match.id,
          inningsId: firstInnings.id,
          matchSeq: BigInt(seq),
          deliveryKind: "legal",
          batterRuns: seq === 6 ? 0 : 2,
          extraRuns: 0,
          wickets: seq === 6 ? 1 : 0,
          strikerPlayerId: pant.id,
          bowlerPlayerId: marsh.id,
        },
      });
    }

    const published = [];
    const metrics = {
      deliveriesCollected: 0,
      batchesSubmitted: 0,
      batchesSucceeded: 0,
      batchesFailed: 0,
      partialBatchesFlushed: 0,
      retriesScheduled: 0,
      aiLinesAccepted: 0,
      fallbackLinesUsed: 0,
      fallbackBatchesUsed: 0,
      invalidAiLinesReplaced: 0,
      lastBatchLatencyMs: null,
    };

    const outcome = await processNextPendingBatch({
      generateBatchCommentary: async () => ({
        commentaries: [
          { deliverySeq: 1, commentary: "Rishabh Pant flicks two runs off Mitchell Marsh." },
          { deliverySeq: 2, commentary: "Glenn Maxwell concedes two runs here." },
          { deliverySeq: 3, commentary: "totalRuns: 2, deliveryKind: legal, bowler: Mitchell Marsh." },
          { deliverySeq: 4, commentary: "4, Rishabh Pant picks up two runs." },
          { deliverySeq: 5, commentary: "Two tidy runs added by Rishabh Pant against Mitchell Marsh." },
          { deliverySeq: 6, commentary: "Mitchell Marsh takes a wicket and Rishabh Pant gets zero." },
        ],
      }),
      publishCommentary: (b) => published.push(b),
      logger: quietLogger,
      metrics,
    });

    expect(outcome.status).toBe("completed");
    expect(outcome.source).toBe("mixed");
    expect(outcome.aiCount).toBe(2);
    expect(outcome.fallbackCount).toBe(4);
    expect(metrics.aiLinesAccepted).toBe(2);
    expect(metrics.fallbackLinesUsed).toBe(4);
    expect(metrics.invalidAiLinesReplaced).toBe(4);
    expect(published.map((b) => Number(b.commentarySeq))).toEqual([1, 2, 3, 4, 5, 6]);
    expect(published[0].commentary).toBe("Rishabh Pant flicks two runs off Mitchell Marsh.");
    expect(published[1].commentary).toBe("Mitchell Marsh to Rishabh Pant: 2 runs scored.");
    expect(published[2].commentary).toBe("Mitchell Marsh to Rishabh Pant: 2 runs scored.");
    expect(published[3].commentary).toBe("Mitchell Marsh to Rishabh Pant: 2 runs scored.");
    expect(published[4].commentary).toBe("Two tidy runs added by Rishabh Pant against Mitchell Marsh.");
    expect(published[5].commentary).toBe("Mitchell Marsh to Rishabh Pant: Wicket falls, no run.");
  });

  it("prevents duplicate fallback persistence/publication across concurrent sweepers and updates demo_feed_state counter", async () => {
    const { match, firstInnings } = await createMatchWithInnings({ demoFeedId: DEMO_FEED_ID });
    await prisma.demoFeedState.update({
      where: { id: DEMO_FEED_ID },
      data: { currentMatchId: match.id },
    });
    for (let seq = 1; seq <= 6; seq += 1) {
      await recordDelivery({
        matchId: match.id,
        inningsId: firstInnings.id,
        delivery: { deliveryKind: "legal", batterRuns: 1, extraRuns: 0, wickets: 0 },
      });
    }
    await prisma.ball.updateMany({
      where: { matchId: match.id },
      data: { commentaryStatus: "pending", commentaryAttempts: 3 },
    });
    await prisma.$executeRaw`
      UPDATE "ball"
      SET "commentary_next_attempt_at" = NOW() - INTERVAL '2 seconds'
      WHERE "match_id" = ${match.id}::uuid
    `;

    try {
      const published = [];
      const spyPublish = jest.fn((b) => published.push(b));

      await Promise.all([
        processNextPendingBatch({
          generateBatchCommentary: async () => {
            throw new Error("should not call AI for exhausted rows");
          },
          publishCommentary: spyPublish,
          logger: quietLogger,
        }),
        processNextPendingBatch({
          generateBatchCommentary: async () => {
            throw new Error("should not call AI for exhausted rows");
          },
          publishCommentary: spyPublish,
          logger: quietLogger,
        }),
      ]);

      expect(spyPublish).toHaveBeenCalledTimes(6);
      expect(published.map((b) => Number(b.commentarySeq))).toEqual([1, 2, 3, 4, 5, 6]);
      expect(published.every((b) => b.commentary === "1 run scored.")).toBe(true);

      const feed = await prisma.demoFeedState.findUnique({ where: { id: DEMO_FEED_ID } });
      const matchAfter = await prisma.cricketMatch.findUnique({ where: { id: match.id } });
      expect(feed.lastCommentarySeq).toBe(6n);
      expect(matchAfter.lastCommentarySeq).toBe(0n);

      const recovery = await recoverDemoMatch();
      expect(recovery.state).toBe("active");
      expect(recovery.sequenceCounters.demoFeed.lastCommentarySeq).toBe(6n);
    } finally {
      await prisma.demoFeedState.update({
        where: { id: DEMO_FEED_ID },
        data: { currentMatchId: null },
      });
      await prisma.cricketMatch.update({
        where: { id: match.id },
        data: { status: "completed", completedAt: new Date() },
      });
      await prisma.ball.deleteMany({ where: { matchId: match.id } });
      await prisma.demoFeedState.update({
        where: { id: DEMO_FEED_ID },
        data: {
          lastSeq: originalFeed.lastSeq,
          lastCommentarySeq: originalFeed.lastCommentarySeq,
        },
      });
    }
  });

  it("blocks later exhausted fallback while an earlier batch is active, resumes cleanly, and respects custom leaseMs", async () => {
    const { match, firstInnings } = await createMatchWithInnings();
    for (let seq = 1; seq <= 12; seq += 1) {
      await createPendingBall({ match, innings: firstInnings, matchSeq: seq, batterRuns: 1 });
    }

    // Mark batch 1-6 as active non-exhausted lease/retry window, batch 7-12 as expired exhausted.
    await prisma.$executeRaw`
      UPDATE "ball"
      SET "commentary_attempts" = 1,
          "commentary_next_attempt_at" = NOW() + INTERVAL '20 seconds'
      WHERE "match_id" = ${match.id}::uuid AND "match_seq" <= 6
    `;
    await prisma.$executeRaw`
      UPDATE "ball"
      SET "commentary_attempts" = 3,
          "commentary_next_attempt_at" = NOW() - INTERVAL '2 seconds'
      WHERE "match_id" = ${match.id}::uuid AND "match_seq" >= 7
    `;

    const published = [];
    const spyPublish = jest.fn((b) => published.push(b));

    // Must NOT fall back 7-12 while 1-6 is still active.
    const blocked = await processNextPendingBatch({
      generateBatchCommentary: async () => new Map(),
      publishCommentary: spyPublish,
      logger: quietLogger,
    });
    expect(blocked).toBeNull();
    expect(spyPublish).not.toHaveBeenCalled();

    // Once batch 1-6 becomes due and completes, batch 7-12 exhausted fallback proceeds in order.
    await prisma.$executeRaw`
      UPDATE "ball"
      SET "commentary_next_attempt_at" = NOW() - INTERVAL '1 second'
      WHERE "match_id" = ${match.id}::uuid AND "match_seq" <= 6
    `;
    const first = await processNextPendingBatch({
      generateBatchCommentary: async (factsList) =>
        new Map(factsList.map((f) => [f.deliverySeq, `First batch ${f.deliverySeq}.`])),
      publishCommentary: spyPublish,
      logger: quietLogger,
    });
    expect(first.status).toBe("completed");
    expect(first.balls.map((b) => Number(b.matchSeq))).toEqual([1, 2, 3, 4, 5, 6]);
    expect(first.balls.map((b) => Number(b.commentarySeq))).toEqual([1, 2, 3, 4, 5, 6]);

    // Trigger next call — fallbackExhaustedPending sweeps 7-12 with commentarySeq 7..12.
    await processNextPendingBatch({
      generateBatchCommentary: async () => {
        throw new Error("should not call AI for exhausted 7-12");
      },
      publishCommentary: spyPublish,
      logger: quietLogger,
    });
    expect(published.map((b) => [Number(b.matchSeq), Number(b.commentarySeq)])).toEqual(
      Array.from({ length: 12 }, (_, i) => [i + 1, i + 1]),
    );

    // Custom leaseMs is applied on claimNextExhaustedBatch when fact-loading fails.
    const leaseMatch = await createMatchWithInnings();
    for (let seq = 1; seq <= 6; seq += 1) {
      await createPendingBall({ match: leaseMatch.match, innings: leaseMatch.firstInnings, matchSeq: seq });
    }
    await prisma.$executeRaw`
      UPDATE "ball"
      SET "commentary_attempts" = 3,
          "commentary_next_attempt_at" = NOW() - INTERVAL '2 seconds'
      WHERE "match_id" = ${leaseMatch.match.id}::uuid
    `;
    const findManySpy = jest
      .spyOn(prisma.player, "findMany")
      .mockRejectedValueOnce(new Error("transient DB read failure"));
    try {
      await processNextPendingBatch({
        generateBatchCommentary: async () => new Map(),
        publishCommentary: jest.fn(),
        logger: quietLogger,
        leaseMs: 4_500,
      });
    } finally {
      findManySpy.mockRestore();
    }

    const leaseRow = await prisma.$queryRaw`
      SELECT EXTRACT(EPOCH FROM ("commentary_next_attempt_at" - NOW()))::double precision AS "remainingSeconds"
      FROM "ball"
      WHERE "match_id" = ${leaseMatch.match.id}::uuid
      LIMIT 1
    `;
    expect(leaseRow[0].remainingSeconds).toBeGreaterThan(2);
    expect(leaseRow[0].remainingSeconds).toBeLessThan(8);
  });

  it("defers final-attempt DB read failures without marking rows failed and recovers deterministically exactly once", async () => {
    const { match, firstInnings } = await createMatchWithInnings();
    for (let seq = 1; seq <= 6; seq += 1) {
      await createPendingBall({ match, innings: firstInnings, matchSeq: seq, batterRuns: 2 });
    }
    // Simulate batch sitting right before its final (3rd) AI attempt.
    await prisma.$executeRaw`
      UPDATE "ball"
      SET "commentary_attempts" = 2,
          "commentary_next_attempt_at" = NOW() - INTERVAL '1 second'
      WHERE "match_id" = ${match.id}::uuid
    `;

    const findManySpy = jest
      .spyOn(prisma.player, "findMany")
      .mockRejectedValueOnce(new Error("temporary DB read timeout"));
    const published = [];
    const spyPublish = jest.fn((b) => published.push(b));
    let firstOutcome;
    try {
      firstOutcome = await processNextPendingBatch({
        generateBatchCommentary: async () => new Map(),
        publishCommentary: spyPublish,
        logger: quietLogger,
        maxAttempts: 3,
        retryBackoffMs: [50, 100],
      });
    } finally {
      findManySpy.mockRestore();
    }

    expect(firstOutcome.status).toBe("retry");
    expect(spyPublish).not.toHaveBeenCalled();

    // Rows must remain pending (NOT failed) with NULL commentarySeq.
    expect(
      await prisma.ball.count({
        where: { matchId: match.id, commentaryStatus: "pending", commentaryAttempts: 3 },
      }),
    ).toBe(6);
    expect(
      await prisma.ball.count({ where: { matchId: match.id, commentaryStatus: "failed" } }),
    ).toBe(0);

    // After backoff expires and DB recovers, exhausted fallback completes exactly once.
    await prisma.$executeRaw`
      UPDATE "ball"
      SET "commentary_next_attempt_at" = NOW() - INTERVAL '1 second'
      WHERE "match_id" = ${match.id}::uuid
    `;
    const recovered = await processNextPendingBatch({
      generateBatchCommentary: async () => {
        throw new Error("should not call AI after exhaustion");
      },
      publishCommentary: spyPublish,
      logger: quietLogger,
      maxAttempts: 3,
    });
    expect(recovered).toBeNull();
    expect(spyPublish).toHaveBeenCalledTimes(6);
    expect(published.map((b) => Number(b.commentarySeq))).toEqual([1, 2, 3, 4, 5, 6]);
    expect(published.every((b) => b.commentary === "2 runs scored.")).toBe(true);
  });
});
