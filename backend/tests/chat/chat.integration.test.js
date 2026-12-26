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
import { sendChatMessage } from "../../src/modules/chat/chat.service.js";
import { recordDelivery } from "../../src/modules/matches/delivery.service.js";
import { savePrediction } from "../../src/modules/predictions/prediction.service.js";
import {
  createSocketServer,
  publishChatMessage,
} from "../../src/modules/realtime/socket.server.js";
import {
  assertLocalTestDatabase,
  restoreEnvironmentVariable,
  uniqueTestEmail,
} from "../auth/test-support.js";

const DEMO_FEED_ID = "demo";
const JWT_SECRET = `chat-integration-${randomUUID()}`;
const createdUserIds = new Set();
const createdMatchIds = new Set();
const createdInningsIds = new Set();
const clients = new Set();
const quietLogger = { error: jest.fn() };

let oldJwtSecret;
let oldFrontendOrigins;
let oldGeminiApiKey;
let oldGeminiModel;
let originalFetch;
let originalFeed;
let httpServer;
let socketServer;
let socketAddress;
let fanA;
let fanB;
let admin;

function tokenFor(user) {
  return jwt.sign({}, JWT_SECRET, {
    subject: user.id,
    expiresIn: "1h",
  });
}

function geminiDecision(allowed) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      candidates: [
        {
          finishReason: "STOP",
          content: {
            parts: [{ text: JSON.stringify({ allowed }) }],
          },
        },
      ],
    }),
  };
}

async function createUser(name, role = "fan") {
  const user = await prisma.appUser.create({
    data: {
      email: uniqueTestEmail(`chat-${name}`),
      passwordHash: "not-a-real-password-hash",
      name,
      role,
    },
    select: { id: true, name: true, email: true, role: true },
  });
  createdUserIds.add(user.id);
  return user;
}

async function createMatch({ status = "live", demoFeedId = null } = {}) {
  const match = await prisma.cricketMatch.create({
    data: {
      sideAName: `Chat A ${randomUUID()}`,
      sideBName: "Chat B",
      demoFeedId,
      status,
      ...(status === "completed" ? { completedAt: new Date() } : {}),
    },
    select: { id: true, demoFeedId: true, status: true },
  });
  createdMatchIds.add(match.id);
  return match;
}

async function createMatchWithInnings({ status = "live", demoFeedId = null } = {}) {
  const match = await createMatch({ status, demoFeedId });
  const innings = await prisma.innings.create({
    data: {
      matchId: match.id,
      inningsNo: 1,
      battingSide: "side_a",
    },
    select: { id: true },
  });
  createdInningsIds.add(innings.id);
  return { match, innings };
}

function connectSocket({
  matchId,
  since = 0,
  commentarySince = 0,
  token = tokenFor(fanA),
}) {
  const chatEvents = [];
  const feedEvents = [];
  const feedErrors = [];
  const socket = createClient(socketAddress, {
    autoConnect: false,
    path: "/ws",
    transports: ["websocket"],
    reconnection: false,
    auth: { token },
    query: {
      matchId,
      since: String(since),
      commentarySince: String(commentarySince),
    },
  });
  socket.on("chat:message", (payload) => chatEvents.push(payload));
  socket.on("feed:error", (err) => feedErrors.push(err));
  socket.on("feed:event", (event, acknowledge) => {
    feedEvents.push(event);
    acknowledge?.({ type: event.type, seq: event.seq });
  });
  clients.add(socket);

  return new Promise((resolve, reject) => {
    const onError = (error) => {
      socket.off("connect", onConnect);
      reject(error);
    };
    const onConnect = () => {
      socket.off("connect_error", onError);
      resolve({ socket, chatEvents, feedEvents, feedErrors });
    };
    socket.once("connect_error", onError);
    socket.once("connect", onConnect);
    socket.connect();
  });
}

async function waitFor(predicate, timeoutMs = 2_000, describeFailure) {
  const startedAt = Date.now();
  while (!(await predicate())) {
    if (Date.now() - startedAt > timeoutMs) {
      const detail = describeFailure ? `: ${describeFailure()}` : "";
      throw new Error(`Timed out waiting for condition${detail}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function wait(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

beforeAll(async () => {
  assertLocalTestDatabase();

  oldJwtSecret = process.env.JWT_SECRET;
  oldFrontendOrigins = process.env.FRONTEND_ORIGINS;
  oldGeminiApiKey = process.env.GEMINI_API_KEY;
  oldGeminiModel = process.env.GEMINI_MODEL;
  originalFetch = globalThis.fetch;

  process.env.JWT_SECRET = JWT_SECRET;
  process.env.FRONTEND_ORIGINS = "http://localhost:5173";
  process.env.GEMINI_API_KEY = "chat-test-api-key";
  delete process.env.GEMINI_MODEL;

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
    throw new Error(
      "Chat integration tests require an empty demo feed; existing data was not modified.",
    );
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

  fanA = await createUser("Fan A", "fan");
  fanB = await createUser("Fan B", "fan");
  admin = await createUser("Admin User", "admin");
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  process.env.GEMINI_API_KEY = "chat-test-api-key";
  quietLogger.error.mockClear();

  for (const socket of clients) {
    socket.disconnect();
  }
  clients.clear();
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

    if (createdMatchIds.size > 0) {
      await prisma.chatMessage.deleteMany({
        where: { matchId: { in: [...createdMatchIds] } },
      });
    }
    if (createdUserIds.size > 0) {
      await prisma.chatMessage.deleteMany({
        where: { userId: { in: [...createdUserIds] } },
      });
    }
    if (createdInningsIds.size > 0) {
      await prisma.prediction.deleteMany({
        where: { inningsId: { in: [...createdInningsIds] } },
      });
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
    restoreEnvironmentVariable("FRONTEND_ORIGINS", oldFrontendOrigins);
    restoreEnvironmentVariable("GEMINI_API_KEY", oldGeminiApiKey);
    restoreEnvironmentVariable("GEMINI_MODEL", oldGeminiModel);
    await prisma.$disconnect();
  }
});

describe("Fan chat API and validation", () => {
  it("enforces authentication and role checks", async () => {
    const match = await createMatch();
    const deletedUser = await createUser("Deleted Fan", "fan");
    const deletedToken = tokenFor(deletedUser);
    await prisma.appUser.delete({ where: { id: deletedUser.id } });
    createdUserIds.delete(deletedUser.id);

    globalThis.fetch = jest.fn(async () => geminiDecision(true));

    await request(app)
      .post(`/api/matches/${match.id}/chat`)
      .send({ text: "hello" })
      .expect(401);

    await request(app)
      .get(`/api/matches/${match.id}/chat`)
      .expect(401);

    await request(app)
      .post(`/api/matches/${match.id}/chat`)
      .set("Authorization", `Bearer ${deletedToken}`)
      .send({ text: "hello" })
      .expect(401);

    await request(app)
      .post(`/api/matches/${match.id}/chat`)
      .set("Authorization", `Bearer ${tokenFor(admin)}`)
      .send({ text: "hello" })
      .expect(403);

    await request(app)
      .get(`/api/matches/${match.id}/chat`)
      .set("Authorization", `Bearer ${tokenFor(admin)}`)
      .expect(200)
      .expect(({ body }) => {
        expect(body).toEqual({ messages: [] });
      });

    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("validates match IDs, missing matches, completed matches, and non-current demo matches", async () => {
    const completed = await createMatch({ status: "completed" });
    const oldDemo = await createMatch({
      status: "completed",
      demoFeedId: DEMO_FEED_ID,
    });
    const currentDemo = await createMatch({
      status: "live",
      demoFeedId: DEMO_FEED_ID,
    });
    await prisma.demoFeedState.update({
      where: { id: DEMO_FEED_ID },
      data: { currentMatchId: currentDemo.id },
    });

    globalThis.fetch = jest.fn(async () => geminiDecision(true));
    const auth = `Bearer ${tokenFor(fanA)}`;

    try {
      await request(app)
        .post("/api/matches/demo/chat")
        .set("Authorization", auth)
        .send({ text: "hello" })
        .expect(400);

      await request(app)
        .get("/api/matches/demo/chat")
        .set("Authorization", auth)
        .expect(400);

      await request(app)
        .post("/api/matches/not-a-uuid/chat")
        .set("Authorization", auth)
        .send({ text: "hello" })
        .expect(400);

      const missingId = randomUUID();
      await request(app)
        .post(`/api/matches/${missingId}/chat`)
        .set("Authorization", auth)
        .send({ text: "hello" })
        .expect(404);

      await request(app)
        .get(`/api/matches/${missingId}/chat`)
        .set("Authorization", auth)
        .expect(404);

      await request(app)
        .post(`/api/matches/${completed.id}/chat`)
        .set("Authorization", auth)
        .send({ text: "hello" })
        .expect(409);

      await request(app)
        .post(`/api/matches/${oldDemo.id}/chat`)
        .set("Authorization", auth)
        .send({ text: "hello" })
        .expect(409);

      await request(app)
        .get(`/api/matches/${completed.id}/chat`)
        .set("Authorization", auth)
        .expect(200)
        .expect(({ body }) => {
          expect(body).toEqual({ messages: [] });
        });

      expect(globalThis.fetch).not.toHaveBeenCalled();
    } finally {
      await prisma.demoFeedState.update({
        where: { id: DEMO_FEED_ID },
        data: { currentMatchId: null },
      });
      await prisma.cricketMatch.update({
        where: { id: currentDemo.id },
        data: { status: "completed", completedAt: new Date() },
      });
    }
  });

  it("validates message text rules and stores plain text without sensitive fields", async () => {
    const match = await createMatch();
    const user = await createUser("Validator Fan", "fan");
    const auth = `Bearer ${tokenFor(user)}`;
    globalThis.fetch = jest.fn(async () => geminiDecision(true));

    for (const badBody of [
      {},
      { text: 123 },
      { text: null },
      { text: "" },
      { text: "   \n\t  " },
      { text: "hello\0world" },
      { text: "a".repeat(501) },
    ]) {
      await request(app)
        .post(`/api/matches/${match.id}/chat`)
        .set("Authorization", auth)
        .send(badBody)
        .expect(400);
    }
    expect(globalThis.fetch).not.toHaveBeenCalled();

    const maxText = `<script>alert(1)</script> ${"x".repeat(474)}`;
    expect(maxText.length).toBe(500);

    const response = await request(app)
      .post(`/api/matches/${match.id}/chat`)
      .set("Authorization", auth)
      .send({ text: `  ${maxText}  ` })
      .expect(201);

    expect(response.body.message).toMatchObject({
      matchId: match.id,
      userId: user.id,
      userName: user.name,
      text: maxText,
    });
    expect(response.body.message.id).toBeDefined();
    expect(response.body.message.createdAt).toBeDefined();
    expect(response.body.message.email).toBeUndefined();
    expect(response.body.message.passwordHash).toBeUndefined();
    expect(response.body.message.user).toBeUndefined();

    const stored = await prisma.chatMessage.findUnique({
      where: { id: response.body.message.id },
    });
    expect(stored.text).toBe(maxText);
  });

  it("rejects abusive messages with 422 and fails closed with explicit 503", async () => {
    const match = await createMatch();
    const user = await createUser("Moderation Fan", "fan");
    const auth = `Bearer ${tokenFor(user)}`;
    const subscriber = await connectSocket({ matchId: match.id, token: tokenFor(fanB) });

    globalThis.fetch = jest.fn(async () => geminiDecision(false));
    const abusive = await request(app)
      .post(`/api/matches/${match.id}/chat`)
      .set("Authorization", auth)
      .send({ text: "abusive message" })
      .expect(422);
    expect(abusive.body.success).toBe(false);

    delete process.env.GEMINI_API_KEY;
    const unavailable = await request(app)
      .post(`/api/matches/${match.id}/chat`)
      .set("Authorization", auth)
      .send({ text: "good message during outage" })
      .expect(503);
    expect(unavailable.body).toEqual({
      success: false,
      message: "Moderation service unavailable",
    });

    await wait(80);
    const persisted = await prisma.chatMessage.findMany({
      where: { matchId: match.id },
    });
    expect(persisted).toHaveLength(0);
    expect(subscriber.chatEvents).toHaveLength(0);
  });
});

describe("Rate limiting and concurrency", () => {
  it("enforces 5 messages per rolling 10s across matches, isolates users, and skips moderation on pre-check", async () => {
    const matchA = await createMatch();
    const matchB = await createMatch();
    const user1 = await createUser("Rate User 1", "fan");
    const user2 = await createUser("Rate User 2", "fan");
    const moderateText = jest.fn(async () => ({ allowed: true }));

    const sent = [];
    for (let i = 0; i < 3; i += 1) {
      sent.push(
        await sendChatMessage(
          { matchId: matchA.id, userId: user1.id, text: `A-${i}` },
          { moderateText },
        ),
      );
    }
    for (let i = 0; i < 2; i += 1) {
      sent.push(
        await sendChatMessage(
          { matchId: matchB.id, userId: user1.id, text: `B-${i}` },
          { moderateText },
        ),
      );
    }
    expect(moderateText).toHaveBeenCalledTimes(5);

    await expect(
      sendChatMessage(
        { matchId: matchB.id, userId: user1.id, text: "over-limit" },
        { moderateText },
      ),
    ).rejects.toMatchObject({ statusCode: 429 });
    expect(moderateText).toHaveBeenCalledTimes(5);

    await expect(
      sendChatMessage(
        { matchId: matchA.id, userId: user2.id, text: "other user ok" },
        { moderateText },
      ),
    ).resolves.toMatchObject({ userId: user2.id });

    // Age one persisted message beyond the 10-second rolling window.
    await prisma.chatMessage.update({
      where: { id: sent[0].id },
      data: { createdAt: new Date(Date.now() - 10_500) },
    });

    await expect(
      sendChatMessage(
        { matchId: matchB.id, userId: user1.id, text: "window-expired-ok" },
        { moderateText },
      ),
    ).resolves.toMatchObject({ text: "window-expired-ok" });
  });

  it("allows exactly 5 messages across 12 concurrent requests and multiple sockets for one user", async () => {
    const match = await createMatch();
    const user = await createUser("Concurrent Fan", "fan");
    const token = tokenFor(user);
    const socket1 = await connectSocket({ matchId: match.id, token });
    const socket2 = await connectSocket({ matchId: match.id, token });
    const moderateText = jest.fn(async () => ({ allowed: true }));

    const results = await Promise.allSettled(
      Array.from({ length: 12 }, (_, index) =>
        sendChatMessage(
          { matchId: match.id, userId: user.id, text: `burst-${index}` },
          { moderateText },
        ),
      ),
    );

    const fulfilled = results.filter((item) => item.status === "fulfilled");
    const rejected = results.filter((item) => item.status === "rejected");

    expect(fulfilled).toHaveLength(5);
    expect(rejected).toHaveLength(7);
    for (const item of rejected) {
      expect(item.reason.statusCode).toBe(429);
    }

    const stored = await prisma.chatMessage.findMany({
      where: { matchId: match.id, userId: user.id },
    });
    expect(stored).toHaveLength(5);

    await waitFor(
      () => socket1.chatEvents.length === 5 && socket2.chatEvents.length === 5,
    );
    expect(new Set(socket1.chatEvents.map((e) => e.id)).size).toBe(5);
    expect(new Set(socket2.chatEvents.map((e) => e.id)).size).toBe(5);
  });

  it("does not deadlock when chat and a new prediction run concurrently for the same user and demo match", async () => {
    const { match: demoMatch, innings: demoInnings } = await createMatchWithInnings({
      demoFeedId: DEMO_FEED_ID,
    });
    await prisma.demoFeedState.update({
      where: { id: DEMO_FEED_ID },
      data: { currentMatchId: demoMatch.id },
    });

    const user = await createUser("Deadlock Check Fan", "fan");
    const moderateText = jest.fn(async () => ({ allowed: true }));

    let releasePrediction;
    let signalPredictionLocked;
    const predictionLocked = new Promise((resolve) => {
      signalPredictionLocked = resolve;
    });
    const allowPredictionInsert = new Promise((resolve) => {
      releasePrediction = resolve;
    });

    try {
      // Hold the exact row locks taken by M4 savePredictionInTransaction before
      // its INSERT INTO prediction triggers the implicit FK KEY SHARE lock on app_user.
      const predictionTx = prisma.$transaction(async (tx) => {
        await tx.$queryRaw`
          SELECT "id" FROM "demo_feed_state" WHERE "id" = ${DEMO_FEED_ID} FOR UPDATE
        `;
        await tx.$queryRaw`
          SELECT "id" FROM "cricket_match" WHERE "id" = ${demoMatch.id}::uuid FOR UPDATE
        `;
        await tx.$queryRaw`
          SELECT "id" FROM "innings" WHERE "id" = ${demoInnings.id}::uuid FOR UPDATE
        `;
        signalPredictionLocked();
        await allowPredictionInsert;

        // Implicit FK check on prediction.user_id -> app_user(id) takes FOR KEY SHARE.
        return tx.prediction.create({
          data: {
            userId: user.id,
            inningsId: demoInnings.id,
            overNo: 1,
            bucket: "bucket6_10",
          },
          select: { id: true, userId: true, inningsId: true, overNo: true },
        });
      });

      await predictionLocked;

      const chatPromise = sendChatMessage(
        { matchId: demoMatch.id, userId: user.id, text: "Concurrent with prediction!" },
        { moderateText },
      );

      // Deterministically wait until the chat transaction is waiting on a row lock
      // while already holding its app_user lock.
      await waitFor(async () => {
        const waitingRows = await prisma.$queryRaw`
          SELECT COUNT(*)::int AS "count"
          FROM pg_stat_activity
          WHERE datname = current_database()
            AND state = 'active'
            AND wait_event_type = 'Lock'
            AND query LIKE '%demo_feed_state%'
        `;
        return (waitingRows[0]?.count ?? 0) > 0;
      }, 3_000);

      releasePrediction();

      const [prediction, message] = await Promise.all([predictionTx, chatPromise]);
      expect(prediction).toMatchObject({
        userId: user.id,
        inningsId: demoInnings.id,
        overNo: 1,
      });
      expect(message).toMatchObject({
        matchId: demoMatch.id,
        userId: user.id,
        text: "Concurrent with prediction!",
      });

      // Verify concurrent savePrediction + 6 chat sends still enforce the 5/10s cap.
      const { match: liveMatch } = await createMatchWithInnings();
      const mixResults = await Promise.allSettled([
        savePrediction({
          matchId: liveMatch.id,
          userId: user.id,
          inningsNo: 1,
          overNo: 1,
          bucket: "0-5",
        }),
        ...Array.from({ length: 6 }, (_, i) =>
          sendChatMessage(
            { matchId: liveMatch.id, userId: user.id, text: `mix-${i}` },
            { moderateText },
          ),
        ),
      ]);

      expect(mixResults[0].status).toBe("fulfilled");
      const chatResults = mixResults.slice(1);
      expect(chatResults.filter((r) => r.status === "fulfilled")).toHaveLength(4);
      expect(chatResults.filter((r) => r.status === "rejected")).toHaveLength(2);
      for (const rejected of chatResults.filter((r) => r.status === "rejected")) {
        expect(rejected.reason.statusCode).toBe(429);
      }

      const totalUserMessages = await prisma.chatMessage.count({
        where: { userId: user.id },
      });
      expect(totalUserMessages).toBe(5);
    } finally {
      releasePrediction?.();
      await prisma.demoFeedState.update({
        where: { id: DEMO_FEED_ID },
        data: { currentMatchId: null },
      });
      await prisma.cricketMatch.update({
        where: { id: demoMatch.id },
        data: { status: "completed", completedAt: new Date() },
      });
    }
  });
});

describe("Persistence, publish guarantees, and Socket.IO isolation", () => {
  it("never broadcasts on database failure and still returns success if post-commit publish fails", async () => {
    const match = await createMatch();
    const user = await createUser("Guarantee Fan", "fan");
    const moderateText = jest.fn(async () => ({ allowed: true }));
    const publishChat = jest.fn();

    const failingClient = {
      cricketMatch: prisma.cricketMatch,
      demoFeedState: prisma.demoFeedState,
      $queryRaw: prisma.$queryRaw.bind(prisma),
      $transaction: jest.fn(async () => {
        throw new Error("simulated db failure");
      }),
    };

    await expect(
      sendChatMessage(
        { matchId: match.id, userId: user.id, text: "should not publish" },
        { client: failingClient, moderateText, publishChat },
      ),
    ).rejects.toThrow("simulated db failure");
    expect(publishChat).not.toHaveBeenCalled();

    const failingPublisher = jest.fn(() => {
      throw new Error("socket publish boom");
    });
    const logger = { error: jest.fn() };
    const saved = await sendChatMessage(
      { matchId: match.id, userId: user.id, text: "persisted despite publish error" },
      { moderateText, publishChat: failingPublisher, logger },
    );

    expect(failingPublisher).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledTimes(1);
    const dbRow = await prisma.chatMessage.findUnique({
      where: { id: saved.id },
    });
    expect(dbRow).not.toBeNull();
    expect(dbRow.text).toBe("persisted despite publish error");
  });

  it("delivers chat to match room and demo feed without duplicates or interfering with M3 cursors", async () => {
    const { match: otherMatch } = await createMatchWithInnings();
    const { match: demoMatch, innings: demoInnings } = await createMatchWithInnings({
      demoFeedId: DEMO_FEED_ID,
    });
    await prisma.demoFeedState.update({
      where: { id: DEMO_FEED_ID },
      data: { currentMatchId: demoMatch.id },
    });

    try {
      const initialDemoBallSeq = Number(originalFeed.lastSeq);
      const initialDemoCommentarySeq = Number(originalFeed.lastCommentarySeq);
      const demoSocket = await connectSocket({
        matchId: DEMO_FEED_ID,
        since: initialDemoBallSeq,
        commentarySince: initialDemoCommentarySeq,
        token: tokenFor(fanA),
      });
      const matchSocket = await connectSocket({
        matchId: demoMatch.id,
        since: 0,
        commentarySince: 0,
        token: tokenFor(fanB),
      });
      const otherSocket = await connectSocket({
        matchId: otherMatch.id,
        since: 0,
        commentarySince: 0,
        token: tokenFor(admin),
      });

      await recordDelivery({
        matchId: demoMatch.id,
        inningsId: demoInnings.id,
        delivery: {
          deliveryKind: "legal",
          batterRuns: 4,
          extraRuns: 0,
          wickets: 0,
        },
      });
      // M3 publishBall notifies feed:demo for demo matches (actual-match room
      // subscribers catch up via feed:sync / reconciliation).
      await waitFor(
        () => demoSocket.feedEvents.length === 1,
        2_000,
        () =>
          JSON.stringify({
            demoLen: demoSocket.feedEvents.length,
            demoErrors: demoSocket.feedErrors,
            initialDemoBallSeq,
          }),
      );

      const user = await createUser("Realtime Fan", "fan");
      const message = await sendChatMessage(
        { matchId: demoMatch.id, userId: user.id, text: "Huge four!" },
        { moderateText: async () => ({ allowed: true }), publishChat: publishChatMessage },
      );

      await waitFor(
        () =>
          demoSocket.chatEvents.length === 1 &&
          matchSocket.chatEvents.length === 1,
      );
      await wait(80);

      expect(demoSocket.chatEvents).toHaveLength(1);
      expect(matchSocket.chatEvents).toHaveLength(1);
      expect(otherSocket.chatEvents).toHaveLength(0);

      expect(demoSocket.chatEvents[0]).toEqual({
        type: "chat",
        id: message.id,
        matchId: demoMatch.id,
        userId: user.id,
        userName: user.name,
        text: "Huge four!",
        createdAt: message.createdAt.toISOString(),
        demoFeedId: DEMO_FEED_ID,
      });
      expect(matchSocket.chatEvents[0]).toEqual(demoSocket.chatEvents[0]);

      // Verify ball/commentary sequence counters and feed events are untouched.
      const feedAfter = await prisma.demoFeedState.findUnique({
        where: { id: DEMO_FEED_ID },
      });
      const matchAfter = await prisma.cricketMatch.findUnique({
        where: { id: demoMatch.id },
      });
      expect(feedAfter.lastSeq).toBe(originalFeed.lastSeq + 1n);
      expect(feedAfter.lastCommentarySeq).toBe(originalFeed.lastCommentarySeq);
      expect(matchAfter.lastBallSeq).toBe(1n);
      expect(matchAfter.lastCommentarySeq).toBe(0n);
      expect(demoSocket.feedEvents).toHaveLength(1);

      // Disconnect, record a ball and send a chat, then reconnect and verify replay.
      demoSocket.socket.disconnect();
      await wait(40);

      await recordDelivery({
        matchId: demoMatch.id,
        inningsId: demoInnings.id,
        delivery: {
          deliveryKind: "legal",
          batterRuns: 1,
          extraRuns: 0,
          wickets: 0,
        },
      });
      await sendChatMessage(
        { matchId: demoMatch.id, userId: user.id, text: "Nice single" },
        { moderateText: async () => ({ allowed: true }), publishChat: publishChatMessage },
      );

      const reconnected = await connectSocket({
        matchId: DEMO_FEED_ID,
        since: initialDemoBallSeq + 1,
        commentarySince: initialDemoCommentarySeq,
        token: tokenFor(fanA),
      });
      await waitFor(() => reconnected.feedEvents.length === 1);
      expect(reconnected.feedEvents[0].type).toBe("ball");
      expect(reconnected.feedEvents[0].seq).toBe(initialDemoBallSeq + 2);
      expect(reconnected.chatEvents).toHaveLength(0);
    } finally {
      await prisma.demoFeedState.update({
        where: { id: DEMO_FEED_ID },
        data: { currentMatchId: null },
      });
      await prisma.cricketMatch.update({
        where: { id: demoMatch.id },
        data: { status: "completed", completedAt: new Date() },
      });
    }
  });
});

describe("Chat history endpoint", () => {
  it("returns latest N messages chronologically, validates limits, and preserves completed history", async () => {
    const match = await createMatch();
    const user = await createUser("History Fan", "fan");
    const auth = `Bearer ${tokenFor(user)}`;

    const baseTime = Date.now() - 60_000;
    await prisma.chatMessage.createMany({
      data: Array.from({ length: 55 }, (_, i) => ({
        matchId: match.id,
        userId: user.id,
        text: `msg-${i + 1}`,
        createdAt: new Date(baseTime + i * 1_000),
      })),
    });

    const defaultRes = await request(app)
      .get(`/api/matches/${match.id}/chat`)
      .set("Authorization", auth)
      .expect(200);
    expect(defaultRes.body.messages).toHaveLength(50);
    expect(defaultRes.body.messages[0].text).toBe("msg-6");
    expect(defaultRes.body.messages[49].text).toBe("msg-55");
    expect(defaultRes.body.messages[0].userName).toBe(user.name);
    expect(defaultRes.body.messages[0].email).toBeUndefined();
    expect(defaultRes.body.messages[0].passwordHash).toBeUndefined();

    const limitedRes = await request(app)
      .get(`/api/matches/${match.id}/chat?limit=3`)
      .set("Authorization", auth)
      .expect(200);
    expect(limitedRes.body.messages.map((m) => m.text)).toEqual([
      "msg-53",
      "msg-54",
      "msg-55",
    ]);

    for (const badLimit of ["0", "-1", "101", "abc", "1.5"]) {
      await request(app)
        .get(`/api/matches/${match.id}/chat?limit=${badLimit}`)
        .set("Authorization", auth)
        .expect(400);
    }

    await prisma.cricketMatch.update({
      where: { id: match.id },
      data: { status: "completed", completedAt: new Date() },
    });

    const completedRes = await request(app)
      .get(`/api/matches/${match.id}/chat?limit=2`)
      .set("Authorization", `Bearer ${tokenFor(admin)}`)
      .expect(200);
    expect(completedRes.body.messages.map((m) => m.text)).toEqual([
      "msg-54",
      "msg-55",
    ]);
  });
});
