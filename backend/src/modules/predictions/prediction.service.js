import prisma from "../../config/database.js";
import {
  PREDICTION_BUCKETS,
  inspectOverHistory,
  runsForOver,
  scorePrediction,
} from "./prediction.logic.js";

const DEMO_FEED_ID = "demo";
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/;
const MAX_T20_OVERS = 20;
// Prisma enum identifiers map to the public bucket labels in schema.prisma.
const DATABASE_BUCKETS = new Map([
  ["0-5", "bucket0_5"],
  ["6-10", "bucket6_10"],
  ["11+", "bucket11_plus"],
]);
const PUBLIC_BUCKETS = new Map([
  ["bucket0_5", "0-5"],
  ["bucket6_10", "6-10"],
  ["bucket11_plus", "11+"],
]);

function createError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

function validateUuid(value, name) {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    throw createError(`${name} must be a valid UUID`, 400);
  }
  return value.toLowerCase();
}

function validatePredictionInput(input) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw createError("Prediction request must be an object", 400);
  }

  const matchId = validateUuid(input.matchId, "matchId");
  const userId = validateUuid(input.userId, "userId");
  if (input.inningsNo !== 1 && input.inningsNo !== 2) {
    throw createError("innings must be 1 or 2", 400);
  }
  if (
    !Number.isInteger(input.overNo) ||
    input.overNo < 1 ||
    input.overNo > MAX_T20_OVERS
  ) {
    throw createError("over must be an integer from 1 through 20", 400);
  }
  if (!PREDICTION_BUCKETS.includes(input.bucket)) {
    throw createError("bucket must be 0-5, 6-10, or 11+", 400);
  }

  return {
    matchId,
    userId,
    inningsNo: input.inningsNo,
    overNo: input.overNo,
    bucket: input.bucket,
  };
}

async function lockMatchAndInnings(tx, matchId, inningsNo) {
  const initialMatch = await tx.cricketMatch.findUnique({
    where: { id: matchId },
    select: { demoFeedId: true },
  });
  if (!initialMatch) {
    throw createError("Match not found", 404);
  }

  if (initialMatch.demoFeedId !== null) {
    const feedLocks = await tx.$queryRaw`
      SELECT "id"
      FROM "demo_feed_state"
      WHERE "id" = ${initialMatch.demoFeedId}
      FOR UPDATE
    `;
    if (feedLocks.length === 0) {
      throw createError("Demo feed state is unavailable", 409);
    }
  }

  const matchLocks = await tx.$queryRaw`
    SELECT "id"
    FROM "cricket_match"
    WHERE "id" = ${matchId}::uuid
    FOR UPDATE
  `;
  if (matchLocks.length === 0) {
    throw createError("Match not found", 404);
  }

  const inningsLocks = await tx.$queryRaw`
    SELECT "id"
    FROM "innings"
    WHERE "match_id" = ${matchId}::uuid
      AND "innings_no" = ${inningsNo}::smallint
    FOR UPDATE
  `;
  if (inningsLocks.length === 0) {
    throw createError("Innings not found for this match", 404);
  }

  const match = await tx.cricketMatch.findUnique({
    where: { id: matchId },
    include: { innings: { orderBy: { inningsNo: "asc" } } },
  });
  const innings = match?.innings.find(
    (item) => item.inningsNo === inningsNo,
  );

  if (!match || !innings) {
    throw createError("Innings not found for this match", 404);
  }
  if (match.demoFeedId !== initialMatch.demoFeedId) {
    throw createError("Match feed changed during prediction submission", 409);
  }

  if (match.demoFeedId !== null) {
    const feed = await tx.demoFeedState.findUnique({
      where: { id: match.demoFeedId },
      select: { currentMatchId: true },
    });
    if (!feed || feed.currentMatchId !== matchId) {
      throw createError("Cannot predict for a non-current demo match", 409);
    }
  }

  if (match.status !== "live" || innings.status !== "in_progress") {
    throw createError("Match or innings is not active", 409);
  }
  if (
    inningsNo === 2 &&
    match.innings.find((item) => item.inningsNo === 1)?.status !== "completed"
  ) {
    throw createError("The second innings is not active yet", 409);
  }

  return { match, innings };
}

async function savePredictionInTransaction(tx, input) {
  const user = await tx.appUser.findUnique({
    where: { id: input.userId },
    select: { role: true },
  });
  if (!user) {
    throw createError("Authentication required", 401);
  }
  if (user.role !== "fan") {
    throw createError("Forbidden", 403);
  }

  const { innings } = await lockMatchAndInnings(
    tx,
    input.matchId,
    input.inningsNo,
  );
  const deliveries = await tx.ball.findMany({
    where: { inningsId: innings.id },
    orderBy: { matchSeq: "asc" },
    select: {
      deliveryKind: true,
      batterRuns: true,
      extraRuns: true,
    },
  });
  const history = inspectOverHistory(deliveries);

  if (history.legalBalls !== innings.legalBalls) {
    throw createError("Innings legal-ball projection disagrees with its deliveries", 409);
  }
  if (input.overNo !== history.nextUnstartedOver) {
    throw createError(
      input.overNo <= history.lastStartedOver
        ? "The target over has already started"
        : "Prediction must target the next over that has not started",
      409,
    );
  }

  const uniqueKey = {
    userId_inningsId_overNo: {
      userId: input.userId,
      inningsId: innings.id,
      overNo: input.overNo,
    },
  };
  const existing = await tx.prediction.findUnique({
    where: uniqueKey,
    select: { id: true, points: true, scoredAt: true },
  });
  if (existing && (existing.points !== null || existing.scoredAt !== null)) {
    throw createError("An unstarted over has an already-scored prediction", 409);
  }

  const prediction = existing
    ? await tx.prediction.update({
        where: { id: existing.id },
        data: { bucket: DATABASE_BUCKETS.get(input.bucket) },
        select: {
          id: true,
          bucket: true,
          points: true,
          createdAt: true,
          scoredAt: true,
        },
      })
    : await tx.prediction.create({
        data: {
          userId: input.userId,
          inningsId: innings.id,
          overNo: input.overNo,
          bucket: DATABASE_BUCKETS.get(input.bucket),
        },
        select: {
          id: true,
          bucket: true,
          points: true,
          createdAt: true,
          scoredAt: true,
        },
      });

  return {
    created: existing === null,
    inningsNo: input.inningsNo,
    overNo: input.overNo,
    prediction: { ...prediction, bucket: input.bucket },
  };
}

export async function savePrediction(input) {
  const validated = validatePredictionInput(input);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return await prisma.$transaction((tx) =>
        savePredictionInTransaction(tx, validated),
      );
    } catch (error) {
      if (error.code !== "P2002") {
        throw error;
      }
      if (attempt === 1) {
        throw createError(
          "Prediction could not be saved because of a concurrent request",
          409,
        );
      }
    }
  }

  throw createError("Prediction could not be saved", 409);
}

export async function scoreCompletedOver(tx, inningsId, overNo) {
  const pending = await tx.prediction.findMany({
    where: { inningsId, overNo, points: null },
    select: { id: true, bucket: true },
  });
  if (pending.length === 0) {
    return;
  }

  const deliveries = await tx.ball.findMany({
    where: { inningsId },
    orderBy: { matchSeq: "asc" },
    select: {
      deliveryKind: true,
      batterRuns: true,
      extraRuns: true,
    },
  });
  const actualRuns = runsForOver(deliveries, overNo);
  const scoredAt = new Date();

  for (const bucket of PREDICTION_BUCKETS) {
    const predictions = pending.filter(
      (item) => item.bucket === DATABASE_BUCKETS.get(bucket),
    );
    if (predictions.length === 0) {
      continue;
    }

    await tx.prediction.updateMany({
      where: {
        id: { in: predictions.map(({ id }) => id) },
        points: null,
        scoredAt: null,
      },
      data: {
        points: scorePrediction(bucket, actualRuns),
        scoredAt,
      },
    });
  }
}

function parseStrictInningsQuery(rawInnings) {
  if (rawInnings === "1" || rawInnings === 1) {
    return 1;
  }
  if (rawInnings === "2" || rawInnings === 2) {
    return 2;
  }
  throw createError("innings must be 1 or 2", 400);
}

function parseStrictOverQuery(rawOverNo) {
  if (typeof rawOverNo === "number") {
    if (!Number.isInteger(rawOverNo) || rawOverNo < 1 || rawOverNo > MAX_T20_OVERS) {
      throw createError(`overNo must be an integer from 1 through ${MAX_T20_OVERS}`, 400);
    }
    return rawOverNo;
  }
  if (typeof rawOverNo !== "string" || !POSITIVE_INT_PATTERN.test(rawOverNo)) {
    throw createError(`overNo must be an integer from 1 through ${MAX_T20_OVERS}`, 400);
  }
  const value = Number(rawOverNo);
  if (!Number.isInteger(value) || value < 1 || value > MAX_T20_OVERS) {
    throw createError(`overNo must be an integer from 1 through ${MAX_T20_OVERS}`, 400);
  }
  return value;
}

export async function getMyPrediction(input, deps = {}) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw createError("Prediction lookup request must be an object", 400);
  }

  const userId = validateUuid(input.userId, "userId");
  const inningsNo = parseStrictInningsQuery(input.inningsNo);
  const overNo = parseStrictOverQuery(input.overNo);
  const client = deps.client ?? prisma;

  let resolvedMatchId;
  let demoCurrentMatchId = null;
  if (input.matchId === DEMO_FEED_ID) {
    const feed = await client.demoFeedState.findUnique({
      where: { id: DEMO_FEED_ID },
      select: { currentMatchId: true },
    });
    if (!feed || !feed.currentMatchId) {
      throw createError("Active demo match not found", 404);
    }
    resolvedMatchId = feed.currentMatchId;
    demoCurrentMatchId = feed.currentMatchId;
  } else {
    resolvedMatchId = validateUuid(input.matchId, "matchId");
  }

  const match = await client.cricketMatch.findUnique({
    where: { id: resolvedMatchId },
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

  const innings = match.innings.find((item) => item.inningsNo === inningsNo);
  if (!innings) {
    return null;
  }

  const prediction = await client.prediction.findUnique({
    where: {
      userId_inningsId_overNo: {
        userId,
        inningsId: innings.id,
        overNo,
      },
    },
    select: {
      id: true,
      bucket: true,
      points: true,
      createdAt: true,
      scoredAt: true,
    },
  });
  if (!prediction) {
    return null;
  }

  const deliveries = await client.ball.findMany({
    where: { inningsId: innings.id },
    orderBy: { matchSeq: "asc" },
    select: {
      deliveryKind: true,
      batterRuns: true,
      extraRuns: true,
    },
  });
  const history = inspectOverHistory(deliveries);

  if (match.demoFeedId !== null && demoCurrentMatchId === null) {
    const feed = await client.demoFeedState.findUnique({
      where: { id: match.demoFeedId },
      select: { currentMatchId: true },
    });
    demoCurrentMatchId = feed?.currentMatchId ?? null;
  }

  const isCurrentMatch =
    match.demoFeedId === null || demoCurrentMatchId === match.id;
  const firstInningsCompleted =
    inningsNo === 1 ||
    match.innings.find((item) => item.inningsNo === 1)?.status === "completed";
  const overStarted = overNo <= history.lastStartedOver;
  const status =
    prediction.points !== null
      ? "scored"
      : overStarted
        ? "locked"
        : "pending";
  const canUpdate =
    prediction.points === null &&
    match.status === "live" &&
    innings.status === "in_progress" &&
    isCurrentMatch &&
    firstInningsCompleted &&
    overNo === history.nextUnstartedOver;

  return {
    id: prediction.id,
    matchId: match.id,
    innings: inningsNo,
    over: overNo,
    bucket: PUBLIC_BUCKETS.get(prediction.bucket) ?? prediction.bucket,
    points: prediction.points,
    status,
    locked: status === "locked",
    canUpdate,
    createdAt: prediction.createdAt,
    scoredAt: prediction.scoredAt,
  };
}

export async function getMatchLeaderboard(matchId) {
  const id = validateUuid(matchId, "matchId");
  const match = await prisma.cricketMatch.findUnique({
    where: { id },
    select: { id: true },
  });
  if (!match) {
    throw createError("Match not found", 404);
  }

  const innings = await prisma.innings.findMany({
    where: { matchId: id },
    select: { id: true },
  });
  if (innings.length === 0) {
    return [];
  }

  const totals = await prisma.prediction.groupBy({
    by: ["userId"],
    where: {
      inningsId: { in: innings.map(({ id: inningsId }) => inningsId) },
      points: { not: null },
    },
    _sum: { points: true },
  });
  if (totals.length === 0) {
    return [];
  }

  const users = await prisma.appUser.findMany({
    where: { id: { in: totals.map(({ userId }) => userId) } },
    select: { id: true, name: true },
  });
  const usersById = new Map(users.map((user) => [user.id, user]));
  const leaderboard = totals.map(({ userId, _sum }) => {
    const user = usersById.get(userId);
    if (!user || _sum.points === null) {
      throw createError("Scored prediction references an unavailable user", 409);
    }
    return {
      userId,
      name: user.name,
      points: _sum.points,
    };
  });

  leaderboard.sort((left, right) => {
    if (left.points !== right.points) {
      return right.points - left.points;
    }
    const leftName = left.name.toLowerCase();
    const rightName = right.name.toLowerCase();
    if (leftName < rightName) {
      return -1;
    }
    if (leftName > rightName) {
      return 1;
    }
    return left.userId < right.userId ? -1 : left.userId > right.userId ? 1 : 0;
  });

  let previousPoints = null;
  let currentRank = 0;
  return leaderboard.map((entry, index) => {
    if (entry.points !== previousPoints) {
      currentRank = index + 1;
      previousPoints = entry.points;
    }
    return {
      rank: currentRank,
      ...entry,
    };
  });
}
