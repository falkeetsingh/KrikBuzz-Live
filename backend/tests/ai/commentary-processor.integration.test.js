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

  it("retries transient failures with bounded attempts, fails permanently with NULL commentarySeq, and preserves recovery", async () => {
    const { match, firstInnings } = await createMatchWithInnings();
    const failingBall = await createPendingBall({
      match,
      innings: firstInnings,
      matchSeq: 1,
      deliveredAt: new Date(Date.now() - 2_000),
    });
    const okBall = await createPendingBall({
      match,
      innings: firstInnings,
      matchSeq: 2,
      deliveredAt: new Date(Date.now() - 1_000),
    });

    const transientError = Object.assign(new Error("429"), { transient: true });
    const generateFail = jest.fn(async () => {
      throw transientError;
    });

    // Attempts 1 and 2 reschedule retry; attempt 3 marks permanently failed.
    for (const expectedStatus of ["retry", "retry", "failed"]) {
      await prisma.ball.update({
        where: { id: failingBall.id },
        data: { commentaryNextAttemptAt: new Date(Date.now() - 500) },
      });
      const outcome = await processNextPendingBall({
        generateCommentary: generateFail,
        publishCommentary,
        logger: quietLogger,
        maxAttempts: 3,
        retryBackoffMs: [50, 100],
      });
      expect(outcome.status).toBe(expectedStatus);
    }

    const failedRow = await prisma.ball.findUnique({ where: { id: failingBall.id } });
    expect(failedRow.commentaryStatus).toBe("failed");
    expect(failedRow.commentaryAttempts).toBe(3);
    expect(failedRow.commentary).toBeNull();
    expect(failedRow.commentarySeq).toBeNull();

    // Subsequent ball still receives commentarySeq = 1 (no sequence gap).
    const okOutcome = await processNextPendingBall({
      generateCommentary: async () => "Pushed into the gap.",
      publishCommentary,
      logger: quietLogger,
    });
    expect(okOutcome.status).toBe("completed");
    expect(okOutcome.ball.id).toBe(okBall.id);
    expect(okOutcome.ball.commentarySeq).toBe(1n);

    // Non-transient error fails immediately on attempt 1.
    const permBall = await createPendingBall({ match, innings: firstInnings, matchSeq: 3 });
    const permOutcome = await processNextPendingBall({
      generateCommentary: async () => {
        throw Object.assign(new Error("bad config"), { transient: false });
      },
      publishCommentary,
      logger: quietLogger,
      maxAttempts: 3,
    });
    expect(permOutcome.status).toBe("failed");
    const permRow = await prisma.ball.findUnique({ where: { id: permBall.id } });
    expect(permRow.commentaryAttempts).toBe(1);
    expect(permRow.commentaryStatus).toBe("failed");
    expect(permRow.commentarySeq).toBeNull();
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
    expect(exhaustedAfter.commentaryStatus).toBe("failed");
    expect(completedAfter.commentaryStatus).toBe("completed");
    expect(completedAfter.commentarySeq).toBe(1n);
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
