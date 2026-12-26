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
import { io as createClient } from "socket.io-client";
import prisma from "../../src/config/database.js";
import { authenticateToken } from "../../src/modules/auth/auth.service.js";
import {
  createSocketServer,
  publishBall,
  publishCommentary,
} from "../../src/modules/realtime/socket.server.js";
import { recordDelivery } from "../../src/modules/matches/delivery.service.js";
import {
  ensureActiveDemoMatch,
  transitionDemoMatch,
} from "../../src/modules/matches/demo-match.service.js";
import { assertLocalTestDatabase, restoreEnvironmentVariable, uniqueTestEmail } from "../auth/test-support.js";

const DEMO_FEED_ID = "demo";
const JWT_SECRET = `socket-integration-${randomUUID()}`;
const createdUserIds = new Set();
const createdMatchIds = new Set();
const createdInningsIds = new Set();
const clients = new Set();
const quietLogger = { error: jest.fn() };
let oldJwtSecret;
let oldFrontendOrigins;
let originalFeed;
let setupComplete = false;
let httpServer;
let socketServer;
let address;
let fan;

function createToken(userId, claims = {}, options = {}) {
  return jwt.sign(claims, JWT_SECRET, {
    subject: userId,
    expiresIn: "1h",
    ...options,
  });
}

async function createUser(role = "fan") {
  const user = await prisma.appUser.create({
    data: {
      email: uniqueTestEmail(`socket-${role}`),
      passwordHash: "not-a-real-password-hash",
      name: `Socket ${role}`,
      role,
    },
    select: { id: true, role: true },
  });
  createdUserIds.add(user.id);
  return user;
}

async function createActualMatch({
  status = "live",
  inningsStatus = "in_progress",
} = {}) {
  const match = await prisma.cricketMatch.create({
    data: {
      sideAName: `Socket A ${randomUUID()}`,
      sideBName: "Socket B",
      demoFeedId: null,
      status,
      ...(status === "completed" ? { completedAt: new Date() } : {}),
    },
    select: { id: true },
  });
  createdMatchIds.add(match.id);
  const innings = await prisma.innings.create({
    data: {
      matchId: match.id,
      inningsNo: 1,
      battingSide: "side_a",
      status: inningsStatus,
      ...(inningsStatus === "completed" ? { completedAt: new Date() } : {}),
    },
    select: { id: true },
  });
  createdInningsIds.add(innings.id);
  return { matchId: match.id, inningsId: innings.id };
}

function makeClient({
  matchId,
  since = 0,
  commentarySince = 0,
  token = createToken(fan.id),
  room,
  reconnect = false,
  onEvent,
} = {}) {
  const events = [];
  const feedErrors = [];
  const socket = createClient(address, {
    autoConnect: false,
    path: "/ws",
    transports: ["websocket"],
    reconnection: reconnect,
    reconnectionDelay: 25,
    reconnectionDelayMax: 25,
    auth: { token },
    query: {
      matchId,
      since: String(since),
      commentarySince: String(commentarySince),
      ...(room ? { room } : {}),
    },
  });
  const waiters = new Set();

  socket.on("feed:event", async (event, acknowledge) => {
    events.push(event);
    try {
      await onEvent?.(event);
      acknowledge?.({ type: event.type, seq: event.seq });
    } catch {
      acknowledge?.({ error: "test-client-apply-failed" });
    }
    for (const waiter of waiters) {
      if (waiter()) {
        waiters.delete(waiter);
      }
    }
  });
  socket.on("feed:error", (error) => {
    feedErrors.push(error);
    for (const waiter of waiters) {
      if (waiter()) {
        waiters.delete(waiter);
      }
    }
  });
  socket.on("disconnect", () => {
    for (const waiter of waiters) {
      if (waiter()) {
        waiters.delete(waiter);
      }
    }
  });
  clients.add(socket);

  function waitFor(predicate, timeoutMs = 4_000) {
    if (predicate()) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(check);
        reject(new Error("Timed out waiting for socket event"));
      }, timeoutMs);
      const check = () => {
        if (!predicate()) {
          return false;
        }
        clearTimeout(timer);
        resolve();
        return true;
      };
      waiters.add(check);
    });
  }

  const connected = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Socket connect timed out")), 4_000);
    socket.once("connect", () => {
      clearTimeout(timer);
      resolve();
    });
    socket.once("connect_error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });

  socket.connect();
  return {
    socket,
    events,
    feedErrors,
    waitFor,
    connected,
    close() {
      clients.delete(socket);
      socket.disconnect();
    },
  };
}

async function deliver(fixture, overrides = {}) {
  return recordDelivery({
    matchId: fixture.matchId,
    inningsId: fixture.inningsId,
    delivery: {
      deliveryKind: "legal",
      batterRuns: 0,
      extraRuns: 0,
      wickets: 0,
      ...overrides,
    },
  });
}

async function ensureTestDemoMatch() {
  const match = await ensureActiveDemoMatch();
  createdMatchIds.add(match.id);
  for (const innings of match.innings) {
    createdInningsIds.add(innings.id);
  }
  return match;
}

async function trackMatch(match) {
  createdMatchIds.add(match.id);
  for (const innings of match.innings ?? []) {
    createdInningsIds.add(innings.id);
  }
}

async function lockFeed() {
  await prisma.$queryRaw`
    SELECT "id" FROM "demo_feed_state" WHERE "id" = ${DEMO_FEED_ID} FOR UPDATE
  `;
}

beforeAll(async () => {
  assertLocalTestDatabase();
  oldJwtSecret = process.env.JWT_SECRET;
  oldFrontendOrigins = process.env.FRONTEND_ORIGINS;
  process.env.JWT_SECRET = JWT_SECRET;
  delete process.env.FRONTEND_ORIGINS;

  originalFeed = await prisma.demoFeedState.findUnique({
    where: { id: DEMO_FEED_ID },
  });
  if (!originalFeed) {
    throw new Error("Socket integration tests require the seeded demo feed");
  }
  const liveMatches = await prisma.cricketMatch.count({
    where: { demoFeedId: DEMO_FEED_ID, status: "live" },
  });
  if (originalFeed.currentMatchId !== null || liveMatches !== 0) {
    throw new Error(
      "Socket integration tests require an empty demo feed; no existing match was changed.",
    );
  }

  fan = await createUser();
  setupComplete = true;
  httpServer = createServer();
  socketServer = createSocketServer(httpServer, {
    client: prisma,
    logger: quietLogger,
    batchSize: 2,
    reconciliationIntervalMs: 100,
  });
  await new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(0, "127.0.0.1", resolve);
  });
  address = `http://127.0.0.1:${httpServer.address().port}`;
});

afterEach(() => {
  for (const client of clients) {
    client.disconnect();
  }
  clients.clear();
});

afterAll(async () => {
  try {
    if (socketServer) {
      await socketServer.close();
    }
    if (setupComplete) {
      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`
          SELECT "id" FROM "demo_feed_state"
          WHERE "id" = ${DEMO_FEED_ID}
          FOR UPDATE
        `;
        const feed = await tx.demoFeedState.findUnique({
          where: { id: DEMO_FEED_ID },
          select: { currentMatchId: true },
        });
        if (createdMatchIds.has(feed?.currentMatchId)) {
          await tx.demoFeedState.update({
            where: { id: DEMO_FEED_ID },
            data: { currentMatchId: null },
          });
        }
        if (createdMatchIds.size > 0) {
          await tx.ball.deleteMany({
            where: { matchId: { in: [...createdMatchIds] } },
          });
        }
        if (createdInningsIds.size > 0) {
          await tx.innings.deleteMany({
            where: { id: { in: [...createdInningsIds] } },
          });
        }
        if (createdMatchIds.size > 0) {
          await tx.cricketMatch.deleteMany({
            where: { id: { in: [...createdMatchIds] } },
          });
        }
        await tx.demoFeedState.update({
          where: { id: DEMO_FEED_ID },
          data: {
            lastSeq: originalFeed.lastSeq,
            lastCommentarySeq: originalFeed.lastCommentarySeq,
          },
        });
      });
      if (createdUserIds.size > 0) {
        await prisma.appUser.deleteMany({
          where: { id: { in: [...createdUserIds] } },
        });
      }
    }
  } finally {
    restoreEnvironmentVariable("JWT_SECRET", oldJwtSecret);
    restoreEnvironmentVariable("FRONTEND_ORIGINS", oldFrontendOrigins);
    await prisma.$disconnect();
  }
});

describe("Socket.IO authentication and authorization", () => {
  it("authenticates a valid JWT and uses the database user", async () => {
    const token = createToken(fan.id, { role: "forged-role" });
    const authenticated = await authenticateToken(token);
    expect(authenticated.user).toMatchObject({ id: fan.id, role: "fan" });
  });

  it.each([
    ["missing", null],
    ["invalid", "not.a.jwt"],
    ["expired", createToken(randomUUID(), {}, { expiresIn: -1 })],
    ["deleted-user", createToken(randomUUID())],
  ])("rejects a %s token", async (_caseName, token) => {
    const fixture = await createActualMatch();
    const client = makeClient({
      matchId: fixture.matchId,
      token,
    });
    await expect(client.connected).rejects.toBeDefined();
    client.close();
  });

  it("disconnects an authenticated socket when its user is deleted", async () => {
    const fixture = await createActualMatch();
    const client = makeClient({ matchId: fixture.matchId });
    await client.connected;
    try {
      await prisma.appUser.delete({ where: { id: fan.id } });
      await client.waitFor(() => !client.socket.connected);
      expect(client.feedErrors[0]?.code).toBe("AUTHENTICATION_REQUIRED");
    } finally {
      fan = await createUser();
    }
  });

  it("disconnects a socket when its JWT expires", async () => {
    const fixture = await createActualMatch();
    const client = makeClient({
      matchId: fixture.matchId,
      token: createToken(fan.id, {}, { expiresIn: "3s" }),
    });
    await client.connected;

    await client.waitFor(() =>
      client.feedErrors.some(({ code }) => code === "TOKEN_EXPIRED") &&
      !client.socket.connected,
      7_000,
    );
  }, 8_000);

  it("allows database-backed fans and admins to subscribe", async () => {
    const admin = await createUser("admin");
    const fixture = await createActualMatch();
    const clientsForRoles = [
      makeClient({ matchId: fixture.matchId, token: createToken(fan.id) }),
      makeClient({ matchId: fixture.matchId, token: createToken(admin.id) }),
    ];
    await Promise.all(clientsForRoles.map(({ connected }) => connected));
    expect(clientsForRoles.every(({ socket }) => socket.connected)).toBe(true);
    clientsForRoles.forEach(({ close }) => close());
  });

  it.each(["not-a-uuid", randomUUID()])(
    "rejects malformed and unknown actual match IDs",
    async (matchId) => {
      const client = makeClient({ matchId });
      await expect(client.connected).rejects.toBeDefined();
      client.close();
    },
  );

  it("allows subscriptions to completed actual matches", async () => {
    const fixture = await createActualMatch({
      status: "completed",
      inningsStatus: "completed",
    });
    const client = makeClient({ matchId: fixture.matchId });
    await client.connected;
    expect(client.socket.connected).toBe(true);
  });

  it("derives rooms from the validated channel, not a supplied room name", async () => {
    const subscribed = await createActualMatch();
    const unrelated = await createActualMatch();
    const client = makeClient({
      matchId: subscribed.matchId,
      room: "feed:demo",
    });
    await client.connected;

    await deliver(unrelated);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(client.events).toHaveLength(0);

    await deliver(subscribed);
    await client.waitFor(() => client.events.length === 1);
    expect(client.events[0].actualMatchId).toBe(subscribed.matchId);
  });
});

describe("Socket.IO delivery, replay, and recovery", () => {
  it("replays persisted actual-match balls in ascending order using match-local seq", async () => {
    const fixture = await createActualMatch();
    await deliver(fixture, { batterRuns: 1 });
    await deliver(fixture, { batterRuns: 2 });

    const client = makeClient({ matchId: fixture.matchId, since: 0 });
    await client.connected;
    await client.waitFor(() => client.events.length === 2);
    expect(client.events.map(({ type, seq, matchId, actualMatchId }) => ({
      type,
      seq,
      matchId,
      actualMatchId,
    }))).toEqual([
      { type: "ball", seq: 1, matchId: fixture.matchId, actualMatchId: fixture.matchId },
      { type: "ball", seq: 2, matchId: fixture.matchId, actualMatchId: fixture.matchId },
    ]);
  });

  it("supports empty replay and rejects future cursors", async () => {
    const fixture = await createActualMatch();
    const empty = makeClient({ matchId: fixture.matchId });
    await empty.connected;
    expect(empty.events).toHaveLength(0);

    const future = makeClient({
      matchId: fixture.matchId,
      since: 1,
      commentarySince: 1,
    });
    await expect(future.connected).rejects.toMatchObject({
      data: { code: "FUTURE_CURSOR" },
    });
    future.close();
  });

  it("uses bounded replay batches", async () => {
    const fixture = await createActualMatch();
    for (let index = 0; index < 5; index += 1) {
      await deliver(fixture, { batterRuns: index });
    }
    const client = makeClient({ matchId: fixture.matchId });
    await client.connected;
    await client.waitFor(() => client.events.length === 5);
    expect(client.events.map(({ seq }) => seq)).toEqual([1, 2, 3, 4, 5]);
  });

  it("broadcasts committed deliveries to multiple clients exactly once", async () => {
    const fixture = await createActualMatch();
    const clientsForMatch = [
      makeClient({ matchId: fixture.matchId }),
      makeClient({ matchId: fixture.matchId }),
    ];
    await Promise.all(clientsForMatch.map(({ connected }) => connected));

    const result = await deliver(fixture, { batterRuns: 3 });
    await Promise.all(
      clientsForMatch.map((client) =>
        client.waitFor(() => client.events.length === 1),
      ),
    );
    publishBall(result.ball);
    await new Promise((resolve) => setTimeout(resolve, 150));

    for (const client of clientsForMatch) {
      expect(client.events).toHaveLength(1);
      expect(client.events[0]).toMatchObject({
        type: "ball",
        seq: 1,
        matchId: fixture.matchId,
      });
    }
  });

  it("keeps concurrent post-commit broadcasts in sequence order", async () => {
    const fixture = await createActualMatch();
    const client = makeClient({ matchId: fixture.matchId });
    await client.connected;

    await Promise.all([
      deliver(fixture, { batterRuns: 1 }),
      deliver(fixture, { batterRuns: 2 }),
      deliver(fixture, { batterRuns: 3 }),
    ]);
    await client.waitFor(() => client.events.length === 3);
    expect(client.events.map(({ seq }) => seq)).toEqual([1, 2, 3]);
  });

  it("does not broadcast a delivery whose persistence transaction fails", async () => {
    const fixture = await createActualMatch();
    await prisma.ball.create({
      data: {
        matchId: fixture.matchId,
        inningsId: fixture.inningsId,
        matchSeq: 1n,
        deliveryKind: "legal",
        batterRuns: 0,
        extraRuns: 0,
        wickets: 0,
      },
    });
    const client = makeClient({ matchId: fixture.matchId });
    await client.connected;

    await expect(deliver(fixture, { batterRuns: 1 })).rejects.toMatchObject({
      code: "P2002",
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(client.events).toHaveLength(0);
    const match = await prisma.cricketMatch.findUnique({
      where: { id: fixture.matchId },
      select: { lastBallSeq: true },
    });
    expect(match.lastBallSeq).toBe(0n);
  });

  it("recovers a missed final event through high-watermark reconciliation", async () => {
    const fixture = await createActualMatch();
    const client = makeClient({ matchId: fixture.matchId });
    await client.connected;

    await prisma.$transaction(async (tx) => {
      await tx.ball.create({
        data: {
          matchId: fixture.matchId,
          inningsId: fixture.inningsId,
          matchSeq: 1n,
          deliveryKind: "legal",
          batterRuns: 2,
          extraRuns: 0,
          wickets: 0,
        },
      });
      await tx.innings.update({
        where: { id: fixture.inningsId },
        data: { runs: 2, legalBalls: 1 },
      });
      await tx.cricketMatch.update({
        where: { id: fixture.matchId },
        data: { lastBallSeq: 1n },
      });
    });

    await client.waitFor(() => client.events.length === 1);
    expect(client.events[0].seq).toBe(1);
  });

  it("catches a delivery committed during initial replay before handing off live events", async () => {
    const fixture = await createActualMatch();
    await deliver(fixture, { batterRuns: 1 });
    let lateDelivery;
    const client = makeClient({
      matchId: fixture.matchId,
      onEvent: async (event) => {
        if (event.seq === 1 && !lateDelivery) {
          lateDelivery = await deliver(fixture, { batterRuns: 2 });
        }
      },
    });
    await client.connected;
    await client.waitFor(() => client.events.length === 2);
    expect(client.events.map(({ seq }) => seq)).toEqual([1, 2]);
    expect(lateDelivery.ball.matchSeq).toBe(2);
  });

  it("recovers disconnected clients from their last applied cursor", async () => {
    const fixture = await createActualMatch();
    const first = await deliver(fixture);
    const client = makeClient({ matchId: fixture.matchId });
    await client.connected;
    await client.waitFor(() => client.events.length === 1);
    client.close();

    await deliver(fixture, { batterRuns: 1 });
    const reconnected = makeClient({
      matchId: fixture.matchId,
      since: first.ball.matchSeq,
    });
    await reconnected.connected;
    await reconnected.waitFor(() => reconnected.events.length === 1);
    expect(reconnected.events[0].seq).toBe(2);
  });

  it("replays commentary independently when its ball is already behind the ball cursor", async () => {
    const fixture = await createActualMatch();
    const result = await deliver(fixture, { batterRuns: 4 });
    const commentary = await prisma.ball.update({
      where: { id: result.ball.id },
      data: {
        commentary: "Persisted test commentary",
        commentaryStatus: "completed",
        commentarySeq: 1n,
      },
    });
    await prisma.cricketMatch.update({
      where: { id: fixture.matchId },
      data: { lastCommentarySeq: 1n },
    });

    const client = makeClient({
      matchId: fixture.matchId,
      since: 1,
      commentarySince: 0,
    });
    await client.connected;
    await client.waitFor(() => client.events.length === 1);
    expect(client.events[0]).toMatchObject({
      type: "commentary",
      seq: 1,
      ballId: result.ball.id,
      ballSeq: 1,
      commentary: "Persisted test commentary",
    });

    publishCommentary(commentary);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(client.events).toHaveLength(1);
  });

  it("fails clearly rather than skipping a gap in persisted commentary", async () => {
    const fixture = await createActualMatch();
    const first = await deliver(fixture);
    const second = await deliver(fixture);
    await prisma.ball.update({
      where: { id: second.ball.id },
      data: {
        commentary: "Sequence two only",
        commentaryStatus: "completed",
        commentarySeq: 2n,
      },
    });
    await prisma.cricketMatch.update({
      where: { id: fixture.matchId },
      data: { lastCommentarySeq: 2n },
    });
    const client = makeClient({
      matchId: fixture.matchId,
      since: second.ball.matchSeq,
      commentarySince: 0,
    });
    await client.connected;
    await client.waitFor(() => client.feedErrors.length > 0);
    expect(client.feedErrors[0].code).toBe("FEED_RECOVERY_FAILED");
    expect(first.ball.matchSeq).toBe(1);
    expect(client.events.some(({ type }) => type === "commentary")).toBe(false);
  });

  it("uses the permanent demo-feed cursor across match transitions", async () => {
    const firstMatch = await ensureTestDemoMatch();
    const feedBefore = await prisma.demoFeedState.findUnique({
      where: { id: DEMO_FEED_ID },
      select: { lastSeq: true, lastCommentarySeq: true },
    });
    const client = makeClient({
      matchId: "demo",
      since: Number(feedBefore.lastSeq),
      commentarySince: Number(feedBefore.lastCommentarySeq),
    });
    await client.connected;

    const firstInnings = firstMatch.innings.find(({ inningsNo }) => inningsNo === 1);
    await deliver(
      { matchId: firstMatch.id, inningsId: firstInnings.id },
      { batterRuns: 1 },
    );
    await client.waitFor(() => client.events.length === 1);
    const secondInnings = firstMatch.innings.find(({ inningsNo }) => inningsNo === 2);
    await prisma.innings.updateMany({
      where: { matchId: firstMatch.id },
      data: { status: "completed", completedAt: new Date() },
    });
    const transition = await transitionDemoMatch();
    await trackMatch(transition.completedMatch);
    await trackMatch(transition.newMatch);
    const nextFirstInnings = transition.newMatch.innings.find(
      ({ inningsNo }) => inningsNo === 1,
    );
    await deliver(
      { matchId: transition.newMatch.id, inningsId: nextFirstInnings.id },
      { batterRuns: 2 },
    );
    await client.waitFor(() => client.events.length === 2);

    expect(client.events.map(({ seq }) => seq)).toEqual([
      Number(feedBefore.lastSeq) + 1,
      Number(feedBefore.lastSeq) + 2,
    ]);
    expect(client.events.map(({ matchId, actualMatchId }) => ({
      matchId,
      actualMatchId,
    }))).toEqual([
      { matchId: "demo", actualMatchId: firstMatch.id },
      { matchId: "demo", actualMatchId: transition.newMatch.id },
    ]);
    expect(secondInnings).toBeDefined();
  });

  it("keeps a socket connected when JWT expiry exceeds the 32-bit setTimeout limit (F4)", async () => {
    const match = await createActualMatch();
    const longLivedToken = createToken(fan.id, {}, { expiresIn: "30d" });
    const client = makeClient({
      matchId: match.matchId,
      token: longLivedToken,
    });

    await client.connected;
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(client.socket.connected).toBe(true);
    expect(client.feedErrors).toEqual([]);
  });
});
