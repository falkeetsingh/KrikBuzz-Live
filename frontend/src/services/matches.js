import { apiRequest } from "./api.js";

const DEMO_FEED_ID = "demo";
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NON_NEGATIVE_INT_PATTERN = /^(0|[1-9]\d*)$/;
const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MAX_BALL_LIMIT = 200;

function normalizeMatchId(matchId) {
  if (matchId === DEMO_FEED_ID) {
    return DEMO_FEED_ID;
  }
  if (typeof matchId !== "string" || !UUID_PATTERN.test(matchId)) {
    throw new TypeError("matchId must be demo or a valid match UUID");
  }
  return matchId.toLowerCase();
}

function normalizeSince(since) {
  if (typeof since === "number") {
    if (!Number.isSafeInteger(since) || since < 0) {
      throw new TypeError("since must be a non-negative safe integer");
    }
    return since;
  }
  if (typeof since === "string" && NON_NEGATIVE_INT_PATTERN.test(since)) {
    if (BigInt(since) > MAX_SAFE_INTEGER_BIGINT) {
      throw new TypeError("since must be a non-negative safe integer");
    }
    return since;
  }
  throw new TypeError("since must be a non-negative safe integer");
}

function normalizeLimit(limit) {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_BALL_LIMIT) {
    throw new TypeError(`limit must be an integer from 1 through ${MAX_BALL_LIMIT}`);
  }
  return limit;
}

export async function fetchMatches({ limit, signal, token } = {}) {
  return apiRequest("/api/matches", {
    query: limit !== undefined ? { limit } : undefined,
    token,
    signal,
  });
}

export async function fetchMatchBalls({
  matchId,
  since = 0,
  limit = 100,
  signal,
  token,
} = {}) {
  const normalizedId = normalizeMatchId(matchId);
  const normalizedSince = normalizeSince(since);
  const normalizedLimit = normalizeLimit(limit);

  return apiRequest(`/api/matches/${encodeURIComponent(normalizedId)}/balls`, {
    query: {
      since: normalizedSince,
      limit: normalizedLimit,
    },
    token,
    signal,
  });
}
