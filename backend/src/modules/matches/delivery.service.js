import prisma from "../../config/database.js";
import { wakeCommentaryProcessor } from "../ai-commentary/commentary-processor.service.js";
import { overNumberForLegalBalls } from "../predictions/prediction.logic.js";
import { scoreCompletedOver } from "../predictions/prediction.service.js";
import { publishBall } from "../realtime/socket.server.js";
import { calculateInningsScore } from "./scoring.js";

const DELIVERY_KINDS = new Set(["legal", "wide", "no_ball"]);
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_POSTGRES_INTEGER = 2_147_483_647;
const MAX_POSTGRES_SMALLINT = 32_767;
const MAX_SEQUENCE = 9_007_199_254_740_991n;
const BOWLER_ROLES = new Set(["bowler", "all_rounder"]);

function createError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

function validateId(value, name) {
  if (typeof value !== "string" || !UUID_PATTERN.test(value)) {
    throw createError(`${name} must be a valid UUID`, 400);
  }
}

function validateNonNegativeSafeInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw createError(`${name} must be a non-negative safe integer`, 400);
  }
}

function validatePlayerAttributionInput(delivery) {
  const playerIds = [
    delivery.strikerPlayerId,
    delivery.nonStrikerPlayerId,
    delivery.bowlerPlayerId,
  ];
  const supplied = playerIds.map((id) => id !== undefined && id !== null);

  if (!supplied.some(Boolean)) {
    return null;
  }

  if (!supplied.every(Boolean)) {
    throw createError(
      "strikerPlayerId, nonStrikerPlayerId, and bowlerPlayerId must be supplied together",
      400,
    );
  }

  const [strikerPlayerId, nonStrikerPlayerId, bowlerPlayerId] = playerIds;
  validateId(strikerPlayerId, "strikerPlayerId");
  validateId(nonStrikerPlayerId, "nonStrikerPlayerId");
  validateId(bowlerPlayerId, "bowlerPlayerId");

  if (strikerPlayerId.toLowerCase() === nonStrikerPlayerId.toLowerCase()) {
    throw createError("Striker and non-striker must be different players", 400);
  }

  return {
    strikerPlayerId: strikerPlayerId.toLowerCase(),
    nonStrikerPlayerId: nonStrikerPlayerId.toLowerCase(),
    bowlerPlayerId: bowlerPlayerId.toLowerCase(),
  };
}

function validateInput(input) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw createError("Request input must be an object", 400);
  }

  validateId(input.matchId, "matchId");
  validateId(input.inningsId, "inningsId");

  const { delivery } = input;
  if (delivery === null || typeof delivery !== "object" || Array.isArray(delivery)) {
    throw createError("delivery must be an object", 400);
  }

  if (!DELIVERY_KINDS.has(delivery.deliveryKind)) {
    throw createError("deliveryKind is unsupported", 400);
  }

  validateNonNegativeSafeInteger(delivery.batterRuns, "batterRuns");
  validateNonNegativeSafeInteger(delivery.extraRuns, "extraRuns");
  validateNonNegativeSafeInteger(delivery.wickets, "wickets");

  if (
    delivery.batterRuns > MAX_POSTGRES_INTEGER ||
    delivery.extraRuns > MAX_POSTGRES_INTEGER
  ) {
    throw createError("Delivery runs exceed PostgreSQL integer limits", 422);
  }

  if (delivery.wickets > MAX_POSTGRES_SMALLINT) {
    throw createError("Delivery wickets exceed PostgreSQL smallint limits", 422);
  }

  return validatePlayerAttributionInput(delivery);
}

function mapSupportedTeamName(teamName) {
  if (typeof teamName !== "string") {
    return null;
  }

  const normalizedName = teamName.trim().toLowerCase();
  if (normalizedName === "india" || normalizedName === "australia") {
    return normalizedName;
  }

  return null;
}

async function validatePlayerAttribution(tx, match, innings, playerIds) {
  const sideATeam = mapSupportedTeamName(match.sideAName);
  const sideBTeam = mapSupportedTeamName(match.sideBName);

  if (!sideATeam || !sideBTeam || sideATeam === sideBTeam) {
    throw createError(
      "Match teams are unsupported for player attribution",
      422,
    );
  }

  let battingTeam;
  let bowlingTeam;
  if (innings.battingSide === "side_a") {
    battingTeam = sideATeam;
    bowlingTeam = sideBTeam;
  } else if (innings.battingSide === "side_b") {
    battingTeam = sideBTeam;
    bowlingTeam = sideATeam;
  } else {
    throw createError("Innings batting side is unsupported", 409);
  }

  const players = await tx.player.findMany({
    where: {
      id: {
        in: [
          playerIds.strikerPlayerId,
          playerIds.nonStrikerPlayerId,
          playerIds.bowlerPlayerId,
        ],
      },
    },
    select: { id: true, team: true, role: true },
  });
  const playersById = new Map(
    players.map((player) => [player.id.toLowerCase(), player]),
  );
  const striker = playersById.get(playerIds.strikerPlayerId);
  const nonStriker = playersById.get(playerIds.nonStrikerPlayerId);
  const bowler = playersById.get(playerIds.bowlerPlayerId);

  if (!striker || !nonStriker || !bowler) {
    throw createError("One or more players were not found", 404);
  }

  if (
    striker.team !== battingTeam ||
    nonStriker.team !== battingTeam
  ) {
    throw createError(
      "Striker and non-striker must belong to the batting team",
      422,
    );
  }

  if (bowler.team !== bowlingTeam || !BOWLER_ROLES.has(bowler.role)) {
    throw createError(
      "Bowler must be an eligible player for the bowling team",
      422,
    );
  }
}

function nextSequence(currentValue, name) {
  if (
    typeof currentValue !== "bigint" ||
    currentValue < 0n ||
    currentValue > MAX_SEQUENCE
  ) {
    throw createError(`${name} counter is outside its valid range`, 500);
  }

  if (currentValue >= MAX_SEQUENCE) {
    throw createError(`${name} sequence limit has been reached`, 409);
  }

  return currentValue + 1n;
}

function toSafeSequenceNumber(value, name) {
  if (typeof value !== "bigint" || value < 0n || value > MAX_SEQUENCE) {
    throw createError(`${name} is outside its safe integer range`, 500);
  }

  return Number(value);
}

export async function recordDelivery(input) {
  const playerAttribution = validateInput(input);
  const matchId = input.matchId.toLowerCase();
  const inningsId = input.inningsId.toLowerCase();
  const { delivery } = input;

  const result = await prisma.$transaction(async (tx) => {
    const matchLookup = await tx.$queryRaw`
      SELECT "demo_feed_id" AS "demoFeedId"
      FROM "cricket_match"
      WHERE "id" = ${matchId}::uuid
    `;

    if (matchLookup.length === 0) {
      throw createError("Match not found", 404);
    }

    const initialDemoFeedId = matchLookup[0].demoFeedId;

    if (initialDemoFeedId !== null) {
      const feedLocks = await tx.$queryRaw`
        SELECT "id"
        FROM "demo_feed_state"
        WHERE "id" = ${initialDemoFeedId}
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
        AND "id" = ${inningsId}::uuid
      FOR UPDATE
    `;

    if (inningsLocks.length === 0) {
      throw createError("Innings not found for this match", 404);
    }

    const match = await tx.cricketMatch.findUnique({
      where: { id: matchId },
    });
    const innings = await tx.innings.findUnique({
      where: { id: inningsId },
    });
    const feedState =
      initialDemoFeedId === null
        ? null
        : await tx.demoFeedState.findUnique({
            where: { id: initialDemoFeedId },
          });

    if (!match || !innings) {
      throw createError("Match or innings no longer exists", 404);
    }

    if (match.demoFeedId !== initialDemoFeedId) {
      throw createError("Match feed changed during delivery recording; retry", 409);
    }

    if (match.demoFeedId !== null && !feedState) {
      throw createError("Demo feed state is unavailable", 409);
    }

    if (
      match.demoFeedId !== null &&
      feedState.currentMatchId !== matchId
    ) {
      throw createError("Cannot record a delivery for a non-current demo match", 409);
    }

    if (innings.matchId !== matchId) {
      throw createError("Innings does not belong to this match", 404);
    }

    if (match.status !== "live") {
      throw createError("Cannot record a delivery for a non-live match", 409);
    }

    if (innings.status !== "in_progress") {
      throw createError("Cannot record a delivery for an innings not in progress", 409);
    }

    if (innings.wickets >= 10 || innings.legalBalls >= 120) {
      throw createError("Innings has already reached its delivery limit", 409);
    }

    if (playerAttribution) {
      await validatePlayerAttribution(tx, match, innings, playerAttribution);
    }

    const updatedScore = calculateInningsScore(
      {
        runs: innings.runs,
        wickets: innings.wickets,
        legalBalls: innings.legalBalls,
      },
      delivery,
    );

    if (updatedScore.runs > MAX_POSTGRES_INTEGER) {
      throw createError("Updated innings runs exceed PostgreSQL integer limits", 422);
    }

    if (updatedScore.wickets > 10 || updatedScore.legalBalls > 120) {
      throw createError("Delivery would exceed the innings limit", 422);
    }

    let targetReached = false;
    if (innings.inningsNo === 2) {
      const firstInnings = await tx.innings.findFirst({
        where: { matchId, inningsNo: 1 },
        select: { runs: true, status: true },
      });

      if (!firstInnings || firstInnings.status !== "completed") {
        throw createError("First innings is missing or not completed", 409);
      }

      targetReached = updatedScore.runs > firstInnings.runs;
    }

    const matchSeq = nextSequence(match.lastBallSeq, "Match");
    const demoFeedSeq =
      match.demoFeedId === null
        ? null
        : nextSequence(feedState.lastSeq, "Demo feed");

    await tx.cricketMatch.update({
      where: { id: matchId },
      data: { lastBallSeq: matchSeq },
    });

    if (demoFeedSeq !== null) {
      await tx.demoFeedState.update({
        where: { id: match.demoFeedId },
        data: {
          lastSeq: demoFeedSeq,
          updatedAt: new Date(),
        },
      });
    }

    const ball = await tx.ball.create({
      data: {
        matchId,
        inningsId,
        matchSeq,
        demoFeedId: match.demoFeedId,
        demoFeedSeq,
        strikerPlayerId: playerAttribution?.strikerPlayerId ?? null,
        nonStrikerPlayerId: playerAttribution?.nonStrikerPlayerId ?? null,
        bowlerPlayerId: playerAttribution?.bowlerPlayerId ?? null,
        deliveryKind: delivery.deliveryKind,
        batterRuns: delivery.batterRuns,
        extraRuns: delivery.extraRuns,
        wickets: delivery.wickets,
      },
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

    const completed =
      updatedScore.wickets === 10 ||
      updatedScore.legalBalls === 120 ||
      targetReached;
    const completedAt = completed ? new Date() : null;
    const updatedInnings = await tx.innings.update({
      where: { id: inningsId },
      data: {
        runs: updatedScore.runs,
        wickets: updatedScore.wickets,
        legalBalls: updatedScore.legalBalls,
        ...(completed ? { status: "completed", completedAt } : {}),
      },
      select: {
        id: true,
        matchId: true,
        inningsNo: true,
        status: true,
        runs: true,
        wickets: true,
        legalBalls: true,
        completedAt: true,
      },
    });

    const overNo = overNumberForLegalBalls(innings.legalBalls);
    const overCompleted =
      delivery.deliveryKind === "legal" &&
      updatedScore.legalBalls > innings.legalBalls &&
      updatedScore.legalBalls % 6 === 0;
    if (overCompleted || completed) {
      await scoreCompletedOver(tx, inningsId, overNo);
    }

    return {
      ball: {
        ...ball,
        matchSeq: toSafeSequenceNumber(ball.matchSeq, "matchSeq"),
        demoFeedSeq:
          ball.demoFeedSeq === null
            ? null
            : toSafeSequenceNumber(ball.demoFeedSeq, "demoFeedSeq"),
        commentarySeq:
          ball.commentarySeq === null
            ? null
            : toSafeSequenceNumber(ball.commentarySeq, "commentarySeq"),
      },
      innings: {
        ...updatedInnings,
        ...updatedScore,
      },
    };
  });

  try {
    publishBall(result.ball);
  } catch (error) {
    console.error("Delivery committed but realtime publication failed:", error);
  }

  try {
    wakeCommentaryProcessor();
  } catch (error) {
    console.error("Delivery committed but commentary wake failed:", error);
  }

  return result;
}
