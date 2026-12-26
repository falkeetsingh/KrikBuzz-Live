import { describe, expect, it, jest } from "@jest/globals";
import {
  DEMO_FEED_ID,
  applySnapshotScoreboard,
  attachCommentaryToMap,
  clearFeedCursors,
  createRefreshCoordinator,
  fetchAllMatchBalls,
  getFeedCursorKeys,
  mergeBallIntoMap,
  normalizeSocketBall,
  resolveSelectionAfterMatchesLoad,
  shouldRefreshMatchProjection,
  sortMatchBalls,
} from "../../../frontend/src/utils/match-centre.js";

function createMemoryStorage(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, v),
    removeItem: (k) => store.delete(k),
  };
}

describe("match-centre utilities", () => {
  it("paginates all HTTP ball history pages using nextSince and deduplicates by ball ID", async () => {
    const fetchBalls = jest
      .fn()
      .mockResolvedValueOnce({
        balls: [
          { id: "b1", matchId: "m1", matchSeq: 1 },
          { id: "b2", matchId: "m1", matchSeq: 2 },
        ],
        hasMore: true,
        nextSince: 2,
      })
      .mockResolvedValueOnce({
        balls: [
          { id: "b2", matchId: "m1", matchSeq: 2 },
          { id: "b3", matchId: "m1", matchSeq: 3 },
        ],
        hasMore: false,
        nextSince: 3,
      });

    const result = await fetchAllMatchBalls({
      fetchBalls,
      matchId: "m1",
      limit: 2,
    });

    expect(fetchBalls).toHaveBeenNthCalledWith(1, {
      matchId: "m1",
      since: 0,
      limit: 2,
      signal: undefined,
      token: undefined,
    });
    expect(fetchBalls).toHaveBeenNthCalledWith(2, {
      matchId: "m1",
      since: 2,
      limit: 2,
      signal: undefined,
      token: undefined,
    });
    expect(result.truncated).toBe(false);
    expect(result.balls.map((b) => [b.id, b.matchSeq])).toEqual([
      ["b1", 1],
      ["b2", 2],
      ["b3", 3],
    ]);
  });

  it("propagates AbortError from history pagination without swallowing it", async () => {
    const abortError = Object.assign(new Error("aborted"), { name: "AbortError" });
    const fetchBalls = jest.fn(async () => {
      throw abortError;
    });

    await expect(
      fetchAllMatchBalls({ fetchBalls, matchId: "m1" }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("deduplicates HTTP and socket balls, preserves completed commentary, and attaches out-of-order commentary", () => {
    let balls = new Map();
    let pending = new Map();

    // Commentary arrives before its ball.
    ({ ballsById: balls, pendingCommentaryByBallId: pending } =
      attachCommentaryToMap(balls, pending, {
        ballId: "b2",
        seq: 1,
        commentary: "Cracking drive for four!",
        commentaryStatus: "completed",
      }));
    expect(pending.has("b2")).toBe(true);

    // Ball arrives afterward — pending commentary attaches automatically.
    ({ ballsById: balls, pendingCommentaryByBallId: pending } =
      mergeBallIntoMap(balls, pending, {
        id: "b2",
        matchId: "m1",
        matchSeq: 2,
        commentary: null,
        commentaryStatus: "pending",
        commentarySeq: null,
      }));
    expect(pending.size).toBe(0);
    expect(balls.get("b2")).toMatchObject({
      commentary: "Cracking drive for four!",
      commentaryStatus: "completed",
      commentarySeq: 1,
    });

    // Replayed ball with stale pending commentary does NOT overwrite completed commentary.
    ({ ballsById: balls, pendingCommentaryByBallId: pending } =
      mergeBallIntoMap(balls, pending, {
        id: "b2",
        matchId: "m1",
        matchSeq: 2,
        commentary: null,
        commentaryStatus: "pending",
        commentarySeq: null,
      }));
    expect(balls.get("b2").commentary).toBe("Cracking drive for four!");

    // Out-of-order ball 1 still sorts before ball 2.
    ({ ballsById: balls, pendingCommentaryByBallId: pending } =
      mergeBallIntoMap(balls, pending, {
        id: "b1",
        matchId: "m1",
        matchSeq: 1,
      }));
    expect(sortMatchBalls(balls).map((b) => b.id)).toEqual(["b1", "b2"]);
  });

  it("normalizes socket ball payloads using player and innings maps and derives over position", () => {
    const playersById = new Map([
      ["p1", { id: "p1", displayName: "Virat Kohli" }],
      ["p2", { id: "p2", displayName: "Mitchell Starc" }],
    ]);
    const inningsById = new Map([
      ["i1", { id: "i1", inningsNo: 1, battingSide: "side_a" }],
    ]);
    const existing = new Map([
      [
        "b1",
        {
          id: "b1",
          inningsId: "i1",
          matchSeq: 1,
          deliveryKind: "legal",
        },
      ],
    ]);

    const normalized = normalizeSocketBall(
      {
        seq: 10,
        ball: {
          id: "b2",
          matchId: "m1",
          inningsId: "i1",
          matchSeq: 2,
          deliveryKind: "no_ball",
          batterRuns: 4,
          extraRuns: 1,
          wickets: 0,
          strikerPlayerId: "p1",
          nonStrikerPlayerId: null,
          bowlerPlayerId: "p2",
          deliveredAt: "2026-12-26T10:00:00.000Z",
        },
      },
      { playersById, inningsById, ballsById: existing },
    );

    expect(normalized).toMatchObject({
      seq: 10,
      matchSeq: 2,
      inningsNo: 1,
      battingSide: "side_a",
      overNo: 1,
      ballInOver: 1,
      totalRuns: 5,
      strikerName: "Virat Kohli",
      nonStrikerName: null,
      bowlerName: "Mitchell Starc",
    });
  });

  it("applies live score deltas strictly beyond matchSnapshot.lastBallSeq without double-counting", () => {
    const snapshot = {
      id: "m1",
      status: "live",
      lastBallSeq: 2,
      target: 50,
      currentInningsNo: 2,
      innings: [
        { id: "i1", inningsNo: 1, status: "completed", runs: 49, wickets: 10, legalBalls: 120, overs: "20.0", runRate: 2.45 },
        { id: "i2", inningsNo: 2, status: "in_progress", runs: 10, wickets: 0, legalBalls: 2, overs: "0.2", runRate: 30 },
      ],
    };

    const balls = [
      { id: "b1", matchId: "m1", inningsId: "i2", matchSeq: 1, deliveryKind: "legal", batterRuns: 4, extraRuns: 0, wickets: 0 },
      { id: "b2", matchId: "m1", inningsId: "i2", matchSeq: 2, deliveryKind: "legal", batterRuns: 6, extraRuns: 0, wickets: 0 },
      // New ball beyond watermark:
      { id: "b3", matchId: "m1", inningsId: "i2", matchSeq: 3, deliveryKind: "legal", batterRuns: 4, extraRuns: 0, wickets: 0 },
      // Duplicate of b3 (must not double-count):
      { id: "b3", matchId: "m1", inningsId: "i2", matchSeq: 3, deliveryKind: "legal", batterRuns: 4, extraRuns: 0, wickets: 0 },
      // Ball from another match (ignored):
      { id: "b4", matchId: "m2", inningsId: "i2", matchSeq: 5, deliveryKind: "legal", batterRuns: 6, extraRuns: 0, wickets: 0 },
    ];

    const projected = applySnapshotScoreboard(snapshot, balls);
    expect(projected.lastBallSeq).toBe(3);
    expect(projected.innings[1]).toMatchObject({
      runs: 14,
      wickets: 0,
      legalBalls: 3,
      overs: "0.3",
      runRate: 28,
    });
    // Snapshot remains unmutated.
    expect(snapshot.innings[1].runs).toBe(10);

    expect(shouldRefreshMatchProjection({ inningsId: "i2", wickets: 1 }, projected)).toBe(true);
    expect(shouldRefreshMatchProjection({ inningsId: "i2", wickets: 0 }, projected)).toBe(false);
  });

  it("handles demo transitions when following live while preserving manually selected completed matches", () => {
    const matches = [{ id: "m1", status: "completed" }, { id: "m2", status: "live" }];

    expect(
      resolveSelectionAfterMatchesLoad({
        matches,
        currentDemoMatchId: "m2",
        selectedMatchId: "m1",
        isFollowingLive: true,
      }),
    ).toBe("m2");

    expect(
      resolveSelectionAfterMatchesLoad({
        matches,
        currentDemoMatchId: "m2",
        selectedMatchId: "m1",
        isFollowingLive: false,
      }),
    ).toBe("m1");

    expect(
      resolveSelectionAfterMatchesLoad({
        matches,
        currentDemoMatchId: "m2",
        selectedMatchId: "missing",
        isFollowingLive: false,
      }),
    ).toBe("m2");
  });

  it("clears only the demo feed cursor keys during FUTURE_CURSOR recovery", () => {
    const [ballKey, commentaryKey] = getFeedCursorKeys(DEMO_FEED_ID);
    const storage = createMemoryStorage({
      [ballKey]: "99",
      [commentaryKey]: "44",
      "krikbuzz-live:auth": '{"token":"keep-me"}',
      "krikbuzz-live:other:ball": "12",
      "unrelated-key": "value",
    });

    clearFeedCursors(storage, DEMO_FEED_ID);

    expect(storage.getItem(ballKey)).toBeNull();
    expect(storage.getItem(commentaryKey)).toBeNull();
    expect(storage.getItem("krikbuzz-live:auth")).toBe('{"token":"keep-me"}');
    expect(storage.getItem("krikbuzz-live:other:ball")).toBe("12");
    expect(storage.getItem("unrelated-key")).toBe("value");
  });

  it("handles pagination truncation boundaries accurately", async () => {
    // Final allowed page returns hasMore: false -> NOT truncated.
    const exactCapComplete = jest.fn().mockResolvedValueOnce({
      balls: [{ id: "b1", matchId: "m1", matchSeq: 1 }],
      hasMore: false,
      nextSince: 1,
    });
    expect(
      await fetchAllMatchBalls({
        fetchBalls: exactCapComplete,
        matchId: "m1",
        maxPages: 1,
      }),
    ).toMatchObject({ truncated: false });

    // Final allowed page returns hasMore: true -> truncated.
    const exactCapMore = jest.fn().mockResolvedValueOnce({
      balls: [{ id: "b1", matchId: "m1", matchSeq: 1 }],
      hasMore: true,
      nextSince: 1,
    });
    expect(
      await fetchAllMatchBalls({
        fetchBalls: exactCapMore,
        matchId: "m1",
        maxPages: 1,
      }),
    ).toMatchObject({ truncated: true });

    // Empty page with hasMore: true -> truncated.
    const emptyWithMore = jest.fn().mockResolvedValueOnce({
      balls: [],
      hasMore: true,
      nextSince: 0,
    });
    expect(
      await fetchAllMatchBalls({ fetchBalls: emptyWithMore, matchId: "m1" }),
    ).toMatchObject({ truncated: true, balls: [] });

    // Non-advancing cursor with hasMore: true -> truncated.
    const nonAdvancing = jest
      .fn()
      .mockResolvedValueOnce({
        balls: [{ id: "b1", matchId: "m1", matchSeq: 1 }],
        hasMore: true,
        nextSince: 5,
      })
      .mockResolvedValueOnce({
        balls: [{ id: "b2", matchId: "m1", matchSeq: 2 }],
        hasMore: true,
        nextSince: 5,
      });
    expect(
      await fetchAllMatchBalls({ fetchBalls: nonAdvancing, matchId: "m1" }),
    ).toMatchObject({ truncated: true });
  });

  it("applies scoreboard deltas only to current in_progress innings and never hides unapplied balls", () => {
    const snapshot = {
      id: "m1",
      status: "live",
      lastBallSeq: 2,
      target: 50,
      currentInningsNo: 2,
      innings: [
        { id: "i1", inningsNo: 1, status: "completed", runs: 49, wickets: 10, legalBalls: 120, overs: "20.0", runRate: 2.45 },
        { id: "i2", inningsNo: 2, status: "in_progress", runs: 10, wickets: 0, legalBalls: 2, overs: "0.2", runRate: 30 },
      ],
    };

    // Delta targeting completed innings i1 -> ignored, lastBallSeq unchanged, refresh required.
    const completedBall = {
      id: "b3-completed",
      matchId: "m1",
      inningsId: "i1",
      matchSeq: 3,
      deliveryKind: "legal",
      batterRuns: 6,
      extraRuns: 0,
      wickets: 0,
    };
    const afterCompleted = applySnapshotScoreboard(snapshot, [completedBall]);
    expect(afterCompleted.innings[0].runs).toBe(49);
    expect(afterCompleted.lastBallSeq).toBe(2);
    expect(shouldRefreshMatchProjection(completedBall, snapshot)).toBe(true);

    // Delta targeting a different/unknown innings i3 -> ignored, lastBallSeq unchanged, refresh required.
    const newInningsBall = {
      id: "b3-new",
      matchId: "m1",
      inningsId: "i3",
      matchSeq: 3,
      deliveryKind: "legal",
      batterRuns: 4,
      extraRuns: 0,
      wickets: 0,
    };
    const afterNewInnings = applySnapshotScoreboard(snapshot, [newInningsBall]);
    expect(afterNewInnings.lastBallSeq).toBe(2);
    expect(shouldRefreshMatchProjection(newInningsBall, snapshot)).toBe(true);

    // Unapplied ball at seq 3 followed by valid ball at seq 4 -> STOP immediately:
    // no score change and watermark stays at 2.
    const validBall4 = {
      id: "b4",
      matchId: "m1",
      inningsId: "i2",
      matchSeq: 4,
      deliveryKind: "legal",
      batterRuns: 2,
      extraRuns: 0,
      wickets: 0,
    };
    const mixed = applySnapshotScoreboard(snapshot, [newInningsBall, validBall4]);
    expect(mixed).toBe(snapshot);
    expect(mixed.innings[1].runs).toBe(10);
    expect(mixed.lastBallSeq).toBe(2);

    // Sequence gap: seq 3 missing while seq 4 belongs to current innings -> do NOT apply seq 4.
    const gapped = applySnapshotScoreboard(snapshot, [validBall4]);
    expect(gapped).toBe(snapshot);
    expect(gapped.innings[1].runs).toBe(10);
    expect(gapped.lastBallSeq).toBe(2);

    // Refreshed snapshot whose watermark already includes b4 does not double-count it.
    const refreshed = {
      ...snapshot,
      lastBallSeq: 4,
      innings: [snapshot.innings[0], { ...snapshot.innings[1], runs: 12, legalBalls: 3, overs: "0.3" }],
    };
    expect(applySnapshotScoreboard(refreshed, [validBall4])).toBe(refreshed);
  });

  it("preserves newer completed commentary against older or pending events", () => {
    let balls = new Map([
      [
        "b1",
        {
          id: "b1",
          matchId: "m1",
          matchSeq: 1,
          commentary: null,
          commentaryStatus: "pending",
          commentarySeq: null,
        },
      ],
    ]);
    let pending = new Map();

    // Pending -> completed succeeds.
    ({ ballsById: balls, pendingCommentaryByBallId: pending } =
      attachCommentaryToMap(balls, pending, {
        ballId: "b1",
        seq: 5,
        commentary: "Newer line",
        commentaryStatus: "completed",
      }));
    expect(balls.get("b1")).toMatchObject({
      commentary: "Newer line",
      commentaryStatus: "completed",
      commentarySeq: 5,
    });

    // Older completed commentary (seq 3) does NOT overwrite seq 5.
    ({ ballsById: balls, pendingCommentaryByBallId: pending } =
      attachCommentaryToMap(balls, pending, {
        ballId: "b1",
        seq: 3,
        commentary: "Older line",
        commentaryStatus: "completed",
      }));
    expect(balls.get("b1").commentary).toBe("Newer line");
    expect(balls.get("b1").commentarySeq).toBe(5);

    // Incomplete/pending event does NOT overwrite completed commentary.
    ({ ballsById: balls, pendingCommentaryByBallId: pending } =
      attachCommentaryToMap(balls, pending, {
        ballId: "b1",
        seq: 6,
        commentary: null,
        commentaryStatus: "pending",
      }));
    expect(balls.get("b1").commentary).toBe("Newer line");

    // Out-of-order pending commentary for unloaded ball keeps highest commentarySeq.
    ({ ballsById: balls, pendingCommentaryByBallId: pending } =
      attachCommentaryToMap(balls, pending, {
        ballId: "b2",
        seq: 8,
        commentary: "Latest pending",
        commentaryStatus: "completed",
      }));
    ({ ballsById: balls, pendingCommentaryByBallId: pending } =
      attachCommentaryToMap(balls, pending, {
        ballId: "b2",
        seq: 4,
        commentary: "Stale pending",
        commentaryStatus: "completed",
      }));
    expect(pending.get("b2").commentary).toBe("Latest pending");

    // Existing completed WITHOUT sequence + incoming completed WITH valid sequence -> replaced.
    let unseqBalls = new Map([
      [
        "b3",
        {
          id: "b3",
          matchId: "m1",
          matchSeq: 3,
          commentary: "Unsequenced line",
          commentaryStatus: "completed",
          commentarySeq: null,
        },
      ],
    ]);
    let unseqPending = new Map();
    ({ ballsById: unseqBalls, pendingCommentaryByBallId: unseqPending } =
      attachCommentaryToMap(unseqBalls, unseqPending, {
        ballId: "b3",
        seq: 7,
        commentary: "Sequenced line",
        commentaryStatus: "completed",
      }));
    expect(unseqBalls.get("b3")).toMatchObject({
      commentary: "Sequenced line",
      commentarySeq: 7,
    });

    // Existing completed WITH sequence + incoming completed WITHOUT valid sequence -> rejected.
    ({ ballsById: unseqBalls, pendingCommentaryByBallId: unseqPending } =
      attachCommentaryToMap(unseqBalls, unseqPending, {
        ballId: "b3",
        seq: null,
        commentary: "Missing seq line",
        commentaryStatus: "completed",
      }));
    expect(unseqBalls.get("b3")).toMatchObject({
      commentary: "Sequenced line",
      commentarySeq: 7,
    });

    // Both completed WITHOUT valid sequence -> retain existing conservatively.
    let bothUnseqBalls = new Map([
      [
        "b4",
        {
          id: "b4",
          matchId: "m1",
          matchSeq: 4,
          commentary: "Original unsequenced",
          commentaryStatus: "completed",
          commentarySeq: null,
        },
      ],
    ]);
    ({ ballsById: bothUnseqBalls } = attachCommentaryToMap(
      bothUnseqBalls,
      new Map(),
      {
        ballId: "b4",
        seq: 0,
        commentary: "Second unsequenced",
        commentaryStatus: "completed",
      },
    ));
    expect(bothUnseqBalls.get("b4")).toMatchObject({
      commentary: "Original unsequenced",
      commentarySeq: null,
    });
  });

  it("coalesces concurrent refreshes into one follow-up fetch and stops after dispose", async () => {
    let resolveFirst;
    const calls = [];
    const coordinator = createRefreshCoordinator(
      (options) =>
        new Promise((resolve) => {
          calls.push(options);
          if (calls.length === 1) {
            resolveFirst = resolve;
          } else {
            resolve(`call-${calls.length}`);
          }
        }),
    );

    const p1 = coordinator.request({ silent: false });
    const p2 = coordinator.request({ silent: true });
    const p3 = coordinator.request({ silent: true });
    expect(calls).toHaveLength(1);
    expect(coordinator.isRunning()).toBe(true);

    resolveFirst("call-1");
    await Promise.all([p1, p2, p3]);
    expect(calls).toEqual([{ silent: false }, { silent: true }]);
    expect(coordinator.isRunning()).toBe(false);

    coordinator.dispose();
    await coordinator.request({ silent: true });
    expect(calls).toHaveLength(2);
  });
});
