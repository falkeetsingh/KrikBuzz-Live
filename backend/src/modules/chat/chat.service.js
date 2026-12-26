import prisma from "../../config/database.js";
import { publishChatMessage } from "../realtime/socket.server.js";
import { moderateChatText } from "./moderation.service.js";

const DEMO_FEED_ID = "demo";
const MAX_MESSAGE_LENGTH = 500;
const RATE_LIMIT_MAX_MESSAGES = 5;
const RATE_LIMIT_WINDOW_SECONDS = 10;
const DEFAULT_HISTORY_LIMIT = 50;
const MAX_HISTORY_LIMIT = 100;
const POSITIVE_INTEGER_PATTERN = /^[1-9]\d*$/;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function createError(message, statusCode, exposeMessage = false) {
  return Object.assign(new Error(message), { statusCode, exposeMessage });
}

function validateMatchId(matchId) {
  if (typeof matchId !== "string" || !UUID_PATTERN.test(matchId)) {
    throw createError("matchId must be a valid UUID", 400);
  }
  return matchId.toLowerCase();
}

function validateUserId(userId) {
  if (typeof userId !== "string" || !UUID_PATTERN.test(userId)) {
    throw createError("Authentication required", 401);
  }
  return userId.toLowerCase();
}

function validateChatText(text) {
  if (typeof text !== "string") {
    throw createError("Message text must be a string", 400);
  }
  if (text.includes("\0")) {
    throw createError("Message text contains invalid characters", 400);
  }
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    throw createError("Message text is required", 400);
  }
  if (trimmed.length > MAX_MESSAGE_LENGTH) {
    throw createError(
      `Message text must not exceed ${MAX_MESSAGE_LENGTH} characters`,
      400,
    );
  }
  return trimmed;
}

function validateHistoryLimit(rawLimit) {
  if (rawLimit === undefined || rawLimit === null || rawLimit === "") {
    return DEFAULT_HISTORY_LIMIT;
  }

  let limit;
  if (typeof rawLimit === "number") {
    limit = rawLimit;
  } else if (
    typeof rawLimit === "string" &&
    POSITIVE_INTEGER_PATTERN.test(rawLimit.trim())
  ) {
    limit = Number(rawLimit.trim());
  } else {
    throw createError(
      `limit must be an integer from 1 through ${MAX_HISTORY_LIMIT}`,
      400,
    );
  }

  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > MAX_HISTORY_LIMIT
  ) {
    throw createError(
      `limit must be an integer from 1 through ${MAX_HISTORY_LIMIT}`,
      400,
    );
  }
  return limit;
}

function rateLimitError() {
  return createError(
    `Rate limit exceeded: maximum ${RATE_LIMIT_MAX_MESSAGES} messages per ${RATE_LIMIT_WINDOW_SECONDS} seconds`,
    429,
  );
}

function validateMatchEligibility(match, feedState, matchId) {
  if (!match) {
    throw createError("Match not found", 404);
  }
  if (match.status !== "live") {
    throw createError("Cannot post chat messages to a completed match", 409);
  }
  if (match.demoFeedId !== null) {
    if (!feedState || feedState.currentMatchId !== matchId) {
      throw createError(
        "Cannot post chat messages to a non-current demo match",
        409,
      );
    }
  }
}

async function checkMatchEligibilityUnlocked(client, matchId) {
  const match = await client.cricketMatch.findUnique({
    where: { id: matchId },
    select: { id: true, status: true, demoFeedId: true },
  });
  if (!match) {
    throw createError("Match not found", 404);
  }

  const feedState =
    match.demoFeedId === null
      ? null
      : await client.demoFeedState.findUnique({
          where: { id: match.demoFeedId },
          select: { currentMatchId: true },
        });
  validateMatchEligibility(match, feedState, matchId);
  return match;
}

async function lockAndValidateMatchEligibility(tx, matchId) {
  const initialMatch = await tx.cricketMatch.findUnique({
    where: { id: matchId },
    select: { demoFeedId: true },
  });
  if (!initialMatch) {
    throw createError("Match not found", 404);
  }

  // Acquire locks in a global order compatible with delivery, prediction, and
  // demo-transition paths: app_user -> demo_feed_state -> cricket_match.
  if (initialMatch.demoFeedId !== null) {
    const feedLocks = await tx.$queryRaw`
      SELECT "id"
      FROM "demo_feed_state"
      WHERE "id" = ${initialMatch.demoFeedId}
      FOR KEY SHARE
    `;
    if (feedLocks.length === 0) {
      throw createError("Demo feed state is unavailable", 409);
    }
  }

  const matchLocks = await tx.$queryRaw`
    SELECT "id"
    FROM "cricket_match"
    WHERE "id" = ${matchId}::uuid
    FOR KEY SHARE
  `;
  if (matchLocks.length === 0) {
    throw createError("Match not found", 404);
  }

  const match = await tx.cricketMatch.findUnique({
    where: { id: matchId },
    select: { id: true, status: true, demoFeedId: true },
  });
  if (!match) {
    throw createError("Match not found", 404);
  }
  if (match.demoFeedId !== initialMatch.demoFeedId) {
    throw createError("Match feed changed during chat submission", 409);
  }

  const feedState =
    match.demoFeedId === null
      ? null
      : await tx.demoFeedState.findUnique({
          where: { id: match.demoFeedId },
          select: { currentMatchId: true },
        });
  validateMatchEligibility(match, feedState, matchId);
  return match;
}

async function checkPreliminaryRateLimit(client, userId) {
  const rows = await client.$queryRaw`
    SELECT COUNT(*)::int AS "count"
    FROM "chat_message"
    WHERE "user_id" = ${userId}::uuid
      AND "created_at" > NOW() - make_interval(secs => ${RATE_LIMIT_WINDOW_SECONDS})
  `;
  if ((rows[0]?.count ?? 0) >= RATE_LIMIT_MAX_MESSAGES) {
    throw rateLimitError();
  }
}

function toPublicMessage(row, userName) {
  return {
    id: row.id,
    matchId: row.matchId,
    userId: row.userId,
    userName,
    text: row.text,
    createdAt: row.createdAt,
  };
}

export async function sendChatMessage(input, deps = {}) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw createError("Chat request must be an object", 400);
  }

  const matchId = validateMatchId(input.matchId);
  const userId = validateUserId(input.userId);
  const text = validateChatText(input.text);
  const client = deps.client ?? prisma;
  const moderate = deps.moderateText ?? moderateChatText;
  const publish = deps.publishChat ?? publishChatMessage;
  const logger = deps.logger ?? console;

  await checkMatchEligibilityUnlocked(client, matchId);
  await checkPreliminaryRateLimit(client, userId);

  // Moderation runs outside any database transaction or row lock.
  const moderationResult = await moderate(text);
  if (moderationResult?.allowed !== true) {
    throw createError("Message rejected by moderation", 422);
  }

  const committed = await client.$transaction(async (tx) => {
    // FOR NO KEY UPDATE serializes concurrent chat sends (and user role/row
    // mutations) without blocking FK FOR KEY SHARE checks from concurrent
    // prediction inserts for the same user. This transaction never updates
    // app_user.
    const users = await tx.$queryRaw`
      SELECT "id", "name", "role"
      FROM "app_user"
      WHERE "id" = ${userId}::uuid
      FOR NO KEY UPDATE
    `;
    const user = users[0];
    if (!user) {
      throw createError("Authentication required", 401);
    }
    if (user.role !== "fan") {
      throw createError("Forbidden", 403);
    }

    const match = await lockAndValidateMatchEligibility(tx, matchId);

    // Authoritative rolling-window check and insert share one clock_timestamp()
    // while holding the sender's app_user row lock.
    const inserted = await tx.$queryRaw`
      WITH "ts" AS (SELECT clock_timestamp() AS "now")
      INSERT INTO "chat_message" ("match_id", "user_id", "text", "created_at")
      SELECT ${matchId}::uuid, ${userId}::uuid, ${text}, "ts"."now"
      FROM "ts"
      WHERE (
        SELECT COUNT(*)
        FROM "chat_message"
        WHERE "user_id" = ${userId}::uuid
          AND "created_at" > "ts"."now" - make_interval(secs => ${RATE_LIMIT_WINDOW_SECONDS})
      ) < ${RATE_LIMIT_MAX_MESSAGES}
      RETURNING
        "id",
        "match_id" AS "matchId",
        "user_id" AS "userId",
        "text",
        "created_at" AS "createdAt"
    `;
    if (inserted.length === 0) {
      throw rateLimitError();
    }

    return {
      message: toPublicMessage(inserted[0], user.name),
      demoFeedId: match.demoFeedId === DEMO_FEED_ID ? DEMO_FEED_ID : null,
    };
  });

  try {
    publish(committed.message, { demoFeedId: committed.demoFeedId });
  } catch (error) {
    logger.error("Chat message committed but realtime publication failed:", error);
  }

  return committed.message;
}

export async function getMatchChatMessages(matchId, options = {}, deps = {}) {
  const id = validateMatchId(matchId);
  const limit = validateHistoryLimit(options.limit);
  const client = deps.client ?? prisma;

  const match = await client.cricketMatch.findUnique({
    where: { id },
    select: { id: true },
  });
  if (!match) {
    throw createError("Match not found", 404);
  }

  const rows = await client.chatMessage.findMany({
    where: { matchId: id },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit,
    select: {
      id: true,
      matchId: true,
      userId: true,
      text: true,
      createdAt: true,
      user: {
        select: { name: true },
      },
    },
  });

  return rows.reverse().map((row) => toPublicMessage(row, row.user.name));
}
