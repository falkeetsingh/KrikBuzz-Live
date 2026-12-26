import prisma from "../../config/database.js";
import { hasGeminiApiKey } from "../../shared/gemini.client.js";
import { publishCommentary } from "../realtime/socket.server.js";
import {
  buildBallCommentaryFacts,
  generateBallCommentary,
} from "./commentary.service.js";

export const DEFAULT_MAX_ATTEMPTS = 3;
export const DEFAULT_LEASE_MS = 30_000;
export const DEFAULT_POLL_INTERVAL_MS = 1_000;
export const DEFAULT_RETRY_BACKOFF_MS = [5_000, 15_000];

const DEMO_FEED_ID = "demo";
const MAX_SEQUENCE = 9_007_199_254_740_991n;

let activeProcessor = null;

export function wakeCommentaryProcessor() {
  if (!activeProcessor) {
    return;
  }
  activeProcessor.trigger();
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

async function sweepExhaustedPending(client, maxAttempts) {
  // Require commentary_next_attempt_at <= NOW() so an active final-attempt
  // lease is never prematurely marked failed while its worker is in flight.
  await client.$executeRaw`
    UPDATE "ball"
    SET "commentary_status" = 'failed'
    WHERE "commentary_status" = 'pending'
      AND "commentary_attempts" >= ${maxAttempts}
      AND "commentary_next_attempt_at" <= NOW()
  `;
}

export async function getCommentaryQueueMetrics(client = prisma) {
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
  };
}

async function claimNextDueBall(client, maxAttempts, leaseMs) {
  const claimed = await client.$queryRaw`
    WITH "candidate" AS (
      SELECT "id"
      FROM "ball"
      WHERE "commentary_status" = 'pending'
        AND "commentary_next_attempt_at" <= NOW()
        AND "commentary_attempts" < ${maxAttempts}
      ORDER BY "commentary_next_attempt_at" ASC, "delivered_at" ASC
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    )
    UPDATE "ball" AS b
    SET
      "commentary_attempts" = b."commentary_attempts" + 1,
      "commentary_next_attempt_at" =
        NOW() + ((${leaseMs}::double precision / 1000.0) * INTERVAL '1 second')
    FROM "candidate"
    WHERE b."id" = "candidate"."id"
    RETURNING
      b."id",
      b."match_id" AS "matchId",
      b."demo_feed_id" AS "demoFeedId",
      b."commentary_attempts" AS "commentaryAttempts"
  `;
  return claimed[0] ?? null;
}

async function loadBallForCommentary(client, ballId) {
  return client.ball.findUnique({
    where: { id: ballId },
    select: {
      id: true,
      matchId: true,
      demoFeedId: true,
      deliveryKind: true,
      batterRuns: true,
      extraRuns: true,
      wickets: true,
      match: {
        select: { sideAName: true, sideBName: true },
      },
      owningInnings: {
        select: { battingSide: true },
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
}

async function persistCompletedCommentary(client, claimed, commentaryLine) {
  return client.$transaction(async (tx) => {
    // Parent-first lock order matches delivery, prediction, and transition paths:
    // demo: demo_feed_state -> cricket_match -> ball
    // non-demo: cricket_match -> ball
    if (claimed.demoFeedId !== null) {
      const feedLocks = await tx.$queryRaw`
        SELECT "id"
        FROM "demo_feed_state"
        WHERE "id" = ${claimed.demoFeedId}
        FOR UPDATE
      `;
      if (feedLocks.length === 0) {
        throw new Error("Demo feed state is unavailable for commentary sequence allocation");
      }

      await tx.$queryRaw`
        SELECT "id"
        FROM "cricket_match"
        WHERE "id" = ${claimed.matchId}::uuid
        FOR KEY SHARE
      `;
    } else {
      const matchLocks = await tx.$queryRaw`
        SELECT "id"
        FROM "cricket_match"
        WHERE "id" = ${claimed.matchId}::uuid
        FOR UPDATE
      `;
      if (matchLocks.length === 0) {
        throw new Error("Match not found for commentary sequence allocation");
      }
    }

    const ballLocks = await tx.$queryRaw`
      SELECT "commentary_status" AS "commentaryStatus", "demo_feed_id" AS "demoFeedId"
      FROM "ball"
      WHERE "id" = ${claimed.id}::uuid
      FOR UPDATE
    `;
    const lockedBall = ballLocks[0];
    if (!lockedBall || lockedBall.commentaryStatus !== "pending") {
      // Stale worker protection: another attempt already completed or failed it.
      return null;
    }

    let commentarySeq;
    if (lockedBall.demoFeedId !== null) {
      if (lockedBall.demoFeedId !== DEMO_FEED_ID) {
        throw new Error("Unsupported demo feed id on ball");
      }
      const feed = await tx.demoFeedState.findUnique({
        where: { id: lockedBall.demoFeedId },
        select: { lastCommentarySeq: true },
      });
      commentarySeq = nextSequence(feed.lastCommentarySeq, "Demo feed");
      await tx.demoFeedState.update({
        where: { id: lockedBall.demoFeedId },
        data: { lastCommentarySeq: commentarySeq, updatedAt: new Date() },
      });
    } else {
      const match = await tx.cricketMatch.findUnique({
        where: { id: claimed.matchId },
        select: { lastCommentarySeq: true },
      });
      commentarySeq = nextSequence(match.lastCommentarySeq, "Match");
      await tx.cricketMatch.update({
        where: { id: claimed.matchId },
        data: { lastCommentarySeq: commentarySeq },
      });
    }

    return tx.ball.update({
      where: { id: claimed.id },
      data: {
        commentary: commentaryLine,
        commentaryStatus: "completed",
        commentarySeq,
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
  });
}

async function recordCommentaryFailure(
  client,
  claimed,
  error,
  { maxAttempts, retryBackoffMs },
) {
  return client.$transaction(async (tx) => {
    const ballLocks = await tx.$queryRaw`
      SELECT "commentary_status" AS "commentaryStatus"
      FROM "ball"
      WHERE "id" = ${claimed.id}::uuid
      FOR UPDATE
    `;
    const lockedBall = ballLocks[0];
    if (!lockedBall || lockedBall.commentaryStatus !== "pending") {
      return null;
    }

    const permanent =
      error?.transient === false || claimed.commentaryAttempts >= maxAttempts;

    if (permanent) {
      await tx.$executeRaw`
        UPDATE "ball"
        SET "commentary_status" = 'failed'
        WHERE "id" = ${claimed.id}::uuid
          AND "commentary_status" = 'pending'
      `;
      return { status: "failed" };
    }

    const delayMs = retryDelayForAttempt(
      claimed.commentaryAttempts,
      retryBackoffMs,
    );
    await tx.$executeRaw`
      UPDATE "ball"
      SET "commentary_next_attempt_at" =
        NOW() + ((${delayMs}::double precision / 1000.0) * INTERVAL '1 second')
      WHERE "id" = ${claimed.id}::uuid
        AND "commentary_status" = 'pending'
    `;
    return { status: "retry", delayMs };
  });
}

export async function processNextPendingBall(options = {}) {
  const client = options.client ?? prisma;
  const generateCommentary = options.generateCommentary ?? generateBallCommentary;
  const publish = options.publishCommentary ?? publishCommentary;
  const logger = options.logger ?? console;
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  const retryBackoffMs = options.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS;

  await sweepExhaustedPending(client, maxAttempts);
  const claimed = await claimNextDueBall(client, maxAttempts, leaseMs);
  if (!claimed) {
    return null;
  }

  let ballRow;
  let commentaryLine;
  try {
    ballRow = await loadBallForCommentary(client, claimed.id);
    if (!ballRow) {
      return { status: "missing", ballId: claimed.id };
    }
    const facts = buildBallCommentaryFacts(ballRow);
    commentaryLine = await generateCommentary(facts);
    if (typeof commentaryLine !== "string" || commentaryLine.trim().length === 0) {
      throw Object.assign(new Error("Invalid commentary output"), {
        transient: true,
      });
    }
    commentaryLine = commentaryLine.replace(/\s+/g, " ").trim();
  } catch (error) {
    const outcome = await recordCommentaryFailure(client, claimed, error, {
      maxAttempts,
      retryBackoffMs,
    });
    logger.warn?.(
      `Commentary attempt ${claimed.commentaryAttempts}/${maxAttempts} failed for ball ${claimed.id}: ${outcome?.status ?? "skipped"}`,
    );
    return { status: outcome?.status ?? "skipped", ballId: claimed.id };
  }

  const completed = await persistCompletedCommentary(
    client,
    claimed,
    commentaryLine,
  );
  if (!completed) {
    return { status: "stale", ballId: claimed.id };
  }

  try {
    publish(completed);
  } catch (error) {
    logger.error("Commentary committed but realtime publication failed:", error);
  }

  return { status: "completed", ball: completed };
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
  const hasInjectedGenerator = typeof options.generateCommentary === "function";

  const noopHandle = {
    paused: false,
    trigger() {},
    async drain() {},
    async getMetrics() {
      return getCommentaryQueueMetrics(client);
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

  await sweepExhaustedPending(client, maxAttempts);

  let stopped = false;
  let dirty = false;
  let timer = null;
  let currentRun = null;

  const runLoop = async () => {
    try {
      while (!stopped) {
        dirty = false;
        const outcome = await processNextPendingBall({
          client,
          generateCommentary: options.generateCommentary,
          publishCommentary: options.publishCommentary,
          logger,
          maxAttempts,
          leaseMs,
          retryBackoffMs,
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

  const trigger = () => {
    if (stopped) {
      return;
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
    async drain() {
      trigger();
      while (currentRun) {
        await currentRun;
      }
    },
    async getMetrics() {
      return getCommentaryQueueMetrics(client);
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
    },
  };

  activeProcessor = processor;
  timer = setInterval(trigger, pollIntervalMs);
  timer.unref?.();
  trigger();

  return processor;
}
