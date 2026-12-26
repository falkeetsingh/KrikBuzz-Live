import {
  deriveOverPosition,
  formatOvers,
  formatRunRate,
} from "./cricket.js";

export const DEMO_FEED_ID = "demo";
const CURSOR_KEY_PREFIX = "krikbuzz-live";
const DEFAULT_MAX_PAGES = 50;

/**
 * Return the two localStorage cursor keys owned by live-feed.js for a channel.
 * @param {string} channelId
 * @returns {[string, string]}
 */
export function getFeedCursorKeys(channelId = DEMO_FEED_ID) {
  return [
    `${CURSOR_KEY_PREFIX}:${channelId}:ball`,
    `${CURSOR_KEY_PREFIX}:${channelId}:commentary`,
  ];
}

/**
 * Remove only the specified channel's ball and commentary cursor keys.
 * Leaves auth sessions and all unrelated storage entries untouched.
 * @param {Storage | null | undefined} storage
 * @param {string} channelId
 */
export function clearFeedCursors(storage, channelId = DEMO_FEED_ID) {
  if (!storage || typeof storage.removeItem !== "function") {
    return;
  }
  for (const key of getFeedCursorKeys(channelId)) {
    try {
      storage.removeItem(key);
    } catch {
      // Ignore storage access errors (e.g. restricted browsing mode).
    }
  }
}

/**
 * Coordinate single-flight asynchronous refreshes with a dirty flag so
 * multiple requests during one in-flight call coalesce into one follow-up call.
 * @param {(options?: object) => Promise<any>} runRequest
 */
export function createRefreshCoordinator(runRequest) {
  let activePromise = null;
  let dirty = false;
  let disposed = false;

  const request = (options = {}) => {
    if (disposed) {
      return Promise.resolve(null);
    }
    if (activePromise) {
      dirty = true;
      return activePromise;
    }

    let nextOptions = options;
    activePromise = (async () => {
      let lastResult;
      try {
        do {
          dirty = false;
          lastResult = await runRequest(nextOptions);
          // Follow-up coalesced refreshes run silently to avoid loading flicker.
          nextOptions = { silent: true };
        } while (dirty && !disposed);
      } finally {
        activePromise = null;
      }
      return lastResult;
    })();

    return activePromise;
  };

  return {
    request,
    dispose() {
      disposed = true;
      dirty = false;
    },
    isRunning() {
      return activePromise !== null;
    },
  };
}

/**
 * Paginate GET /api/matches/:id/balls using nextSince until hasMore is false.
 * Never reads or mutates localStorage socket cursors.
 */
export async function fetchAllMatchBalls({
  fetchBalls,
  matchId,
  limit = 100,
  signal,
  token,
  maxPages = DEFAULT_MAX_PAGES,
}) {
  const byId = new Map();
  let since = 0;
  let pages = 0;
  let hasMore = false;
  let truncated = false;

  while (pages < maxPages) {
    const page = await fetchBalls({ matchId, since, limit, signal, token });
    pages += 1;

    const balls = Array.isArray(page?.balls) ? page.balls : [];
    for (const ball of balls) {
      if (ball && typeof ball.id === "string") {
        byId.set(ball.id, ball);
      }
    }

    hasMore = Boolean(page?.hasMore);
    if (!hasMore) {
      break;
    }

    if (balls.length === 0) {
      truncated = true;
      break;
    }

    const nextSince = page.nextSince;
    if (!Number.isSafeInteger(nextSince) || nextSince <= since) {
      truncated = true;
      break;
    }
    since = nextSince;
  }

  if (hasMore && pages >= maxPages) {
    truncated = true;
  }

  return {
    balls: sortMatchBalls(byId),
    truncated,
  };
}

/**
 * Sort balls within a match strictly by match-specific sequence ascending.
 * @param {Map<string, object>} ballsById
 * @returns {Array<object>}
 */
export function sortMatchBalls(ballsById) {
  return [...ballsById.values()].sort((left, right) => {
    const seqDiff = (left.matchSeq ?? 0) - (right.matchSeq ?? 0);
    if (seqDiff !== 0) {
      return seqDiff;
    }
    return String(left.id).localeCompare(String(right.id));
  });
}

function toValidCommentarySeq(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function shouldReplaceCommentary(existing, incoming) {
  const existingStatus = existing?.commentaryStatus ?? "pending";
  const incomingStatus = incoming?.commentaryStatus ?? "pending";
  const existingSeq = toValidCommentarySeq(existing?.commentarySeq);
  const incomingSeq = toValidCommentarySeq(incoming?.commentarySeq);

  if (existingStatus === "completed") {
    if (incomingStatus !== "completed") {
      return false;
    }
    if (existingSeq === null) {
      return incomingSeq !== null;
    }
    if (incomingSeq === null) {
      return false;
    }
    return incomingSeq > existingSeq;
  }

  if (incomingStatus === "completed") {
    return true;
  }

  return existingStatus === "pending" && incomingStatus === "failed";
}

function mergeCommentaryFields(existing, incoming) {
  if (!shouldReplaceCommentary(existing, incoming)) {
    return {
      commentary: existing?.commentary ?? null,
      commentaryStatus: existing?.commentaryStatus ?? "pending",
      commentarySeq: existing?.commentarySeq ?? null,
    };
  }
  return {
    commentary: incoming?.commentary ?? null,
    commentaryStatus: incoming?.commentaryStatus ?? "pending",
    commentarySeq: incoming?.commentarySeq ?? null,
  };
}

/**
 * Merge a single ball into a deduplicated Map keyed by ball ID while preserving
 * newer completed commentary and attaching any pending commentary for that ID.
 */
export function mergeBallIntoMap(
  ballsById,
  pendingCommentaryByBallId,
  incomingBall,
) {
  if (!incomingBall || typeof incomingBall.id !== "string") {
    return { ballsById, pendingCommentaryByBallId, changed: false };
  }

  const nextBalls = new Map(ballsById);
  const existing = nextBalls.get(incomingBall.id);
  let nextPending = pendingCommentaryByBallId;
  let merged = incomingBall;

  if (existing) {
    const commentaryFields = mergeCommentaryFields(existing, incomingBall);
    merged = {
      ...existing,
      ...incomingBall,
      strikerName: incomingBall.strikerName ?? existing.strikerName ?? null,
      nonStrikerName:
        incomingBall.nonStrikerName ?? existing.nonStrikerName ?? null,
      bowlerName: incomingBall.bowlerName ?? existing.bowlerName ?? null,
      inningsNo: incomingBall.inningsNo ?? existing.inningsNo ?? null,
      battingSide: incomingBall.battingSide ?? existing.battingSide ?? null,
      overNo: incomingBall.overNo ?? existing.overNo ?? null,
      ballInOver: incomingBall.ballInOver ?? existing.ballInOver ?? null,
      ...commentaryFields,
    };
  }

  const pendingCommentary = nextPending?.get(merged.id);
  if (pendingCommentary) {
    const incomingFromPending = {
      commentary: pendingCommentary.commentary,
      commentaryStatus: pendingCommentary.commentaryStatus ?? "completed",
      commentarySeq: pendingCommentary.seq ?? null,
    };
    merged = {
      ...merged,
      ...mergeCommentaryFields(merged, incomingFromPending),
    };
    nextPending = new Map(nextPending);
    nextPending.delete(merged.id);
  }

  nextBalls.set(merged.id, merged);
  return {
    ballsById: nextBalls,
    pendingCommentaryByBallId: nextPending,
    changed: true,
  };
}

/**
 * Attach a commentary Socket.IO event by ballId without letting older or
 * incomplete events overwrite newer completed commentary.
 */
export function attachCommentaryToMap(
  ballsById,
  pendingCommentaryByBallId,
  commentaryEvent,
) {
  const ballId = commentaryEvent?.ballId;
  if (typeof ballId !== "string" || ballId.length === 0) {
    return { ballsById, pendingCommentaryByBallId };
  }

  const incoming = {
    commentary: commentaryEvent.commentary ?? null,
    commentaryStatus: commentaryEvent.commentaryStatus ?? "completed",
    commentarySeq: toValidCommentarySeq(commentaryEvent.seq),
  };

  const existing = ballsById.get(ballId);
  if (!existing) {
    const existingPending = pendingCommentaryByBallId.get(ballId);
    if (existingPending) {
      const normalizedPending = {
        commentary: existingPending.commentary ?? null,
        commentaryStatus: existingPending.commentaryStatus ?? "completed",
        commentarySeq: toValidCommentarySeq(existingPending.seq),
      };
      if (!shouldReplaceCommentary(normalizedPending, incoming)) {
        return { ballsById, pendingCommentaryByBallId };
      }
    }
    const nextPending = new Map(pendingCommentaryByBallId);
    nextPending.set(ballId, commentaryEvent);
    return { ballsById, pendingCommentaryByBallId: nextPending };
  }

  if (!shouldReplaceCommentary(existing, incoming)) {
    return { ballsById, pendingCommentaryByBallId };
  }

  const nextBalls = new Map(ballsById);
  nextBalls.set(ballId, {
    ...existing,
    ...incoming,
  });
  return { ballsById: nextBalls, pendingCommentaryByBallId };
}

/**
 * Normalize a Socket.IO `feed:event` ball payload into the UI ball shape without
 * assuming fields absent from the socket protocol (resolves names and over
 * position from persisted match metadata and prior balls).
 */
export function normalizeSocketBall(
  event,
  { playersById = new Map(), inningsById = new Map(), ballsById = new Map() },
) {
  const raw = event?.ball;
  if (!raw || typeof raw.id !== "string") {
    return null;
  }

  const innings = inningsById.get(raw.inningsId) ?? null;
  let priorLegalBalls = 0;
  for (const existing of ballsById.values()) {
    if (
      existing.id !== raw.id &&
      existing.inningsId === raw.inningsId &&
      existing.matchSeq < raw.matchSeq &&
      existing.deliveryKind === "legal"
    ) {
      priorLegalBalls += 1;
    }
  }

  const { overNo, ballInOver } = deriveOverPosition(
    priorLegalBalls,
    raw.deliveryKind,
  );

  return {
    id: raw.id,
    seq: event.seq,
    matchId: raw.matchId,
    inningsId: raw.inningsId,
    inningsNo: innings?.inningsNo ?? null,
    battingSide: innings?.battingSide ?? null,
    matchSeq: raw.matchSeq,
    demoFeedId: raw.demoFeedId ?? null,
    demoFeedSeq: raw.demoFeedSeq ?? null,
    overNo,
    ballInOver,
    deliveryKind: raw.deliveryKind,
    batterRuns: raw.batterRuns,
    extraRuns: raw.extraRuns,
    totalRuns: raw.batterRuns + raw.extraRuns,
    wickets: raw.wickets,
    strikerPlayerId: raw.strikerPlayerId ?? null,
    strikerName: raw.strikerPlayerId
      ? (playersById.get(raw.strikerPlayerId)?.displayName ?? null)
      : null,
    nonStrikerPlayerId: raw.nonStrikerPlayerId ?? null,
    nonStrikerName: raw.nonStrikerPlayerId
      ? (playersById.get(raw.nonStrikerPlayerId)?.displayName ?? null)
      : null,
    bowlerPlayerId: raw.bowlerPlayerId ?? null,
    bowlerName: raw.bowlerPlayerId
      ? (playersById.get(raw.bowlerPlayerId)?.displayName ?? null)
      : null,
    deliveredAt: raw.deliveredAt,
    commentary: raw.commentary ?? null,
    commentaryStatus: raw.commentaryStatus ?? "pending",
    commentarySeq: raw.commentarySeq ?? null,
  };
}

/**
 * Derive an up-to-date match projection from the authoritative HTTP snapshot
 * plus only those deduplicated balls strictly beyond `matchSnapshot.lastBallSeq`
 * that belong to the snapshot's current `in_progress` innings.
 * Never double-counts balls, mutates the snapshot, invents innings transitions,
 * or advances `lastBallSeq` past an unapplied ball.
 */
export function applySnapshotScoreboard(matchSnapshot, orderedBalls = []) {
  if (!matchSnapshot) {
    return null;
  }

  const currentInProgress =
    matchSnapshot.status === "live"
      ? ((matchSnapshot.innings ?? []).find((i) => i.status === "in_progress") ??
        null)
      : null;

  const watermark = Number.isSafeInteger(matchSnapshot.lastBallSeq)
    ? matchSnapshot.lastBallSeq
    : 0;
  const seenIds = new Set();
  const candidateBalls = [];

  for (const ball of orderedBalls) {
    if (
      !ball ||
      ball.matchId !== matchSnapshot.id ||
      typeof ball.id !== "string" ||
      seenIds.has(ball.id)
    ) {
      continue;
    }
    if (Number.isSafeInteger(ball.matchSeq) && ball.matchSeq > watermark) {
      seenIds.add(ball.id);
      candidateBalls.push(ball);
    }
  }

  if (candidateBalls.length === 0) {
    return matchSnapshot;
  }

  // Ensure monotonic processing so an unapplied ball halts lastBallSeq advance.
  candidateBalls.sort((a, b) => a.matchSeq - b.matchSeq);

  if (!currentInProgress) {
    return matchSnapshot;
  }

  const updatedInnings = { ...currentInProgress };
  let appliedCount = 0;
  let maxAppliedSeq = watermark;

  for (const ball of candidateBalls) {
    if (
      ball.matchSeq !== maxAppliedSeq + 1 ||
      ball.inningsId !== currentInProgress.id
    ) {
      // Stop immediately at any sequence gap or unapplicable innings so later
      // balls are never applied out of order or hidden behind a jumped watermark.
      break;
    }
    updatedInnings.runs += ball.batterRuns + ball.extraRuns;
    updatedInnings.wickets = Math.min(10, updatedInnings.wickets + ball.wickets);
    if (ball.deliveryKind === "legal") {
      updatedInnings.legalBalls = Math.min(120, updatedInnings.legalBalls + 1);
    }
    updatedInnings.overs = formatOvers(updatedInnings.legalBalls);
    const formattedRunRate = formatRunRate(
      updatedInnings.runs,
      updatedInnings.legalBalls,
    );
    updatedInnings.runRate =
      formattedRunRate === null ? null : Number(formattedRunRate);
    appliedCount += 1;
    maxAppliedSeq = ball.matchSeq;
  }

  if (appliedCount === 0) {
    return matchSnapshot;
  }

  const nextInnings = (matchSnapshot.innings ?? [])
    .map((inning) =>
      inning.id === currentInProgress.id ? updatedInnings : inning,
    )
    .sort((a, b) => a.inningsNo - b.inningsNo);

  return {
    ...matchSnapshot,
    lastBallSeq: maxAppliedSeq,
    innings: nextInnings,
    currentInningsNo: updatedInnings.inningsNo,
    currentInnings: updatedInnings,
  };
}

/**
 * Return true when a live ball may have ended an innings or the match, or
 * targets an innings that is not the snapshot's current `in_progress` innings.
 */
export function shouldRefreshMatchProjection(ball, projectedMatch) {
  if (!ball || !projectedMatch || projectedMatch.status !== "live") {
    return true;
  }
  const currentInProgress = (projectedMatch.innings ?? []).find(
    (i) => i.status === "in_progress",
  );
  if (!currentInProgress || ball.inningsId !== currentInProgress.id) {
    return true;
  }
  if (
    ball.wickets > 0 ||
    currentInProgress.wickets >= 10 ||
    currentInProgress.legalBalls >= 120
  ) {
    return true;
  }
  if (
    currentInProgress.inningsNo === 2 &&
    projectedMatch.target !== null &&
    projectedMatch.target !== undefined &&
    currentInProgress.runs >= projectedMatch.target
  ) {
    return true;
  }
  return false;
}

/**
 * Decide which match UUID to select after a fresh GET /api/matches snapshot.
 */
export function resolveSelectionAfterMatchesLoad({
  matches = [],
  currentDemoMatchId = null,
  selectedMatchId = null,
  isFollowingLive = true,
}) {
  if (isFollowingLive && currentDemoMatchId) {
    return currentDemoMatchId;
  }
  if (
    selectedMatchId &&
    matches.some((match) => match.id === selectedMatchId)
  ) {
    return selectedMatchId;
  }
  return currentDemoMatchId ?? matches[0]?.id ?? null;
}

/**
 * Map a live-feed status callback onto ConnectionBadge status values.
 */
export function mapConnectionStatus(status) {
  switch (status) {
    case "connected":
      return "live";
    case "recovering":
      return "connecting";
    case "disconnected":
    case "connection-error":
    case "feed-error":
      return "disconnected";
    default:
      return "placeholder";
  }
}

/**
 * Derive prediction over state from the current innings' persisted deliveries,
 * matching backend inspectOverHistory(): any delivery (including wide/no-ball)
 * starts and locks its over, and the next unstarted over is lastStartedOver + 1.
 */
export function deriveNextPredictionTarget(match, orderedBalls = []) {
  if (!match || match.status !== "live" || !match.isCurrentDemoMatch) {
    return {
      canPredict: false,
      inningsNo: null,
      overNo: null,
      lastStartedOver: 0,
      reason:
        match?.status === "completed"
          ? "Predictions are closed for completed matches."
          : "Predictions are only open for the current live demo match.",
    };
  }

  const activeInnings = (match.innings ?? []).find(
    (inning) => inning.status === "in_progress",
  );
  if (!activeInnings) {
    return {
      canPredict: false,
      inningsNo: null,
      overNo: null,
      lastStartedOver: 0,
      reason: "No innings is currently in progress.",
    };
  }

  if (
    activeInnings.inningsNo === 2 &&
    (match.innings ?? []).find((inning) => inning.inningsNo === 1)?.status !==
      "completed"
  ) {
    return {
      canPredict: false,
      inningsNo: 2,
      overNo: null,
      lastStartedOver: 0,
      reason: "Second innings has not started yet.",
    };
  }

  let legalBalls = 0;
  let lastStartedOver = 0;
  for (const ball of orderedBalls) {
    if (!ball || ball.inningsId !== activeInnings.id) {
      continue;
    }
    const currentOver = Math.floor(legalBalls / 6) + 1;
    lastStartedOver = Math.max(lastStartedOver, currentOver);
    if (ball.deliveryKind === "legal") {
      legalBalls += 1;
    }
  }

  const nextOverNo = lastStartedOver + 1;
  if (nextOverNo > 20) {
    return {
      canPredict: false,
      inningsNo: activeInnings.inningsNo,
      overNo: null,
      lastStartedOver,
      reason: "All 20 overs have already started.",
    };
  }

  return {
    canPredict: true,
    inningsNo: activeInnings.inningsNo,
    overNo: nextOverNo,
    lastStartedOver,
    reason: null,
  };
}
