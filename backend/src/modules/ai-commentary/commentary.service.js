import prisma from "../../config/database.js";
import {
  createGeminiError,
  extractCandidateJson,
  requestGeminiJson,
} from "../../shared/gemini.client.js";

const DEMO_FEED_ID = "demo";
const DEFAULT_COMMENTARY_TIMEOUT_MS = 8_000;
const MAX_COMMENTARY_LENGTH = 300;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 100;
const MAX_SAFE_SEQUENCE = BigInt(Number.MAX_SAFE_INTEGER);
const NON_NEGATIVE_INT_PATTERN = /^(0|[1-9]\d*)$/;
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SYSTEM_INSTRUCTION = [
  "You are a concise cricket ball-by-ball commentator.",
  "Write exactly one short, natural sentence describing ONLY the single delivery in the JSON input.",
  "Use only the delivery kind, batter runs, extra runs, total runs, wickets, and directly supplied team or player names.",
  "Do NOT invent or assume match score, overs, target, previous balls, dismissal mode (such as caught, bowled, LBW, or run out), bye vs leg-bye breakdown, fielder names, venue, or future events.",
  "Return JSON matching the required schema: {\"commentary\": \"...\"}.",
].join(" ");
const RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    commentary: { type: "STRING" },
  },
  required: ["commentary"],
};

function createHttpError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

function resolveTeams(match, innings) {
  if (!match || !innings) {
    return { battingTeam: null, bowlingTeam: null };
  }
  if (innings.battingSide === "side_a") {
    return { battingTeam: match.sideAName, bowlingTeam: match.sideBName };
  }
  if (innings.battingSide === "side_b") {
    return { battingTeam: match.sideBName, bowlingTeam: match.sideAName };
  }
  return { battingTeam: null, bowlingTeam: null };
}

export function buildBallCommentaryFacts(ballRow) {
  const { battingTeam, bowlingTeam } = resolveTeams(
    ballRow.match,
    ballRow.owningInnings,
  );
  return {
    deliveryKind: ballRow.deliveryKind,
    batterRuns: ballRow.batterRuns,
    extraRuns: ballRow.extraRuns,
    totalRuns: ballRow.batterRuns + ballRow.extraRuns,
    wickets: ballRow.wickets,
    ...(battingTeam ? { battingTeam } : {}),
    ...(bowlingTeam ? { bowlingTeam } : {}),
    ...(ballRow.strikerPlayer?.displayName
      ? { striker: ballRow.strikerPlayer.displayName }
      : {}),
    ...(ballRow.nonStrikerPlayer?.displayName
      ? { nonStriker: ballRow.nonStrikerPlayer.displayName }
      : {}),
    ...(ballRow.bowlerPlayer?.displayName
      ? { bowler: ballRow.bowlerPlayer.displayName }
      : {}),
  };
}

function normalizeCommentaryLine(value) {
  if (typeof value !== "string") {
    throw createGeminiError("Invalid commentary output", {
      code: "GEMINI_INVALID_OUTPUT",
      transient: true,
    });
  }
  const line = value.replace(/\s+/g, " ").trim();
  if (line.length === 0 || line.length > MAX_COMMENTARY_LENGTH) {
    throw createGeminiError("Invalid commentary output", {
      code: "GEMINI_INVALID_OUTPUT",
      transient: true,
    });
  }
  return line;
}

export async function generateBallCommentary(ballFacts, options = {}) {
  const timeoutMs =
    options.timeoutMs !== undefined
      ? options.timeoutMs
      : process.env.GEMINI_COMMENTARY_TIMEOUT_MS;

  const result = await requestGeminiJson({
    systemInstruction: SYSTEM_INSTRUCTION,
    userText: `Generate one-line commentary strictly for this single delivery:\n${JSON.stringify(ballFacts)}`,
    responseSchema: RESPONSE_SCHEMA,
    temperature: 0.4,
    apiKey: options.apiKey,
    model: options.model,
    timeoutMs,
    defaultTimeoutMs: DEFAULT_COMMENTARY_TIMEOUT_MS,
    fetchImpl: options.fetchImpl,
  });

  if (result.safetyBlocked) {
    throw createGeminiError("Commentary blocked by provider safety filter", {
      code: "GEMINI_SAFETY_BLOCKED",
      transient: false,
    });
  }

  const parsed = extractCandidateJson(result.payload);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw createGeminiError("Invalid commentary output", {
      code: "GEMINI_INVALID_OUTPUT",
      transient: true,
    });
  }

  return normalizeCommentaryLine(parsed.commentary);
}

function parseChannelId(matchId) {
  if (matchId === DEMO_FEED_ID) {
    return { demo: true, id: DEMO_FEED_ID };
  }
  if (typeof matchId !== "string" || !UUID_PATTERN.test(matchId)) {
    throw createHttpError("matchId must be demo or a valid match UUID", 400);
  }
  return { demo: false, id: matchId.toLowerCase() };
}

function parseSince(rawSince) {
  if (rawSince === undefined || rawSince === null || rawSince === "") {
    return 0n;
  }
  if (typeof rawSince === "number") {
    if (!Number.isSafeInteger(rawSince) || rawSince < 0) {
      throw createHttpError("since must be a non-negative safe integer", 400);
    }
    return BigInt(rawSince);
  }
  if (
    typeof rawSince === "string" &&
    NON_NEGATIVE_INT_PATTERN.test(rawSince.trim())
  ) {
    const value = BigInt(rawSince.trim());
    if (value > MAX_SAFE_SEQUENCE) {
      throw createHttpError("since must be a non-negative safe integer", 400);
    }
    return value;
  }
  throw createHttpError("since must be a non-negative safe integer", 400);
}

function parseLimit(rawLimit) {
  if (rawLimit === undefined || rawLimit === null || rawLimit === "") {
    return DEFAULT_LIST_LIMIT;
  }
  let limit;
  if (typeof rawLimit === "number") {
    limit = rawLimit;
  } else if (
    typeof rawLimit === "string" &&
    POSITIVE_INT_PATTERN.test(rawLimit.trim())
  ) {
    limit = Number(rawLimit.trim());
  } else {
    throw createHttpError(
      `limit must be an integer from 1 through ${MAX_LIST_LIMIT}`,
      400,
    );
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
    throw createHttpError(
      `limit must be an integer from 1 through ${MAX_LIST_LIMIT}`,
      400,
    );
  }
  return limit;
}

function toSafeSequenceNumber(value, name) {
  if (
    typeof value !== "bigint" ||
    value < 0n ||
    value > MAX_SAFE_SEQUENCE
  ) {
    throw createHttpError(`${name} is outside the safe integer range`, 500);
  }
  return Number(value);
}

export async function getMatchCommentary(matchId, options = {}, deps = {}) {
  const channel = parseChannelId(matchId);
  const since = parseSince(options.since);
  const limit = parseLimit(options.limit);
  const client = deps.client ?? prisma;

  if (channel.demo) {
    const feed = await client.demoFeedState.findUnique({
      where: { id: DEMO_FEED_ID },
      select: { id: true },
    });
    if (!feed) {
      throw createHttpError("Demo feed is unavailable", 404);
    }
  } else {
    const match = await client.cricketMatch.findUnique({
      where: { id: channel.id },
      select: { id: true },
    });
    if (!match) {
      throw createHttpError("Match not found", 404);
    }
  }

  const rows = await client.ball.findMany({
    where: {
      ...(channel.demo
        ? { demoFeedId: DEMO_FEED_ID }
        : { matchId: channel.id }),
      commentaryStatus: "completed",
      commentarySeq: { gt: since },
    },
    orderBy: { commentarySeq: "asc" },
    take: limit,
    select: {
      id: true,
      matchId: true,
      matchSeq: true,
      demoFeedSeq: true,
      commentarySeq: true,
      commentary: true,
      deliveredAt: true,
    },
  });

  return rows.map((row) => ({
    ballId: row.id,
    matchId: row.matchId,
    ballSeq: toSafeSequenceNumber(
      channel.demo ? row.demoFeedSeq : row.matchSeq,
      "Ball sequence",
    ),
    commentarySeq: toSafeSequenceNumber(
      row.commentarySeq,
      "Commentary sequence",
    ),
    commentary: row.commentary,
    deliveredAt: row.deliveredAt,
  }));
}
