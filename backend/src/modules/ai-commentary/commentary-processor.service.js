import prisma from "../../config/database.js";
import { hasGeminiApiKey } from "../../shared/gemini.client.js";
import { publishCommentary } from "../realtime/socket.server.js";
import {
  DEFAULT_COMMENTARY_BATCH_SIZE,
  buildBallCommentaryFacts,
  buildDeterministicBallCommentary,
  generateBallCommentary,
  generateBatchBallCommentary,
  resolveBatchCommentaryLines,
} from "./commentary.service.js";

export const DEFAULT_MAX_ATTEMPTS = 3;
export const DEFAULT_LEASE_MS = 30_000;
export const DEFAULT_POLL_INTERVAL_MS = 1_000;
export const DEFAULT_RETRY_BACKOFF_MS = [5_000, 15_000];
export const DEFAULT_BATCH_SIZE = DEFAULT_COMMENTARY_BATCH_SIZE;

const DEMO_FEED_ID = "demo";
const MAX_SEQUENCE = 9_007_199_254_740_991n;

let activeProcessor = null;

function createRuntimeMetrics() {
  return {
    deliveriesCollected: 0,
    batchesSubmitted: 0,
    batchesSucceeded: 0,
    batchesFailed: 0,
    partialBatchesFlushed: 0,
    retriesScheduled: 0,
    aiLinesAccepted: 0,
    fallbackLinesUsed: 0,
    fallbackBatchesUsed: 0,
    invalidAiLinesReplaced: 0,
    lastBatchLatencyMs: null,
  };
}

export function wakeCommentaryProcessor(options = {}) {
  if (!activeProcessor) {
    return;
  }
  activeProcessor.trigger(options);
}

function nextSequence(currentValue, name) {
  if (
    typeof currentValue !== "bigint" ||
    currentValue < 0n ||
    currentValue >= MAX_SEQUENCE
  ) {
    throw new Error(`${name} commentary sequence counter is out of range`);
  }
  return currentValue + 1n;
}

function retryDelayForAttempt(attempts, backoffMs) {
  const index = Math.min(Math.max(attempts - 1, 0), backoffMs.length - 1);
  return backoffMs[index];
}

function isBatchFlushEligible({
  claimedCount,
  batchSize,
  flushPartial,
  matchStatus,
  inningsStatus,
  isNonCurrentDemoMatch,
  hasRetryAttempt,
}) {
  if (claimedCount >= batchSize) {
    return { eligible: true, partial: false };
  }
  if (claimedCount === 0) {
    return { eligible: false, partial: false };
  }
  const shouldFlush =
    flushPartial === true ||
    inningsStatus === "completed" ||
    matchStatus === "completed" ||
    isNonCurrentDemoMatch === true ||
    hasRetryAttempt === true;
  return { eligible: shouldFlush, partial: shouldFlush };
}

async function claimNextExhaustedBatch(
  client,
  { maxAttempts, leaseMs, batchSize },
) {
  return client.$transaction(async (tx) => {
    const groups = await tx.$queryRaw`
      SELECT
        b."match_id" AS "matchId",
        b."innings_id" AS "inningsId",
        m."demo_feed_id" AS "demoFeedId"
      FROM "ball" AS b
      INNER JOIN "cricket_match" AS m ON m."id" = b."match_id"
      WHERE b."commentary_status" = 'pending'
        AND b."commentary_attempts" >= ${maxAttempts}
        AND b."commentary_next_attempt_at" <= NOW()
      GROUP BY b."match_id", b."innings_id", m."demo_feed_id"
      ORDER BY MIN(b."delivered_at") ASC
      LIMIT 10
    `;

    for (const group of groups) {
      if (batchSize > 1) {
        const lockRows = await tx.$queryRaw`
          SELECT pg_try_advisory_xact_lock(hashtextextended(${group.inningsId}, 0)) AS "locked"
        `;
        if (!lockRows[0]?.locked) {
          continue;
        }
      }

      const candidates = await tx.$queryRaw`
        SELECT
          "id",
          "match_id" AS "matchId",
          "innings_id" AS "inningsId",
          "match_seq" AS "matchSeq",
          "demo_feed_id" AS "demoFeedId",
          "commentary_attempts" AS "commentaryAttempts"
        FROM "ball"
        WHERE "match_id" = ${group.matchId}::uuid
          AND "innings_id" = ${group.inningsId}::uuid
          AND "commentary_status" = 'pending'
          AND "commentary_attempts" >= ${maxAttempts}
          AND "commentary_next_attempt_at" <= NOW()
        ORDER BY "match_seq" ASC
        LIMIT ${batchSize}
        FOR UPDATE SKIP LOCKED
      `;

      if (candidates.length === 0) {
        continue;
      }

      if (batchSize > 1) {
        // Cross-batch ordering guard: never commit exhausted fallback for a
        // later batch while any earlier delivery in the same innings is still
        // pending (in flight, backing off, due, or exhausted ahead of it).
        // Completed and terminally failed rows do not block.
        const earlierActive = await tx.$queryRaw`
          SELECT 1
          FROM "ball"
          WHERE "match_id" = ${group.matchId}::uuid
            AND "innings_id" = ${group.inningsId}::uuid
            AND "commentary_status" = 'pending'
            AND "match_seq" < ${candidates[0].matchSeq}
          LIMIT 1
        `;
        if (earlierActive.length > 0) {
          continue;
        }
      }

      // Bump lease using configured leaseMs while fallback transaction commits
      // so concurrent sweepers do not race on the same exhausted rows.
      const ids = candidates.map((row) => row.id);
      const leased = await tx.$queryRaw`
        UPDATE "ball"
        SET "commentary_next_attempt_at" =
          NOW() + ((${leaseMs}::double precision / 1000.0) * INTERVAL '1 second')
        WHERE "id" = ANY(${ids}::uuid[])
        RETURNING
          "id",
          "match_id" AS "matchId",
          "innings_id" AS "inningsId",
          "match_seq" AS "matchSeq",
          "demo_feed_id" AS "demoFeedId",
          "commentary_attempts" AS "commentaryAttempts"
      `;

      leased.sort((a, b) =>
        a.matchSeq < b.matchSeq ? -1 : a.matchSeq > b.matchSeq ? 1 : 0,
      );
      return {
        matchId: group.matchId,
        inningsId: group.inningsId,
        demoFeedId: group.demoFeedId,
        partial: true,
        balls: leased,
      };
    }

    return null;
  });
}

async function fallbackExhaustedPending(
  client,
  { maxAttempts, leaseMs, batchSize, publish, logger, metrics },
) {
  // Loop boundedly so startup/recovery completes any expired exhausted rows
  // using deterministic fact-based commentary instead of marking them failed.
  while (true) {
    const batch = await claimNextExhaustedBatch(client, {
      maxAttempts,
      leaseMs,
      batchSize,
    });
    if (!batch) {
      return;
    }

    let loaded;
    try {
      loaded = await loadBallsForBatch(
        client,
        batch.balls.map((b) => b.id),
        batch.inningsId,
        batch.balls[0].matchSeq,
      );
    } catch (error) {
      logger.warn?.(
        `Exhausted commentary fallback deferred for match ${batch.matchId}: could not load persisted delivery facts`,
        error?.message,
      );
      // Leave rows pending with the leased commentary_next_attempt_at so a
      // later sweep retries loading facts without a tight loop.
      return;
    }
    if (loaded.balls.length === 0) {
      continue;
    }

    const fallbackBySeq = new Map();
    for (const { row, over } of loaded.balls) {
      const facts = buildBallCommentaryFacts(row, {
        includeBatchFields: true,
        over,
      });
      fallbackBySeq.set(
        facts.deliverySeq,
        buildDeterministicBallCommentary(facts),
      );
    }

    const completed = await persistCompletedBatchCommentary(
      client,
      batch,
      fallbackBySeq,
    );
    if (completed.length === 0) {
      continue;
    }

    if (metrics) {
      metrics.fallbackBatchesUsed += 1;
      metrics.fallbackLinesUsed += completed.length;
    }
    logger.warn?.(
      `Commentary batch (${completed.length} exhausted deliver${completed.length === 1 ? "y" : "ies"}, match ${batch.matchId}): persisted deterministic fallback`,
    );

    for (const ball of completed) {
      try {
        publish(ball);
      } catch (error) {
        logger.error(
          "Fallback commentary committed but realtime publication failed:",
          error,
        );
      }
    }
  }
}

export async function getCommentaryQueueMetrics(
  client = prisma,
  runtimeMetrics = null,
) {
  const [pendingRows, failedRows] = await Promise.all([
    client.$queryRaw`
      SELECT
        COUNT(*)::int AS "pendingCount",
        EXTRACT(EPOCH FROM (NOW() - MIN("delivered_at")))::double precision AS "oldestPendingAgeSeconds"
      FROM "ball"
      WHERE "commentary_status" = 'pending'
    `,
    client.$queryRaw`
      SELECT COUNT(*)::int AS "failedCount"
      FROM "ball"
      WHERE "commentary_status" = 'failed'
    `,
  ]);

  const pendingRow = pendingRows[0] ?? {};
  const failedRow = failedRows[0] ?? {};
  const rawAge = pendingRow.oldestPendingAgeSeconds;

  return {
    pendingCount: pendingRow.pendingCount ?? 0,
    failedCount: failedRow.failedCount ?? 0,
    oldestPendingAgeSeconds:
      rawAge === null || rawAge === undefined
        ? null
        : Math.max(0, Number(rawAge.toFixed(2))),
    ...(runtimeMetrics ? { ...runtimeMetrics } : {}),
  };
}

/**
 * Atomically claim a batch of up to `batchSize` consecutive due pending balls
 * sharing the same `(match_id, innings_id)` scope.
 *
 * A partial batch (< `batchSize`) is only claimed when a flush condition holds
 * (innings completed, match completed, demo match transitioned, retrying a
 * previously attempted ball, or explicit graceful shutdown flush). When not
 * eligible yet, no rows are updated and zero attempts are consumed.
 */
async function claimNextDueBatch(
  client,
  { maxAttempts, leaseMs, batchSize, flushPartial = false },
) {
  return client.$transaction(async (tx) => {
    const groups = await tx.$queryRaw`
      SELECT
        b."match_id" AS "matchId",
        b."innings_id" AS "inningsId",
        m."status" AS "matchStatus",
        m."demo_feed_id" AS "demoFeedId",
        i."status" AS "inningsStatus",
        d."current_match_id" AS "demoCurrentMatchId"
      FROM "ball" AS b
      INNER JOIN "cricket_match" AS m ON m."id" = b."match_id"
      INNER JOIN "innings" AS i ON i."id" = b."innings_id"
      LEFT JOIN "demo_feed_state" AS d ON d."id" = m."demo_feed_id"
      WHERE b."commentary_status" = 'pending'
        AND b."commentary_next_attempt_at" <= NOW()
        AND b."commentary_attempts" < ${maxAttempts}
      GROUP BY
        b."match_id",
        b."innings_id",
        m."status",
        m."demo_feed_id",
        i."status",
        d."current_match_id"
      ORDER BY MIN(b."commentary_next_attempt_at") ASC, MIN(b."delivered_at") ASC
      LIMIT 10
    `;

    for (const group of groups) {
      if (batchSize > 1) {
        // Serialize batch claiming per (match, innings) without blocking so two
        // concurrent claimers cannot race past an earlier in-flight batch.
        const lockRows = await tx.$queryRaw`
          SELECT pg_try_advisory_xact_lock(hashtextextended(${group.inningsId}, 0)) AS "locked"
        `;
        if (!lockRows[0]?.locked) {
          continue;
        }
      }

      const candidates =
        batchSize === 1
          ? await tx.$queryRaw`
              SELECT
                "id",
                "match_id" AS "matchId",
                "innings_id" AS "inningsId",
                "match_seq" AS "matchSeq",
                "demo_feed_id" AS "demoFeedId",
                "commentary_attempts" AS "commentaryAttempts"
              FROM "ball"
              WHERE "match_id" = ${group.matchId}::uuid
                AND "innings_id" = ${group.inningsId}::uuid
                AND "commentary_status" = 'pending'
                AND "commentary_next_attempt_at" <= NOW()
                AND "commentary_attempts" < ${maxAttempts}
              ORDER BY "commentary_next_attempt_at" ASC, "delivered_at" ASC, "match_seq" ASC
              LIMIT 1
              FOR UPDATE SKIP LOCKED
            `
          : await tx.$queryRaw`
              SELECT
                "id",
                "match_id" AS "matchId",
                "innings_id" AS "inningsId",
                "match_seq" AS "matchSeq",
                "demo_feed_id" AS "demoFeedId",
                "commentary_attempts" AS "commentaryAttempts"
              FROM "ball"
              WHERE "match_id" = ${group.matchId}::uuid
                AND "innings_id" = ${group.inningsId}::uuid
                AND "commentary_status" = 'pending'
                AND "commentary_next_attempt_at" <= NOW()
                AND "commentary_attempts" < ${maxAttempts}
              ORDER BY "match_seq" ASC
              LIMIT ${batchSize}
              FOR UPDATE SKIP LOCKED
            `;

      if (candidates.length === 0) {
        continue;
      }

      if (batchSize > 1) {
        // Cross-batch ordering guard: never claim/publish deliveries 7-12 while
        // an earlier pending batch (e.g. 1-6) in the same innings is still in
        // flight or awaiting retry. Permanently failed rows do not block.
        const earlierActive = await tx.$queryRaw`
          SELECT 1
          FROM "ball"
          WHERE "match_id" = ${group.matchId}::uuid
            AND "innings_id" = ${group.inningsId}::uuid
            AND "commentary_status" = 'pending'
            AND "commentary_attempts" < ${maxAttempts}
            AND "commentary_next_attempt_at" > NOW()
            AND "match_seq" < ${candidates[0].matchSeq}
          LIMIT 1
        `;
        if (earlierActive.length > 0) {
          continue;
        }
      }

      const isNonCurrentDemoMatch =
        group.demoFeedId !== null &&
        group.demoCurrentMatchId !== group.matchId;
      const hasRetryAttempt = candidates.some(
        (row) => row.commentaryAttempts >= 1,
      );
      const decision = isBatchFlushEligible({
        claimedCount: candidates.length,
        batchSize,
        flushPartial,
        matchStatus: group.matchStatus,
        inningsStatus: group.inningsStatus,
        isNonCurrentDemoMatch,
        hasRetryAttempt,
      });

      if (!decision.eligible) {
        continue;
      }

      const ids = candidates.map((row) => row.id);
      const leased = await tx.$queryRaw`
        UPDATE "ball"
        SET
          "commentary_attempts" = "commentary_attempts" + 1,
          "commentary_next_attempt_at" =
            NOW() + ((${leaseMs}::double precision / 1000.0) * INTERVAL '1 second')
        WHERE "id" = ANY(${ids}::uuid[])
        RETURNING
          "id",
          "match_id" AS "matchId",
          "innings_id" AS "inningsId",
          "match_seq" AS "matchSeq",
          "demo_feed_id" AS "demoFeedId",
          "commentary_attempts" AS "commentaryAttempts"
      `;

      leased.sort((a, b) => (a.matchSeq < b.matchSeq ? -1 : a.matchSeq > b.matchSeq ? 1 : 0));
      return {
        matchId: group.matchId,
        inningsId: group.inningsId,
        demoFeedId: group.demoFeedId,
        partial: decision.partial,
        balls: leased,
      };
    }

    return null;
  });
}

async function loadBallsForBatch(client, ballIds, inningsId, firstMatchSeq) {
  const [rows, priorLegalBalls, roster] = await Promise.all([
    client.ball.findMany({
      where: { id: { in: ballIds } },
      orderBy: { matchSeq: "asc" },
      select: {
        id: true,
        matchId: true,
        inningsId: true,
        matchSeq: true,
        demoFeedId: true,
        deliveryKind: true,
        batterRuns: true,
        extraRuns: true,
        wickets: true,
        match: {
          select: { sideAName: true, sideBName: true },
        },
        owningInnings: {
          select: { inningsNo: true, battingSide: true },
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
    }),
    client.ball.count({
      where: {
        inningsId,
        matchSeq: { lt: firstMatchSeq },
        deliveryKind: "legal",
      },
    }),
    client.player.findMany({
      select: { displayName: true },
    }),
  ]);

  let legalCount = priorLegalBalls;
  return {
    balls: rows.map((row) => {
      const isLegal = row.deliveryKind === "legal";
      const overNo = Math.floor(legalCount / 6) + 1;
      const ballInOver = isLegal ? (legalCount % 6) + 1 : legalCount % 6;
      if (isLegal) {
        legalCount += 1;
      }
      return {
        row,
        over: `${overNo}.${ballInOver}`,
      };
    }),
    knownPlayerNames: roster.map((player) => player.displayName),
  };
}

async function persistCompletedBatchCommentary(
  client,
  batch,
  commentaryBySeq,
) {
  return client.$transaction(async (tx) => {
    // Parent-first lock order matches delivery, prediction, and transition paths:
    // demo: demo_feed_state -> cricket_match -> ball
    // non-demo: cricket_match -> ball
    if (batch.demoFeedId !== null) {
      const feedLocks = await tx.$queryRaw`
        SELECT "id"
        FROM "demo_feed_state"
        WHERE "id" = ${batch.demoFeedId}
        FOR UPDATE
      `;
      if (feedLocks.length === 0) {
        throw new Error(
          "Demo feed state is unavailable for commentary sequence allocation",
        );
      }

      await tx.$queryRaw`
        SELECT "id"
        FROM "cricket_match"
        WHERE "id" = ${batch.matchId}::uuid
        FOR KEY SHARE
      `;
    } else {
      const matchLocks = await tx.$queryRaw`
        SELECT "id"
        FROM "cricket_match"
        WHERE "id" = ${batch.matchId}::uuid
        FOR UPDATE
      `;
      if (matchLocks.length === 0) {
        throw new Error("Match not found for commentary sequence allocation");
      }
    }

    const ballIds = batch.balls.map((b) => b.id);
    const lockedRows = await tx.$queryRaw`
      SELECT
        "id",
        "match_seq" AS "matchSeq",
        "commentary_status" AS "commentaryStatus",
        "demo_feed_id" AS "demoFeedId"
      FROM "ball"
      WHERE "id" = ANY(${ballIds}::uuid[])
      ORDER BY "match_seq" ASC
      FOR UPDATE
    `;

    // Stale worker protection: only complete balls still in `pending`.
    const stillPending = lockedRows.filter(
      (row) => row.commentaryStatus === "pending",
    );
    if (stillPending.length === 0) {
      return [];
    }

    let currentCounter;
    if (batch.demoFeedId !== null) {
      if (batch.demoFeedId !== DEMO_FEED_ID) {
        throw new Error("Unsupported demo feed id on ball batch");
      }
      const feed = await tx.demoFeedState.findUnique({
        where: { id: batch.demoFeedId },
        select: { lastCommentarySeq: true },
      });
      currentCounter = feed.lastCommentarySeq;
    } else {
      const match = await tx.cricketMatch.findUnique({
        where: { id: batch.matchId },
        select: { lastCommentarySeq: true },
      });
      currentCounter = match.lastCommentarySeq;
    }

    const completedBalls = [];
    for (const locked of stillPending) {
      const deliverySeq = Number(locked.matchSeq);
      const line = commentaryBySeq.get(deliverySeq);
      if (typeof line !== "string" || line.length === 0) {
        throw new Error(
          `Missing validated commentary for deliverySeq ${deliverySeq}`,
        );
      }
      currentCounter = nextSequence(
        currentCounter,
        batch.demoFeedId !== null ? "Demo feed" : "Match",
      );
      const updated = await tx.ball.update({
        where: { id: locked.id },
        data: {
          commentary: line,
          commentaryStatus: "completed",
          commentarySeq: currentCounter,
        },
        select: {
          id: true,
          matchId: true,
          demoFeedId: true,
          matchSeq: true,
          demoFeedSeq: true,
          commentary: true,
          commentaryStatus: true,
          commentarySeq: true,
        },
      });
      completedBalls.push(updated);
    }

    if (batch.demoFeedId !== null) {
      await tx.demoFeedState.update({
        where: { id: batch.demoFeedId },
        data: { lastCommentarySeq: currentCounter, updatedAt: new Date() },
      });
    } else {
      await tx.cricketMatch.update({
        where: { id: batch.matchId },
        data: { lastCommentarySeq: currentCounter },
      });
    }

    return completedBalls;
  });
}

async function recordBatchCommentaryFailure(
  client,
  batch,
  error,
  fallbackBySeq,
  { maxAttempts, retryBackoffMs },
) {
  const needsParentLock =
    fallbackBySeq instanceof Map &&
    fallbackBySeq.size > 0 &&
    (error?.transient === false ||
      batch.balls.some((ball) => ball.commentaryAttempts >= maxAttempts));

  return client.$transaction(async (tx) => {
    // Preserve parent-first lock order whenever fallback sequence allocation
    // may occur inside this transaction.
    if (needsParentLock) {
      if (batch.demoFeedId !== null) {
        const feedLocks = await tx.$queryRaw`
          SELECT "id"
          FROM "demo_feed_state"
          WHERE "id" = ${batch.demoFeedId}
          FOR UPDATE
        `;
        if (feedLocks.length === 0) {
          throw new Error(
            "Demo feed state is unavailable for commentary sequence allocation",
          );
        }
        await tx.$queryRaw`
          SELECT "id"
          FROM "cricket_match"
          WHERE "id" = ${batch.matchId}::uuid
          FOR KEY SHARE
        `;
      } else {
        const matchLocks = await tx.$queryRaw`
          SELECT "id"
          FROM "cricket_match"
          WHERE "id" = ${batch.matchId}::uuid
          FOR UPDATE
        `;
        if (matchLocks.length === 0) {
          throw new Error("Match not found for commentary sequence allocation");
        }
      }
    }

    const ballIds = batch.balls.map((b) => b.id);
    const lockedRows = await tx.$queryRaw`
      SELECT
        "id",
        "match_seq" AS "matchSeq",
        "commentary_status" AS "commentaryStatus",
        "commentary_attempts" AS "commentaryAttempts"
      FROM "ball"
      WHERE "id" = ANY(${ballIds}::uuid[])
      ORDER BY "match_seq" ASC
      FOR UPDATE
    `;

    const pendingLocked = lockedRows.filter(
      (locked) => locked.commentaryStatus === "pending",
    );
    if (pendingLocked.length === 0) {
      return { outcomes: [], fallbackBalls: [] };
    }

    let currentCounter = null;
    const ensureCounter = async () => {
      if (currentCounter !== null) {
        return;
      }
      if (batch.demoFeedId !== null) {
        if (batch.demoFeedId !== DEMO_FEED_ID) {
          throw new Error("Unsupported demo feed id on ball batch");
        }
        const feed = await tx.demoFeedState.findUnique({
          where: { id: batch.demoFeedId },
          select: { lastCommentarySeq: true },
        });
        currentCounter = feed.lastCommentarySeq;
      } else {
        const match = await tx.cricketMatch.findUnique({
          where: { id: batch.matchId },
          select: { lastCommentarySeq: true },
        });
        currentCounter = match.lastCommentarySeq;
      }
    };

    const outcomes = [];
    const fallbackBalls = [];
    for (const locked of pendingLocked) {
      const permanent =
        error?.transient === false || locked.commentaryAttempts >= maxAttempts;
      if (permanent) {
        const deliverySeq = Number(locked.matchSeq);
        const fallbackLine = fallbackBySeq?.get(deliverySeq);
        if (typeof fallbackLine === "string" && fallbackLine.length > 0 && needsParentLock) {
          await ensureCounter();
          currentCounter = nextSequence(
            currentCounter,
            batch.demoFeedId !== null ? "Demo feed" : "Match",
          );
          const updated = await tx.ball.update({
            where: { id: locked.id },
            data: {
              commentary: fallbackLine,
              commentaryStatus: "completed",
              commentarySeq: currentCounter,
            },
            select: {
              id: true,
              matchId: true,
              demoFeedId: true,
              matchSeq: true,
              demoFeedSeq: true,
              commentary: true,
              commentaryStatus: true,
              commentarySeq: true,
            },
          });
          fallbackBalls.push(updated);
          outcomes.push({ id: locked.id, status: "fallback" });
        } else {
          await tx.$executeRaw`
            UPDATE "ball"
            SET "commentary_status" = 'failed'
            WHERE "id" = ${locked.id}::uuid
              AND "commentary_status" = 'pending'
          `;
          outcomes.push({ id: locked.id, status: "failed" });
        }
      } else {
        const delayMs = retryDelayForAttempt(
          locked.commentaryAttempts,
          retryBackoffMs,
        );
        await tx.$executeRaw`
          UPDATE "ball"
          SET "commentary_next_attempt_at" =
            NOW() + ((${delayMs}::double precision / 1000.0) * INTERVAL '1 second')
          WHERE "id" = ${locked.id}::uuid
            AND "commentary_status" = 'pending'
        `;
        outcomes.push({ id: locked.id, status: "retry", delayMs });
      }
    }

    if (fallbackBalls.length > 0) {
      if (batch.demoFeedId !== null) {
        await tx.demoFeedState.update({
          where: { id: batch.demoFeedId },
          data: { lastCommentarySeq: currentCounter, updatedAt: new Date() },
        });
      } else {
        await tx.cricketMatch.update({
          where: { id: batch.matchId },
          data: { lastCommentarySeq: currentCounter },
        });
      }
    }

    return { outcomes, fallbackBalls };
  });
}

function normalizeGeneratorResolution(rawResult, factsList, knownPlayerNames) {
  if (
    rawResult &&
    typeof rawResult === "object" &&
    !Array.isArray(rawResult) &&
    rawResult.lines instanceof Map &&
    typeof rawResult.aiCount === "number" &&
    typeof rawResult.fallbackCount === "number"
  ) {
    return rawResult;
  }
  return resolveBatchCommentaryLines(rawResult, factsList, {
    knownPlayerNames,
  });
}

/**
 * Claim and process one batch (up to `batchSize`, default 6) of consecutive
 * pending deliveries sharing the same `(match_id, innings_id)` scope.
 */
export async function processNextPendingBatch(options = {}) {
  const client = options.client ?? prisma;
  const hasCustomBatchGenerator =
    typeof options.generateBatchCommentary === "function";
  const generateBatch =
    options.generateBatchCommentary ?? generateBatchBallCommentary;
  const publish = options.publishCommentary ?? publishCommentary;
  const logger = options.logger ?? console;
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  const retryBackoffMs = options.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS;
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  const flushPartial = options.flushPartial === true;
  const metrics = options.metrics ?? null;

  await fallbackExhaustedPending(client, {
    maxAttempts,
    leaseMs,
    batchSize,
    publish,
    logger,
    metrics,
  });

  const batch = await claimNextDueBatch(client, {
    maxAttempts,
    leaseMs,
    batchSize,
    flushPartial,
  });
  if (!batch) {
    return null;
  }

  if (metrics) {
    metrics.deliveriesCollected += batch.balls.length;
    metrics.batchesSubmitted += 1;
    if (batch.partial) {
      metrics.partialBatchesFlushed += 1;
    }
  }

  const startedAt = Date.now();
  let resolution;
  let fallbackBySeq = new Map();
  let factsLoaded = false;
  let knownPlayerNames = [];
  let factsList = [];

  try {
    const loaded = await loadBallsForBatch(
      client,
      batch.balls.map((b) => b.id),
      batch.inningsId,
      batch.balls[0].matchSeq,
    );
    if (loaded.balls.length === 0) {
      return { status: "missing", ballIds: batch.balls.map((b) => b.id) };
    }

    knownPlayerNames = loaded.knownPlayerNames;
    factsList = loaded.balls.map(({ row, over }) =>
      buildBallCommentaryFacts(row, { includeBatchFields: true, over }),
    );
    fallbackBySeq = new Map(
      factsList.map((facts) => [
        facts.deliverySeq,
        buildDeterministicBallCommentary(facts),
      ]),
    );
    factsLoaded = true;

    const rawResult = hasCustomBatchGenerator
      ? await generateBatch(factsList)
      : await generateBatch(factsList, {
          allowLineFallback: true,
          knownPlayerNames,
        });
    resolution = normalizeGeneratorResolution(
      rawResult,
      factsList,
      knownPlayerNames,
    );
  } catch (error) {
    if (metrics) {
      metrics.lastBatchLatencyMs = Date.now() - startedAt;
      metrics.batchesFailed += 1;
    }

    // Never terminally mark rows failed when loadBallsForBatch() failed before
    // persisted facts were available. Keep pending with bounded backoff so the
    // exhausted fallback sweeper retries loading facts after DB recovery.
    if (!factsLoaded) {
      const deferDelayMs = retryDelayForAttempt(
        retryBackoffMs.length,
        retryBackoffMs,
      );
      let deferOutcomes = [];
      try {
        deferOutcomes = await client.$transaction(async (tx) => {
          const ballIds = batch.balls.map((b) => b.id);
          const lockedRows = await tx.$queryRaw`
            SELECT "id", "commentary_status" AS "commentaryStatus"
            FROM "ball"
            WHERE "id" = ANY(${ballIds}::uuid[])
            ORDER BY "match_seq" ASC
            FOR UPDATE
          `;
          const rows = [];
          for (const locked of lockedRows) {
            if (locked.commentaryStatus !== "pending") {
              continue;
            }
            await tx.$executeRaw`
              UPDATE "ball"
              SET "commentary_next_attempt_at" =
                NOW() + ((${deferDelayMs}::double precision / 1000.0) * INTERVAL '1 second')
              WHERE "id" = ${locked.id}::uuid
                AND "commentary_status" = 'pending'
            `;
            rows.push({ id: locked.id, status: "retry", delayMs: deferDelayMs });
          }
          return rows;
        });
      } catch (deferError) {
        logger.warn?.(
          `Commentary batch (${batch.balls.length} deliveries, match ${batch.matchId}): could not update retry timer after fact-load error; existing lease remains active`,
          deferError?.message,
        );
        return {
          status: "retry",
          partial: batch.partial,
          ballIds: batch.balls.map((b) => b.id),
          outcomes: [],
        };
      }
      if (metrics && deferOutcomes.length > 0) {
        metrics.retriesScheduled += deferOutcomes.length;
      }
      logger.warn?.(
        `Commentary batch (${batch.balls.length} deliveries, match ${batch.matchId}): deferred due to fact-load error`,
      );
      return {
        status: deferOutcomes.length > 0 ? "retry" : "stale",
        partial: batch.partial,
        ballIds: batch.balls.map((b) => b.id),
        outcomes: deferOutcomes,
      };
    }

    const { outcomes, fallbackBalls } = await recordBatchCommentaryFailure(
      client,
      batch,
      error,
      fallbackBySeq,
      {
        maxAttempts,
        retryBackoffMs,
      },
    );

    if (fallbackBalls.length > 0) {
      if (metrics) {
        metrics.fallbackBatchesUsed += 1;
        metrics.fallbackLinesUsed += fallbackBalls.length;
      }
      logger.warn?.(
        `Commentary batch (${batch.balls.length} deliveries, match ${batch.matchId}): AI failed; persisted deterministic fallback for ${fallbackBalls.length} deliver${fallbackBalls.length === 1 ? "y" : "ies"}`,
      );
      for (const ball of fallbackBalls) {
        try {
          publish(ball);
        } catch (publishError) {
          logger.error(
            "Fallback commentary committed but realtime publication failed:",
            publishError,
          );
        }
      }
      return {
        status: "completed",
        source: "fallback",
        partial: batch.partial,
        aiCount: 0,
        fallbackCount: fallbackBalls.length,
        balls: fallbackBalls,
        outcomes,
      };
    }

    const retryCount = outcomes.filter((o) => o.status === "retry").length;
    if (metrics && retryCount > 0) {
      metrics.retriesScheduled += retryCount;
    }
    const anyFailed = outcomes.some((o) => o.status === "failed");
    const status = anyFailed
      ? "failed"
      : retryCount > 0
        ? "retry"
        : "skipped";
    logger.warn?.(
      `Commentary batch (${batch.balls.length} deliveries, match ${batch.matchId}) failed: ${status}`,
    );
    return {
      status,
      partial: batch.partial,
      ballIds: batch.balls.map((b) => b.id),
      outcomes,
    };
  }

  if (metrics) {
    metrics.lastBatchLatencyMs = Date.now() - startedAt;
  }

  const completed = await persistCompletedBatchCommentary(
    client,
    batch,
    resolution.lines,
  );
  if (completed.length === 0) {
    return {
      status: "stale",
      partial: batch.partial,
      ballIds: batch.balls.map((b) => b.id),
    };
  }

  if (metrics) {
    metrics.batchesSucceeded += 1;
    metrics.aiLinesAccepted += resolution.aiCount;
    if (resolution.fallbackCount > 0) {
      metrics.fallbackLinesUsed += resolution.fallbackCount;
      metrics.invalidAiLinesReplaced += resolution.fallbackCount;
    }
  }
  if (resolution.fallbackCount > 0) {
    const reasons = resolution.replacementReasons
      .map((item) => `#${item.deliverySeq}:${item.reason}`)
      .join(", ");
    logger.warn?.(
      `Commentary batch (${completed.length} deliveries, match ${batch.matchId}): replaced ${resolution.fallbackCount} invalid AI line(s) with deterministic fallback (${reasons})`,
    );
  }

  for (const ball of completed) {
    try {
      publish(ball);
    } catch (error) {
      logger.error(
        "Commentary committed but realtime publication failed:",
        error,
      );
    }
  }

  return {
    status: "completed",
    source: resolution.source,
    partial: batch.partial,
    aiCount: resolution.aiCount,
    fallbackCount: resolution.fallbackCount,
    balls: completed,
  };
}

/**
 * Backward-compatible single-delivery helper preserved for existing callers
 * and focused single-ball tests. Uses the exact same lease, stale-worker,
 * parent-first sequence allocation, and post-commit publish guarantees.
 */
export async function processNextPendingBall(options = {}) {
  const generateCommentary = options.generateCommentary ?? generateBallCommentary;
  const result = await processNextPendingBatch({
    ...options,
    batchSize: 1,
    flushPartial: true,
    generateBatchCommentary: async (factsList) => {
      const single = factsList[0];
      const line = await generateCommentary(single);
      return new Map([[single.deliverySeq, line]]);
    },
  });
  if (!result) {
    return null;
  }
  if (result.status === "completed") {
    return {
      status: "completed",
      ball: result.balls[0],
      source: result.source,
      aiCount: result.aiCount,
      fallbackCount: result.fallbackCount,
    };
  }
  if (result.status === "missing") {
    return { status: "missing", ballId: result.ballIds[0] };
  }
  return { status: result.status, ballId: result.ballIds?.[0] };
}

export async function startCommentaryProcessor(options = {}) {
  if (activeProcessor) {
    throw new Error("Commentary processor is already running in this process");
  }

  const client = options.client ?? prisma;
  const logger = options.logger ?? console;
  const enabled =
    options.enabled ?? process.env.COMMENTARY_PROCESSOR_ENABLED !== "false";
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const retryBackoffMs = options.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS;
  const batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
  const flushOnShutdown = options.flushOnShutdown ?? true;
  const runtimeMetrics = createRuntimeMetrics();

  const hasInjectedGenerator =
    typeof options.generateBatchCommentary === "function" ||
    typeof options.generateCommentary === "function";

  // Allow legacy single-ball generator injection to continue working in tests.
  const resolvedBatchGenerator =
    typeof options.generateBatchCommentary === "function"
      ? options.generateBatchCommentary
      : typeof options.generateCommentary === "function"
        ? async (factsList) => {
            const out = new Map();
            for (const facts of factsList) {
              out.set(facts.deliverySeq, await options.generateCommentary(facts));
            }
            return out;
          }
        : undefined;

  const effectiveBatchSize =
    typeof options.generateBatchCommentary === "function"
      ? batchSize
      : typeof options.generateCommentary === "function"
        ? (options.batchSize ?? 1)
        : batchSize;

  const noopHandle = {
    paused: false,
    trigger() {},
    async drain() {},
    async getMetrics() {
      return getCommentaryQueueMetrics(client, runtimeMetrics);
    },
    async stop() {},
  };

  if (!enabled) {
    return noopHandle;
  }

  if (!hasInjectedGenerator && !hasGeminiApiKey(options.apiKey)) {
    logger.warn?.(
      "Commentary processor paused: GEMINI_API_KEY is not configured; pending balls will remain queued until configured.",
    );
    return { ...noopHandle, paused: true };
  }

  await fallbackExhaustedPending(client, {
    maxAttempts,
    leaseMs,
    batchSize: effectiveBatchSize,
    publish: options.publishCommentary ?? publishCommentary,
    logger,
    metrics: runtimeMetrics,
  });

  let stopped = false;
  let dirty = false;
  let pendingFlushPartial = false;
  let timer = null;
  let currentRun = null;

  const runLoop = async () => {
    try {
      while (!stopped) {
        const flushNow = pendingFlushPartial;
        dirty = false;
        pendingFlushPartial = false;
        const outcome = await processNextPendingBatch({
          client,
          generateBatchCommentary: resolvedBatchGenerator,
          publishCommentary: options.publishCommentary,
          logger,
          maxAttempts,
          leaseMs,
          retryBackoffMs,
          batchSize: effectiveBatchSize,
          flushPartial: flushNow,
          metrics: runtimeMetrics,
        });
        if (!outcome && !dirty) {
          break;
        }
      }
    } catch (error) {
      logger.error("Commentary processor iteration failed:", error);
    } finally {
      currentRun = null;
      if (dirty && !stopped) {
        trigger();
      }
    }
  };

  const trigger = (triggerOptions = {}) => {
    if (stopped) {
      return;
    }
    if (triggerOptions?.flushPartial === true) {
      pendingFlushPartial = true;
    }
    if (currentRun) {
      dirty = true;
      return;
    }
    currentRun = runLoop();
  };

  const processor = {
    paused: false,
    trigger,
    async drain(drainOptions = {}) {
      trigger({ flushPartial: drainOptions.flushPartial === true });
      while (currentRun) {
        await currentRun;
      }
    },
    async getMetrics() {
      return getCommentaryQueueMetrics(client, runtimeMetrics);
    },
    async stop() {
      if (stopped) {
        if (currentRun) {
          await currentRun;
        }
        return;
      }
      stopped = true;
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      if (activeProcessor === processor) {
        activeProcessor = null;
      }
      if (currentRun) {
        await currentRun;
      }
      if (flushOnShutdown) {
        try {
          let outcome;
          do {
            outcome = await processNextPendingBatch({
              client,
              generateBatchCommentary: resolvedBatchGenerator,
              publishCommentary: options.publishCommentary,
              logger,
              maxAttempts,
              leaseMs,
              retryBackoffMs,
              batchSize: effectiveBatchSize,
              flushPartial: true,
              metrics: runtimeMetrics,
            });
          } while (outcome && outcome.status === "completed");
        } catch (error) {
          logger.error("Shutdown partial commentary flush failed:", error);
        }
      }
    },
  };

  activeProcessor = processor;
  timer = setInterval(trigger, pollIntervalMs);
  timer.unref?.();
  trigger();

  return processor;
}
