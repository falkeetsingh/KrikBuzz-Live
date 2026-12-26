import prisma from "../../config/database.js";
import { recordDelivery } from "./delivery.service.js";

const DEMO_FEED_ID = "demo";
const DEFAULT_MATCH_LIMIT = 20;
const MAX_MATCH_LIMIT = 50;
const DEFAULT_BALL_LIMIT = 100;
const MAX_BALL_LIMIT = 200;
const MAX_SAFE_SEQUENCE = BigInt(Number.MAX_SAFE_INTEGER);
const NON_NEGATIVE_INT_PATTERN = /^(0|[1-9]\d*)$/;
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function createError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

export function toSafeSequenceNumber(value, name = "Sequence") {
  if (
    typeof value !== "bigint" ||
    value < 0n ||
    value > MAX_SAFE_SEQUENCE
  ) {
    throw createError(`${name} is outside the safe integer range`, 500);
  }
  return Number(value);
}

export function parseSinceCursor(rawSince) {
  if (rawSince === undefined || rawSince === null || rawSince === "") {
    return 0n;
  }
  if (typeof rawSince !== "string") {
    throw createError("since must be a non-negative safe integer", 400);
  }
  if (!NON_NEGATIVE_INT_PATTERN.test(rawSince)) {
    throw createError("since must be a non-negative safe integer", 400);
  }
  const value = BigInt(rawSince);
  if (value > MAX_SAFE_SEQUENCE) {
    throw createError("since must be a non-negative safe integer", 400);
  }
  return value;
}

function parsePositiveLimit(rawLimit, defaultValue, maxValue) {
  if (rawLimit === undefined || rawLimit === null || rawLimit === "") {
    return defaultValue;
  }
  if (typeof rawLimit !== "string" || !POSITIVE_INT_PATTERN.test(rawLimit)) {
    throw createError(
      `limit must be an integer from 1 through ${maxValue}`,
      400,
    );
  }
  const value = Number(rawLimit);
  if (!Number.isSafeInteger(value) || value < 1 || value > maxValue) {
    throw createError(
      `limit must be an integer from 1 through ${maxValue}`,
      400,
    );
  }
  return value;
}

function parseMatchChannel(matchId) {
  if (matchId === DEMO_FEED_ID) {
    return { demo: true, id: DEMO_FEED_ID };
  }
  if (typeof matchId !== "string" || !UUID_PATTERN.test(matchId)) {
    throw createError("matchId must be demo or a valid match UUID", 400);
  }
  return { demo: false, id: matchId.toLowerCase() };
}

function formatOvers(legalBalls) {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
}

function formatRunRate(runs, legalBalls) {
  if (legalBalls === 0) {
    return null;
  }
  return Number(((runs * 6) / legalBalls).toFixed(2));
}

function resolveTeams(match, battingSide) {
  if (battingSide === "side_a") {
    return { battingTeam: match.sideAName, bowlingTeam: match.sideBName };
  }
  return { battingTeam: match.sideBName, bowlingTeam: match.sideAName };
}

function serializeInnings(match, innings) {
  const { battingTeam, bowlingTeam } = resolveTeams(match, innings.battingSide);
  return {
    id: innings.id,
    inningsNo: innings.inningsNo,
    battingSide: innings.battingSide,
    battingTeam,
    bowlingTeam,
    status: innings.status,
    runs: innings.runs,
    wickets: innings.wickets,
    legalBalls: innings.legalBalls,
    overs: formatOvers(innings.legalBalls),
    runRate: formatRunRate(innings.runs, innings.legalBalls),
    startedAt: innings.startedAt,
    completedAt: innings.completedAt,
  };
}

function serializeMatch(match, currentDemoMatchId) {
  const serializedInnings = match.innings.map((inning) =>
    serializeInnings(match, inning),
  );
  const firstInnings = serializedInnings.find((i) => i.inningsNo === 1) ?? null;
  const secondInnings = serializedInnings.find((i) => i.inningsNo === 2) ?? null;
  const currentInnings =
    match.status === "live"
      ? serializedInnings.find((i) => i.status === "in_progress") ?? null
      : null;

  return {
    id: match.id,
    sideAName: match.sideAName,
    sideBName: match.sideBName,
    status: match.status,
    demoFeedId: match.demoFeedId,
    isCurrentDemoMatch:
      currentDemoMatchId !== null && match.id === currentDemoMatchId,
    lastBallSeq: toSafeSequenceNumber(match.lastBallSeq, "Match ball sequence"),
    lastCommentarySeq: toSafeSequenceNumber(
      match.lastCommentarySeq,
      "Match commentary sequence",
    ),
    startedAt: match.startedAt,
    completedAt: match.completedAt,
    currentInningsNo: currentInnings ? currentInnings.inningsNo : null,
    currentInnings,
    target:
      firstInnings && firstInnings.status === "completed" && secondInnings
        ? firstInnings.runs + 1
        : null,
    innings: serializedInnings,
  };
}

export async function listMatches(options = {}, deps = {}) {
  const limit = parsePositiveLimit(
    options.limit,
    DEFAULT_MATCH_LIMIT,
    MAX_MATCH_LIMIT,
  );
  const client = deps.client ?? prisma;

  // Read demo feed pointer, matches, fallback active demo match, and roster in
  // one RepeatableRead snapshot so concurrent demo transitions cannot produce a
  // torn view (e.g. currentDemoMatchId pointing to a completed match or two live
  // demo matches). Queries run sequentially on `tx` to stay on one connection.
  const { demoFeed, recentMatches, players, activeDemo } =
    await client.$transaction(
      async (tx) => {
        const feed = await tx.demoFeedState.findUnique({
          where: { id: DEMO_FEED_ID },
          select: {
            id: true,
            currentMatchId: true,
            lastSeq: true,
            lastCommentarySeq: true,
          },
        });

        // match_status enum declares ('live', 'completed'), so ASC puts live first.
        const listedMatches = await tx.cricketMatch.findMany({
          orderBy: [{ status: "asc" }, { startedAt: "desc" }, { id: "desc" }],
          take: limit,
          include: {
            innings: {
              orderBy: { inningsNo: "asc" },
            },
          },
        });

        const currentId = feed?.currentMatchId ?? null;
        let rescuedDemo = null;
        if (
          currentId &&
          !listedMatches.some((match) => match.id === currentId)
        ) {
          rescuedDemo = await tx.cricketMatch.findUnique({
            where: { id: currentId },
            include: {
              innings: {
                orderBy: { inningsNo: "asc" },
              },
            },
          });
        }

        const roster = await tx.player.findMany({
          orderBy: [{ team: "asc" }, { battingOrder: "asc" }],
          select: {
            id: true,
            displayName: true,
            team: true,
            role: true,
            battingOrder: true,
          },
        });

        return {
          demoFeed: feed,
          recentMatches: listedMatches,
          players: roster,
          activeDemo: rescuedDemo,
        };
      },
      { isolationLevel: "RepeatableRead" },
    );

  const currentDemoMatchId = demoFeed?.currentMatchId ?? null;
  let matches = [...recentMatches];

  // Ensure the active demo match is always included even if older than `limit`.
  if (activeDemo) {
    matches = [activeDemo, ...matches.slice(0, Math.max(limit - 1, 0))];
  }

  // Deterministic ordering: current demo match first, then live, then completed.
  matches.sort((left, right) => {
    const leftIsCurrent = left.id === currentDemoMatchId ? 1 : 0;
    const rightIsCurrent = right.id === currentDemoMatchId ? 1 : 0;
    if (leftIsCurrent !== rightIsCurrent) {
      return rightIsCurrent - leftIsCurrent;
    }
    const leftLive = left.status === "live" ? 1 : 0;
    const rightLive = right.status === "live" ? 1 : 0;
    if (leftLive !== rightLive) {
      return rightLive - leftLive;
    }
    const startedDiff = right.startedAt.getTime() - left.startedAt.getTime();
    if (startedDiff !== 0) {
      return startedDiff;
    }
    return left.id < right.id ? 1 : left.id > right.id ? -1 : 0;
  });

  return {
    demoFeed: demoFeed
      ? {
          id: demoFeed.id,
          currentMatchId: demoFeed.currentMatchId,
          lastBallSeq: toSafeSequenceNumber(
            demoFeed.lastSeq,
            "Demo-feed ball sequence",
          ),
          lastCommentarySeq: toSafeSequenceNumber(
            demoFeed.lastCommentarySeq,
            "Demo-feed commentary sequence",
          ),
        }
      : null,
    currentDemoMatchId,
    matches: matches.map((match) => serializeMatch(match, currentDemoMatchId)),
    players,
  };
}

export async function getMatchBalls(matchId, options = {}, deps = {}) {
  const channel = parseMatchChannel(matchId);
  const since = parseSinceCursor(options.since);
  const limit = parsePositiveLimit(
    options.limit,
    DEFAULT_BALL_LIMIT,
    MAX_BALL_LIMIT,
  );
  const client = deps.client ?? prisma;

  if (channel.demo) {
    const feed = await client.demoFeedState.findUnique({
      where: { id: DEMO_FEED_ID },
      select: { id: true },
    });
    if (!feed) {
      throw createError("Demo feed is unavailable", 404);
    }
  } else {
    const match = await client.cricketMatch.findUnique({
      where: { id: channel.id },
      select: { id: true },
    });
    if (!match) {
      throw createError("Match not found", 404);
    }
  }

  const orderField = channel.demo ? "demoFeedSeq" : "matchSeq";
  const rows = await client.ball.findMany({
    where: channel.demo
      ? { demoFeedId: DEMO_FEED_ID, demoFeedSeq: { gt: since } }
      : { matchId: channel.id, matchSeq: { gt: since } },
    orderBy: { [orderField]: "asc" },
    take: limit + 1,
    select: {
      id: true,
      matchId: true,
      inningsId: true,
      matchSeq: true,
      demoFeedId: true,
      demoFeedSeq: true,
      deliveryKind: true,
      batterRuns: true,
      extraRuns: true,
      wickets: true,
      deliveredAt: true,
      commentary: true,
      commentaryStatus: true,
      commentarySeq: true,
      strikerPlayerId: true,
      nonStrikerPlayerId: true,
      bowlerPlayerId: true,
      owningInnings: {
        select: {
          inningsNo: true,
          battingSide: true,
        },
      },
      strikerPlayer: {
        select: { displayName: true },
      },
      nonStrikerPlayer: {
        select: { displayName: true },
      },
      bowlerPlayer: {
        select: { displayName: true },
      },
    },
  });

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;

  // Compute each delivery's over/ball position without replaying scoreboard totals:
  // fetch prior legal-ball count once per distinct innings present on this page.
  const firstMatchSeqByInnings = new Map();
  for (const row of page) {
    if (!firstMatchSeqByInnings.has(row.inningsId)) {
      firstMatchSeqByInnings.set(row.inningsId, row.matchSeq);
    }
  }

  const priorLegalBallsByInnings = new Map();
  await Promise.all(
    [...firstMatchSeqByInnings.entries()].map(
      async ([inningsId, firstMatchSeq]) => {
        const count = await client.ball.count({
          where: {
            inningsId,
            matchSeq: { lt: firstMatchSeq },
            deliveryKind: "legal",
          },
        });
        priorLegalBallsByInnings.set(inningsId, count);
      },
    ),
  );

  const balls = page.map((row) => {
    const publicSeq = toSafeSequenceNumber(
      channel.demo ? row.demoFeedSeq : row.matchSeq,
      channel.demo ? "Demo-feed ball sequence" : "Match-local ball sequence",
    );
    const matchSeq = toSafeSequenceNumber(row.matchSeq, "Match-local ball sequence");
    const demoFeedSeq =
      row.demoFeedSeq === null
        ? null
        : toSafeSequenceNumber(row.demoFeedSeq, "Demo-feed ball sequence");
    const commentarySeq =
      row.commentarySeq === null
        ? null
        : toSafeSequenceNumber(row.commentarySeq, "Commentary sequence");

    const priorLegalBalls = priorLegalBallsByInnings.get(row.inningsId) ?? 0;
    const isLegal = row.deliveryKind === "legal";
    const overNo = Math.floor(priorLegalBalls / 6) + 1;
    const ballInOver = isLegal
      ? (priorLegalBalls % 6) + 1
      : priorLegalBalls % 6;
    if (isLegal) {
      priorLegalBallsByInnings.set(row.inningsId, priorLegalBalls + 1);
    }

    return {
      id: row.id,
      seq: publicSeq,
      matchId: row.matchId,
      inningsId: row.inningsId,
      inningsNo: row.owningInnings.inningsNo,
      battingSide: row.owningInnings.battingSide,
      matchSeq,
      demoFeedId: row.demoFeedId,
      demoFeedSeq,
      overNo,
      ballInOver,
      deliveryKind: row.deliveryKind,
      batterRuns: row.batterRuns,
      extraRuns: row.extraRuns,
      totalRuns: row.batterRuns + row.extraRuns,
      wickets: row.wickets,
      strikerPlayerId: row.strikerPlayerId,
      strikerName: row.strikerPlayer?.displayName ?? null,
      nonStrikerPlayerId: row.nonStrikerPlayerId,
      nonStrikerName: row.nonStrikerPlayer?.displayName ?? null,
      bowlerPlayerId: row.bowlerPlayerId,
      bowlerName: row.bowlerPlayer?.displayName ?? null,
      deliveredAt: row.deliveredAt,
      commentary: row.commentary,
      commentaryStatus: row.commentaryStatus,
      commentarySeq,
    };
  });

  return {
    balls,
    hasMore,
    nextSince:
      balls.length > 0 ? balls[balls.length - 1].seq : Number(since),
  };
}

export async function simulateDeliveryForMatch(matchId, body, deps = {}) {
  if (typeof matchId !== "string" || !UUID_PATTERN.test(matchId)) {
    throw createError("matchId must be a valid UUID", 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw createError("Request body must be an object", 400);
  }

  const delivery = body.delivery ?? body;
  if (!delivery || typeof delivery !== "object" || Array.isArray(delivery)) {
    throw createError("delivery must be an object", 400);
  }

  const normalizedMatchId = matchId.toLowerCase();
  const client = deps.client ?? prisma;
  const persistDelivery = deps.recordDelivery ?? recordDelivery;

  const match = await client.cricketMatch.findUnique({
    where: { id: normalizedMatchId },
    select: {
      id: true,
      status: true,
      demoFeedId: true,
      innings: {
        orderBy: { inningsNo: "asc" },
        select: { id: true, inningsNo: true, status: true },
      },
    },
  });
  if (!match) {
    throw createError("Match not found", 404);
  }
  if (match.demoFeedId !== null) {
    throw createError(
      "Cannot manually simulate a delivery for a demo-managed match",
      409,
    );
  }
  if (match.status !== "live") {
    throw createError("Cannot record a delivery for a non-live match", 409);
  }

  let inningsId = body.inningsId;
  if (inningsId !== undefined && inningsId !== null) {
    if (typeof inningsId !== "string" || !UUID_PATTERN.test(inningsId)) {
      throw createError("inningsId must be a valid UUID", 400);
    }
    inningsId = inningsId.toLowerCase();
  } else {
    const activeInnings = match.innings.find(
      (inning) => inning.status === "in_progress",
    );
    if (!activeInnings) {
      throw createError("Match has no active innings in progress", 409);
    }
    inningsId = activeInnings.id;
  }

  return persistDelivery({
    matchId: normalizedMatchId,
    inningsId,
    delivery: {
      deliveryKind: delivery.deliveryKind,
      batterRuns: delivery.batterRuns,
      extraRuns: delivery.extraRuns,
      wickets: delivery.wickets,
      ...(delivery.strikerPlayerId !== undefined
        ? { strikerPlayerId: delivery.strikerPlayerId }
        : {}),
      ...(delivery.nonStrikerPlayerId !== undefined
        ? { nonStrikerPlayerId: delivery.nonStrikerPlayerId }
        : {}),
      ...(delivery.bowlerPlayerId !== undefined
        ? { bowlerPlayerId: delivery.bowlerPlayerId }
        : {}),
    },
  });
}
