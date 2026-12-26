import { Server } from "socket.io";
import { isAllowedFrontendOrigin, getFrontendOrigins } from "../../config/cors.js";
import prisma from "../../config/database.js";
import { authenticateToken } from "../auth/auth.service.js";

const DEMO_FEED_ID = "demo";
const SOCKET_PATH = "/ws";
const EVENT_NAME = "feed:event";
const SYNC_EVENT = "feed:sync";
const RECONCILIATION_INTERVAL_MS = 5_000;
const CLIENT_ACK_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const USER_ROLES = new Set(["fan", "admin"]);
const activeSubscribers = new Set();
let activeGateway = null;

function createError(message, code = "FEED_RECOVERY_FAILED") {
  return Object.assign(new Error(message), { code });
}

function parseHandshakeValue(value, name) {
  if (typeof value !== "string" || value.length === 0) {
    throw createError(`${name} is required`, "INVALID_HANDSHAKE");
  }
  return value;
}

function parseCursor(value, name) {
  const text = parseHandshakeValue(value, name);
  if (!/^(0|[1-9]\d*)$/.test(text)) {
    throw createError(`${name} must be a non-negative safe integer`, "INVALID_CURSOR");
  }
  const cursor = Number(text);
  if (!Number.isSafeInteger(cursor) || cursor < 0) {
    throw createError(`${name} must be a non-negative safe integer`, "INVALID_CURSOR");
  }
  return cursor;
}

function parseChannel(query) {
  const matchId = parseHandshakeValue(query.matchId, "matchId");
  if (matchId === DEMO_FEED_ID) {
    return {
      id: DEMO_FEED_ID,
      matchId: DEMO_FEED_ID,
      room: "feed:demo",
      demo: true,
    };
  }
  if (!UUID_PATTERN.test(matchId)) {
    throw createError("matchId must be demo or a valid match UUID", "INVALID_MATCH");
  }
  const normalizedMatchId = matchId.toLowerCase();
  return {
    id: normalizedMatchId,
    matchId: normalizedMatchId,
    room: `match:${normalizedMatchId}`,
    demo: false,
  };
}

function toSafeNumber(value, name) {
  if (
    typeof value !== "bigint" ||
    value < 0n ||
    value > BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    throw createError(`${name} is outside the safe integer range`);
  }
  return Number(value);
}

function sequenceField(channel, type) {
  if (type === "ball") {
    return channel.demo ? "demoFeedSeq" : "matchSeq";
  }
  return "commentarySeq";
}

async function readHighWater(channel, client) {
  if (channel.demo) {
    const feed = await client.demoFeedState.findUnique({
      where: { id: DEMO_FEED_ID },
      select: { lastSeq: true, lastCommentarySeq: true },
    });
    if (!feed) {
      throw createError("Demo feed state is unavailable", "INVALID_MATCH");
    }
    return {
      ball: toSafeNumber(feed.lastSeq, "Demo-feed ball sequence"),
      commentary: toSafeNumber(
        feed.lastCommentarySeq,
        "Demo-feed commentary sequence",
      ),
    };
  }

  const match = await client.cricketMatch.findUnique({
    where: { id: channel.matchId },
    select: { lastBallSeq: true, lastCommentarySeq: true },
  });
  if (!match) {
    throw createError("Match not found", "INVALID_MATCH");
  }
  return {
    ball: toSafeNumber(match.lastBallSeq, "Match-local ball sequence"),
    commentary: toSafeNumber(
      match.lastCommentarySeq,
      "Match-local commentary sequence",
    ),
  };
}

function replayWhere(channel, type, cursor, highWater) {
  const field = sequenceField(channel, type);
  const sequence = { gt: BigInt(cursor), lte: BigInt(highWater) };
  return channel.demo
    ? { demoFeedId: DEMO_FEED_ID, [field]: sequence }
    : { matchId: channel.matchId, [field]: sequence };
}

async function readReplayBatch(channel, type, cursor, highWater, limit, client) {
  const field = sequenceField(channel, type);
  const where = replayWhere(channel, type, cursor, highWater);
  const rows = await client.ball.findMany({
    where:
      type === "commentary"
        ? { ...where, commentarySeq: { ...where.commentarySeq, not: null } }
        : where,
    orderBy: { [field]: "asc" },
    take: limit,
    select: {
      id: true,
      matchId: true,
      inningsId: true,
      matchSeq: true,
      demoFeedId: true,
      demoFeedSeq: true,
      strikerPlayerId: true,
      nonStrikerPlayerId: true,
      bowlerPlayerId: true,
      deliveryKind: true,
      batterRuns: true,
      extraRuns: true,
      wickets: true,
      deliveredAt: true,
      commentary: true,
      commentaryStatus: true,
      commentarySeq: true,
    },
  });
  return rows;
}

function createBallEvent(channel, ball) {
  const seq = toSafeNumber(
    channel.demo ? ball.demoFeedSeq : ball.matchSeq,
    "Ball sequence",
  );
  return {
    type: "ball",
    seq,
    matchId: channel.matchId,
    actualMatchId: ball.matchId,
    ball: {
      ...ball,
      matchSeq: toSafeNumber(ball.matchSeq, "Match-local ball sequence"),
      demoFeedSeq:
        ball.demoFeedSeq === null
          ? null
          : toSafeNumber(ball.demoFeedSeq, "Demo-feed ball sequence"),
      commentarySeq:
        ball.commentarySeq === null
          ? null
          : toSafeNumber(ball.commentarySeq, "Commentary sequence"),
    },
  };
}

function createCommentaryEvent(channel, ball) {
  const ballSeq = toSafeNumber(
    channel.demo ? ball.demoFeedSeq : ball.matchSeq,
    "Associated ball sequence",
  );
  return {
    type: "commentary",
    seq: toSafeNumber(ball.commentarySeq, "Commentary sequence"),
    matchId: channel.matchId,
    actualMatchId: ball.matchId,
    ballId: ball.id,
    ballSeq,
    commentary: ball.commentary,
    commentaryStatus: ball.commentaryStatus,
    deliveredAt: ball.deliveredAt,
  };
}

function createEvent(channel, type, ball) {
  return type === "ball"
    ? createBallEvent(channel, ball)
    : createCommentaryEvent(channel, ball);
}

function emitAndWaitForApply(subscriber, event) {
  return new Promise((resolve, reject) => {
    subscriber.socket
      .timeout(CLIENT_ACK_TIMEOUT_MS)
      .emit(EVENT_NAME, event, (error, acknowledgement) => {
        if (error) {
          reject(createError("Client did not acknowledge a feed event"));
          return;
        }
        if (
          acknowledgement?.type !== event.type ||
          acknowledgement?.seq !== event.seq
        ) {
          reject(createError("Client rejected or misapplied a feed event"));
          return;
        }
        resolve();
      });
  });
}

async function synchronizeSubscriber(subscriber) {
  if (subscriber.closed || subscriber.failed || !subscriber.socket.connected) {
    return;
  }
  if (subscriber.syncPromise) {
    subscriber.dirty = true;
    return subscriber.syncPromise;
  }

  subscriber.syncPromise = (async () => {
    try {
      do {
        subscriber.dirty = false;
        const highWater = await readHighWater(
          subscriber.channel,
          subscriber.client,
        );

        for (const type of ["ball", "commentary"]) {
          let cursor = subscriber.cursors[type];
          if (cursor > highWater[type]) {
            throw createError(
              `The ${type} cursor is ahead of persisted history`,
              "FUTURE_CURSOR",
            );
          }

          while (cursor < highWater[type]) {
            const rows = await readReplayBatch(
              subscriber.channel,
              type,
              cursor,
              highWater[type],
              subscriber.batchSize,
              subscriber.client,
            );
            if (rows.length === 0) {
              throw createError(
                `Persisted ${type} history has a sequence gap after ${cursor}`,
              );
            }

            for (const row of rows) {
              const event = createEvent(subscriber.channel, type, row);
              if (event.seq !== cursor + 1) {
                throw createError(
                  `Persisted ${type} history is not contiguous after ${cursor}`,
                );
              }
              await emitAndWaitForApply(subscriber, event);
              cursor = event.seq;
              subscriber.cursors[type] = cursor;
            }
          }
        }

        const latest = await readHighWater(
          subscriber.channel,
          subscriber.client,
        );
        if (
          !subscriber.dirty &&
          subscriber.cursors.ball >= latest.ball &&
          subscriber.cursors.commentary >= latest.commentary
        ) {
          break;
        }
      } while (!subscriber.closed && subscriber.socket.connected);
    } finally {
      subscriber.syncPromise = null;
    }

    if (
      subscriber.dirty &&
      !subscriber.closed &&
      !subscriber.failed &&
      subscriber.socket.connected
    ) {
      queueMicrotask(() => {
        void synchronizeSubscriber(subscriber).catch((error) => {
          failSubscriber(subscriber, error);
        });
      });
    }
  })();

  try {
    await subscriber.syncPromise;
  } catch (error) {
    failSubscriber(subscriber, error);
  }
}

function failSubscriber(subscriber, error) {
  if (subscriber.closed || subscriber.failed) {
    return;
  }
  subscriber.failed = true;
  subscriber.logger.error("Socket feed synchronization failed:", error);
  subscriber.socket.emit("feed:error", {
    code: error.code ?? "FEED_RECOVERY_FAILED",
    message: error.message,
  });
  setImmediate(() => subscriber.socket.conn.close());
}

function notifyChannel(channelId, type) {
  for (const subscriber of activeSubscribers) {
    if (
      !subscriber.closed &&
      !subscriber.failed &&
      subscriber.channel.id === channelId &&
      subscriber.socket.connected
    ) {
      subscriber.dirty = true;
      void synchronizeSubscriber(subscriber);
    }
  }
}

export function publishBall(ball) {
  if (!activeGateway || !ball) {
    return;
  }
  const channelId = ball.demoFeedId === DEMO_FEED_ID
    ? DEMO_FEED_ID
    : ball.matchId?.toLowerCase();
  if (!channelId) {
    activeGateway.logger.error("Cannot publish a ball without its match scope");
    return;
  }
  notifyChannel(channelId, "ball");
}

export function publishCommentary(ball) {
  if (!activeGateway || !ball || ball.commentarySeq === null) {
    return;
  }
  const channelId = ball.demoFeedId === DEMO_FEED_ID
    ? DEMO_FEED_ID
    : ball.matchId?.toLowerCase();
  if (!channelId) {
    activeGateway.logger.error("Cannot publish commentary without its match scope");
    return;
  }
  notifyChannel(channelId, "commentary");
}

export function publishChatMessage(message, { demoFeedId = null } = {}) {
  if (!activeGateway || !message) {
    return;
  }
  if (
    typeof message.id !== "string" ||
    typeof message.matchId !== "string" ||
    !UUID_PATTERN.test(message.matchId) ||
    typeof message.userId !== "string" ||
    typeof message.userName !== "string" ||
    typeof message.text !== "string"
  ) {
    activeGateway.logger.error("Cannot publish a chat message with invalid fields");
    return;
  }

  const normalizedMatchId = message.matchId.toLowerCase();
  const payload = {
    type: "chat",
    id: message.id,
    matchId: normalizedMatchId,
    userId: message.userId,
    userName: message.userName,
    text: message.text,
    createdAt:
      message.createdAt instanceof Date
        ? message.createdAt.toISOString()
        : message.createdAt,
    ...(demoFeedId === DEMO_FEED_ID ? { demoFeedId: DEMO_FEED_ID } : {}),
  };

  activeGateway.io.to(`match:${normalizedMatchId}`).emit("chat:message", payload);
  if (demoFeedId === DEMO_FEED_ID) {
    activeGateway.io.to("feed:demo").emit("chat:message", payload);
  }
}

function parseHandshake(socket) {
  const channel = parseChannel(socket.handshake.query);
  const ballCursor = parseCursor(socket.handshake.query.since, "since");
  const commentaryCursor = parseCursor(
    socket.handshake.query.commentarySince,
    "commentarySince",
  );
  return {
    channel,
    cursors: { ball: ballCursor, commentary: commentaryCursor },
  };
}

async function authorizeChannel(channel, client) {
  if (channel.demo) {
    const feed = await client.demoFeedState.findUnique({
      where: { id: DEMO_FEED_ID },
      select: { id: true },
    });
    if (!feed) {
      throw createError("Demo feed is unavailable", "INVALID_MATCH");
    }
    return;
  }

  const match = await client.cricketMatch.findUnique({
    where: { id: channel.matchId },
    select: { id: true },
  });
  if (!match) {
    throw createError("Match not found", "INVALID_MATCH");
  }
}

export function createSocketServer(httpServer, options = {}) {
  if (activeGateway) {
    throw new Error("A Socket.IO server is already active in this process");
  }
  const client = options.client ?? prisma;
  const logger = options.logger ?? console;
  const batchSize = options.batchSize ?? 100;
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new Error("Socket replay batch size must be a positive integer");
  }
  const reconciliationIntervalMs =
    options.reconciliationIntervalMs ?? RECONCILIATION_INTERVAL_MS;
  const maxTimeoutMs = options.maxTimeoutMs ?? MAX_TIMEOUT_MS;
  getFrontendOrigins();

  const io = new Server(httpServer, {
    path: SOCKET_PATH,
    cors: {
      origin(origin, callback) {
        if (isAllowedFrontendOrigin(origin)) {
          return callback(null, true);
        }
        return callback(
          Object.assign(new Error("Origin is not allowed"), { statusCode: 403 }),
        );
      },
    },
  });

  const gateway = { io, logger, client, closed: false, timer: null };
  activeGateway = gateway;

  io.use(async (socket, next) => {
    try {
      const { user, expiresAt } = await authenticateToken(
        socket.handshake.auth?.token,
      );
      if (!USER_ROLES.has(user.role)) {
        throw createError("User is not authorized to subscribe", "FORBIDDEN");
      }
      const parsed = parseHandshake(socket);
      await authorizeChannel(parsed.channel, client);
      const current = await readHighWater(parsed.channel, client);
      if (
        parsed.cursors.ball > current.ball ||
        parsed.cursors.commentary > current.commentary
      ) {
        throw createError(
          "A feed cursor is ahead of persisted history",
          "FUTURE_CURSOR",
        );
      }
      socket.data.feedAuthentication = { user, expiresAt };
      socket.data.feedSubscription = parsed;
      return next();
    } catch (error) {
      const socketError = new Error(error.message);
      socketError.data = { code: error.code ?? "AUTHENTICATION_REQUIRED" };
      return next(socketError);
    }
  });

  io.on("connection", async (socket) => {
    const { channel, cursors } = socket.data.feedSubscription;
    const subscriber = {
      socket,
      channel,
      cursors,
      client,
      logger,
      batchSize,
      dirty: true,
      closed: false,
      failed: false,
      syncPromise: null,
      expiryTimer: null,
    };

    try {
      await socket.join(channel.room);
      activeSubscribers.add(subscriber);
      socket.data.feedRoom = channel.room;

      const expiresAt = socket.data.feedAuthentication.expiresAt;
      if (expiresAt !== null) {
        const scheduleExpiry = () => {
          if (subscriber.closed || subscriber.failed) {
            return;
          }
          const remaining = expiresAt - Date.now();
          if (remaining <= 0) {
            socket.emit("feed:error", { code: "TOKEN_EXPIRED" });
            setImmediate(() => socket.conn.close());
            return;
          }
          const delay = Math.min(remaining, maxTimeoutMs);
          subscriber.expiryTimer = setTimeout(() => {
            subscriber.expiryTimer = null;
            scheduleExpiry();
          }, delay);
          subscriber.expiryTimer.unref?.();
        };

        if (expiresAt - Date.now() <= 0) {
          throw createError("Authentication token has expired", "TOKEN_EXPIRED");
        }
        scheduleExpiry();
      }

      socket.on(SYNC_EVENT, (acknowledge) => {
        void synchronizeSubscriber(subscriber).then(() => {
          if (typeof acknowledge === "function") {
            acknowledge({
              ball: subscriber.cursors.ball,
              commentary: subscriber.cursors.commentary,
            });
          }
        });
      });

      socket.once("disconnect", () => {
        subscriber.closed = true;
        activeSubscribers.delete(subscriber);
        if (subscriber.expiryTimer !== null) {
          clearTimeout(subscriber.expiryTimer);
        }
      });

      await synchronizeSubscriber(subscriber);
    } catch (error) {
      failSubscriber(subscriber, error);
    }
  });

  gateway.timer = setInterval(() => {
    void reconcileSubscribers(gateway).catch((error) => {
      logger.error("Socket feed reconciliation failed:", error);
    });
  }, reconciliationIntervalMs);
  gateway.timer.unref?.();

  return {
    io,
    async close() {
      if (gateway.closed) {
        return;
      }
      gateway.closed = true;
      clearInterval(gateway.timer);
      for (const subscriber of activeSubscribers) {
        if (subscriber.expiryTimer !== null) {
          clearTimeout(subscriber.expiryTimer);
        }
        subscriber.closed = true;
      }
      activeSubscribers.clear();
      await new Promise((resolve) => io.close(resolve));
      if (activeGateway === gateway) {
        activeGateway = null;
      }
    },
  };
}

async function reconcileSubscribers(gateway) {
  if (gateway.closed || activeSubscribers.size === 0) {
    return;
  }

  const subscribers = [...activeSubscribers];
  const userIds = [...new Set(subscribers.map(({ socket }) =>
    socket.data.feedAuthentication.user.id,
  ))];
  const users = await gateway.client.appUser.findMany({
    where: { id: { in: userIds } },
    select: { id: true, role: true },
  });
  const validUserIds = new Set(
    users
      .filter(({ role }) => USER_ROLES.has(role))
      .map(({ id }) => id),
  );

  for (const subscriber of subscribers) {
    const userId = subscriber.socket.data.feedAuthentication.user.id;
    if (!validUserIds.has(userId)) {
      subscriber.socket.emit("feed:error", {
        code: "AUTHENTICATION_REQUIRED",
      });
      setImmediate(() => subscriber.socket.conn.close());
      continue;
    }
  }

  const channels = new Map();
  for (const subscriber of subscribers) {
    if (validUserIds.has(subscriber.socket.data.feedAuthentication.user.id)) {
      channels.set(subscriber.channel.id, subscriber.channel);
    }
  }
  const highWaters = new Map();
  await Promise.all(
    [...channels.values()].map(async (channel) => {
      highWaters.set(channel.id, await readHighWater(channel, gateway.client));
    }),
  );

  for (const subscriber of subscribers) {
    const highWater = highWaters.get(subscriber.channel.id);
    if (
      highWater &&
      (subscriber.cursors.ball < highWater.ball ||
        subscriber.cursors.commentary < highWater.commentary)
    ) {
      void synchronizeSubscriber(subscriber);
    }
  }
}
