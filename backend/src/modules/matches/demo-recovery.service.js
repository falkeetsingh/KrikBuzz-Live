import prisma from "../../config/database.js";
import { ensureActiveDemoMatch } from "./demo-match.service.js";

const DEMO_FEED_ID = "demo";
const INNINGS_STATUSES = new Set(["in_progress", "completed"]);

function createError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

function validateContiguousSequences(sequences, lastSequence, name) {
  if (
    typeof lastSequence !== "bigint" ||
    lastSequence < 0n ||
    BigInt(sequences.length) !== lastSequence
  ) {
    throw createError(`${name} are not contiguous from 1 through the counter`, 409);
  }

  const seen = new Set();
  for (const sequence of sequences) {
    if (
      typeof sequence !== "bigint" ||
      sequence < 1n ||
      sequence > lastSequence ||
      seen.has(sequence)
    ) {
      throw createError(`${name} are not contiguous from 1 through the counter`, 409);
    }
    seen.add(sequence);
  }
}

function validateInningsProjection(innings, ballsByInnings) {
  for (const inning of innings) {
    const totals = ballsByInnings.get(inning.id);
    if (
      inning.runs !== totals.runs ||
      inning.wickets !== totals.wickets ||
      inning.legalBalls !== totals.legalBalls
    ) {
      throw createError(
        `Innings ${inning.inningsNo} projection does not match persisted balls`,
        409,
      );
    }
  }
}

function getCurrentInnings(innings) {
  const [firstInnings, secondInnings] = innings;

  for (const inning of innings) {
    if (!INNINGS_STATUSES.has(inning.status)) {
      throw createError(`Unsupported innings status: ${inning.status}`, 409);
    }
    if (
      (inning.status === "completed" &&
        (!(inning.completedAt instanceof Date) ||
          !Number.isFinite(inning.completedAt.getTime()))) ||
      (inning.status === "in_progress" && inning.completedAt !== null)
    ) {
      throw createError(
        "Demo innings status and completion time are inconsistent",
        409,
      );
    }
  }

  if (firstInnings.status === "in_progress") {
    if (secondInnings.status === "completed") {
      throw createError("Second innings completed before the first innings", 409);
    }
    return firstInnings;
  }

  if (firstInnings.status === "completed") {
    return secondInnings.status === "in_progress" ? secondInnings : null;
  }

  throw createError("Demo innings lifecycle state is inconsistent", 409);
}

export async function recoverDemoMatch() {
  const initialFeedState = await prisma.demoFeedState.findUnique({
    where: { id: DEMO_FEED_ID },
  });

  if (!initialFeedState) {
    throw createError("Demo feed state is not initialized", 500);
  }

  let ensuredMatchId = null;
  if (initialFeedState.currentMatchId === null) {
    const ensuredMatch = await ensureActiveDemoMatch();
    ensuredMatchId = ensuredMatch.id;
  }

  return prisma.$transaction(async (tx) => {
    const feedLocks = await tx.$queryRaw`
      SELECT "id"
      FROM "demo_feed_state"
      WHERE "id" = ${DEMO_FEED_ID}
      FOR UPDATE
    `;

    if (feedLocks.length === 0) {
      throw createError("Demo feed state is not initialized", 500);
    }

    const feedState = await tx.demoFeedState.findUnique({
      where: { id: DEMO_FEED_ID },
    });

    if (!feedState || feedState.currentMatchId === null) {
      throw createError("Demo feed has no current match", 409);
    }
    if (
      ensuredMatchId !== null &&
      feedState.currentMatchId !== ensuredMatchId
    ) {
      throw createError("Demo feed pointer changed during recovery", 409);
    }

    const matchId = feedState.currentMatchId;
    const matchLocks = await tx.$queryRaw`
      SELECT "id"
      FROM "cricket_match"
      WHERE "id" = ${matchId}::uuid
      FOR UPDATE
    `;

    if (matchLocks.length === 0) {
      throw createError("Demo feed points to a missing match", 409);
    }

    await tx.$queryRaw`
      SELECT "id"
      FROM "innings"
      WHERE "match_id" = ${matchId}::uuid
      ORDER BY "innings_no"
      FOR UPDATE
    `;

    const match = await tx.cricketMatch.findUnique({
      where: { id: matchId },
      include: {
        innings: {
          orderBy: { inningsNo: "asc" },
        },
      },
    });

    if (
      !match ||
      match.demoFeedId !== DEMO_FEED_ID ||
      match.status !== "live" ||
      match.completedAt !== null
    ) {
      throw createError("Demo feed current-match pointer is inconsistent", 409);
    }

    if (
      match.innings.length !== 2 ||
      match.innings[0].inningsNo !== 1 ||
      match.innings[1].inningsNo !== 2
    ) {
      throw createError("Current demo match must have innings 1 and 2", 409);
    }

    const matchBalls = await tx.ball.findMany({
      where: { matchId },
      select: {
        inningsId: true,
        matchSeq: true,
        demoFeedId: true,
        demoFeedSeq: true,
        deliveryKind: true,
        batterRuns: true,
        extraRuns: true,
        wickets: true,
      },
    });

    const ballsByInnings = new Map(
      match.innings.map((inning) => [
        inning.id,
        { runs: 0, wickets: 0, legalBalls: 0 },
      ]),
    );

    for (const ball of matchBalls) {
      const totals = ballsByInnings.get(ball.inningsId);
      if (
        !totals ||
        ball.demoFeedId !== DEMO_FEED_ID ||
        typeof ball.demoFeedSeq !== "bigint" ||
        ball.demoFeedSeq < 1n ||
        typeof ball.matchSeq !== "bigint" ||
        ball.matchSeq < 1n
      ) {
        throw createError("Current demo match contains an invalid ball", 409);
      }

      totals.runs += ball.batterRuns + ball.extraRuns;
      totals.wickets += ball.wickets;
      if (ball.deliveryKind !== "wide" && ball.deliveryKind !== "no_ball") {
        totals.legalBalls += 1;
      }
    }

    validateInningsProjection(match.innings, ballsByInnings);

    const feedBalls = await tx.ball.findMany({
      where: { demoFeedId: DEMO_FEED_ID },
      select: { demoFeedSeq: true, commentarySeq: true },
    });
    if (feedBalls.some(({ demoFeedSeq }) => typeof demoFeedSeq !== "bigint")) {
      throw createError("Demo feed contains a ball without a feed sequence", 409);
    }

    validateContiguousSequences(
      matchBalls.map(({ matchSeq }) => matchSeq),
      match.lastBallSeq,
      "Match-local ball sequences",
    );
    validateContiguousSequences(
      feedBalls.map(({ demoFeedSeq }) => demoFeedSeq),
      feedState.lastSeq,
      "Demo-feed ball sequences",
    );
    validateContiguousSequences(
      feedBalls
        .map(({ commentarySeq }) => commentarySeq)
        .filter((sequence) => sequence !== null),
      feedState.lastCommentarySeq,
      "Demo-feed commentary sequences",
    );

    const currentInnings = getCurrentInnings(match.innings);
    const matchCompleted = currentInnings === null;

    return {
      state: matchCompleted ? "completed" : "active",
      match,
      innings: match.innings,
      currentInnings,
      inningsScores: match.innings.map(
        ({ inningsNo, runs, wickets, legalBalls }) => ({
          inningsNo,
          runs,
          wickets,
          legalBalls,
        }),
      ),
      sequenceCounters: {
        match: {
          lastBallSeq: match.lastBallSeq,
          lastCommentarySeq: match.lastCommentarySeq,
        },
        demoFeed: {
          lastSeq: feedState.lastSeq,
          lastCommentarySeq: feedState.lastCommentarySeq,
        },
      },
    };
  });
}
