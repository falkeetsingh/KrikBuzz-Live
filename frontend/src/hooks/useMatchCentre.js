import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { API_BASE_URL } from "../config/env.js";
import { useAuth } from "../context/auth-context.js";
import { createLiveFeed } from "../services/live-feed.js";
import { fetchMatchBalls, fetchMatches } from "../services/matches.js";
import {
  DEMO_FEED_ID,
  applySnapshotScoreboard,
  attachCommentaryToMap,
  clearFeedCursors,
  createRefreshCoordinator,
  fetchAllMatchBalls,
  mapConnectionStatus,
  mergeBallIntoMap,
  normalizeSocketBall,
  resolveSelectionAfterMatchesLoad,
  shouldRefreshMatchProjection,
  sortMatchBalls,
} from "../utils/match-centre.js";

const FATAL_AUTH_CODES = new Set([
  "AUTHENTICATION_REQUIRED",
  "TOKEN_EXPIRED",
]);

/**
 * Manage match discovery, paginated HTTP ball history, and authenticated live
 * demo Socket.IO updates while keeping HTTP history and socket cursors separate.
 */
export function useMatchCentre() {
  const { token, isAuthenticated, handleUnauthorized } = useAuth();

  const [matchesData, setMatchesData] = useState(null);
  const [selectedMatchId, setSelectedMatchId] = useState(null);
  const [isFollowingLive, setIsFollowingLive] = useState(true);
  const [ballsById, setBallsById] = useState(() => new Map());
  const [isLoadingMatches, setIsLoadingMatches] = useState(true);
  const [isLoadingBalls, setIsLoadingBalls] = useState(false);
  const [matchesError, setMatchesError] = useState(null);
  const [ballsError, setBallsError] = useState(null);
  const [connectionStatus, setConnectionStatus] = useState("placeholder");
  const [feedError, setFeedError] = useState(null);
  const [feedRestartCount, setFeedRestartCount] = useState(0);
  const [ballsReloadCount, setBallsReloadCount] = useState(0);

  // Authoritative refs updated synchronously outside React state updaters so
  // StrictMode double-invocations cannot lose pending commentary or read stale
  // ball history when computing over positions or refresh decisions.
  const ballsByIdRef = useRef(new Map());
  const pendingCommentaryRef = useRef(new Map());
  const selectedMatchIdRef = useRef(null);
  const isFollowingLiveRef = useRef(true);
  const matchesDataRef = useRef(null);
  const matchesCoordinatorRef = useRef(null);
  const matchesAbortRef = useRef(null);
  const ballsRequestVersionRef = useRef(0);
  const historyAbortRef = useRef(null);
  const activeTokenRef = useRef(token);
  const chatListenersRef = useRef(new Set());
  const wasAuthenticatedRef = useRef(isAuthenticated);

  useEffect(() => {
    selectedMatchIdRef.current = selectedMatchId;
  }, [selectedMatchId]);

  useEffect(() => {
    isFollowingLiveRef.current = isFollowingLive;
  }, [isFollowingLive]);

  useEffect(() => {
    matchesDataRef.current = matchesData;
  }, [matchesData]);

  useEffect(() => {
    activeTokenRef.current = token;
  }, [token]);

  const players = useMemo(() => matchesData?.players ?? [], [matchesData]);
  const matches = useMemo(() => matchesData?.matches ?? [], [matchesData]);
  const currentDemoMatchId = matchesData?.currentDemoMatchId ?? null;

  const playersById = useMemo(
    () => new Map(players.map((player) => [player.id, player])),
    [players],
  );

  // Single coordinated match-directory loader shared by initial hydration and
  // all subsequent refreshes. Uses a dirty flag so requests during an in-flight
  // load coalesce into exactly one follow-up fetch instead of being dropped.
  useEffect(() => {
    let disposed = false;

    const coordinator = createRefreshCoordinator(async ({ silent = false } = {}) => {
      if (disposed) {
        return null;
      }
      const controller = new AbortController();
      matchesAbortRef.current = controller;
      if (!silent) {
        setIsLoadingMatches(true);
      }

      try {
        const data = await fetchMatches({ signal: controller.signal });
        if (disposed || controller.signal.aborted) {
          return null;
        }
        matchesDataRef.current = data;
        setMatchesData(data);
        setMatchesError(null);

        const nextSelected = resolveSelectionAfterMatchesLoad({
          matches: data?.matches ?? [],
          currentDemoMatchId: data?.currentDemoMatchId ?? null,
          selectedMatchId: selectedMatchIdRef.current,
          isFollowingLive: isFollowingLiveRef.current,
        });
        selectedMatchIdRef.current = nextSelected;
        setSelectedMatchId(nextSelected);
        return data;
      } catch (error) {
        if (disposed || controller.signal.aborted || error?.name === "AbortError") {
          return null;
        }
        setMatchesError(error?.message || "Could not load match directory.");
        return null;
      } finally {
        if (matchesAbortRef.current === controller) {
          matchesAbortRef.current = null;
        }
        if (!disposed && !controller.signal.aborted) {
          setIsLoadingMatches(false);
        }
      }
    });

    matchesCoordinatorRef.current = coordinator;
    void coordinator.request({ silent: true });

    return () => {
      disposed = true;
      coordinator.dispose();
      matchesAbortRef.current?.abort();
      matchesAbortRef.current = null;
      if (matchesCoordinatorRef.current === coordinator) {
        matchesCoordinatorRef.current = null;
      }
    };
  }, []);

  const requestMatchesRefresh = useCallback((options = {}) => {
    return matchesCoordinatorRef.current?.request(options) ?? Promise.resolve(null);
  }, []);

  // Paginated HTTP ball history hydration whenever the selected match UUID changes.
  useEffect(() => {
    if (!selectedMatchId) {
      return undefined;
    }

    historyAbortRef.current?.abort();
    const controller = new AbortController();
    historyAbortRef.current = controller;
    const requestVersion = ballsRequestVersionRef.current + 1;
    ballsRequestVersionRef.current = requestVersion;

    Promise.resolve().then(() => {
      if (
        controller.signal.aborted ||
        requestVersion !== ballsRequestVersionRef.current
      ) {
        return;
      }
      setIsLoadingBalls(true);
      setBallsError(null);
    });

    fetchAllMatchBalls({
      fetchBalls: fetchMatchBalls,
      matchId: selectedMatchId,
      limit: 100,
      signal: controller.signal,
    })
      .then(({ balls }) => {
        if (
          controller.signal.aborted ||
          requestVersion !== ballsRequestVersionRef.current
        ) {
          return;
        }

        // Pure deterministic merge performed outside React state updaters.
        let nextMap = new Map();
        let nextPending = pendingCommentaryRef.current;

        // Preserve any newer live balls already received for this exact match.
        for (const existing of ballsByIdRef.current.values()) {
          if (existing.matchId === selectedMatchId) {
            nextMap.set(existing.id, existing);
          }
        }
        for (const ball of balls) {
          const merged = mergeBallIntoMap(nextMap, nextPending, ball);
          nextMap = merged.ballsById;
          nextPending = merged.pendingCommentaryByBallId;
        }

        ballsByIdRef.current = nextMap;
        pendingCommentaryRef.current = nextPending;
        setBallsById(nextMap);
        setBallsError(null);
      })
      .catch((error) => {
        if (
          controller.signal.aborted ||
          error?.name === "AbortError" ||
          requestVersion !== ballsRequestVersionRef.current
        ) {
          return;
        }
        setBallsError(error?.message || "Could not load delivery history.");
      })
      .finally(() => {
        if (
          !controller.signal.aborted &&
          requestVersion === ballsRequestVersionRef.current
        ) {
          setIsLoadingBalls(false);
        }
      });

    return () => {
      controller.abort();
    };
  }, [selectedMatchId, ballsReloadCount]);

  // Authenticated permanent demo feed Socket.IO subscription.
  // Never subscribes using the demo match UUID; always uses `demo`.
  useEffect(() => {
    if (!isAuthenticated || !token) {
      return undefined;
    }

    const feed = createLiveFeed({
      url: API_BASE_URL,
      token: () => activeTokenRef.current,
      matchId: DEMO_FEED_ID,
      onStatus(status, details) {
        const errorCode = details?.data?.code ?? details?.code ?? null;
        if (FATAL_AUTH_CODES.has(errorCode)) {
          setConnectionStatus("disconnected");
          setFeedError({
            code: errorCode,
            message:
              details?.message ||
              "Your session expired. Sign in again for live updates.",
          });
          handleUnauthorized(401, activeTokenRef.current);
          return;
        }

        if (status === "connected") {
          setFeedError(null);
          setConnectionStatus("live");
          return;
        }
        if (status === "connection-error" || status === "feed-error") {
          setConnectionStatus("disconnected");
          setFeedError({
            code: errorCode ?? "FEED_ERROR",
            message:
              errorCode === "FUTURE_CURSOR"
                ? "Your saved feed cursor is ahead of server history. Reset the cursor to resume live updates."
                : details?.message || "Live feed connection interrupted.",
          });
          return;
        }
        setConnectionStatus(mapConnectionStatus(status));
      },
    });

    const unsubscribe = feed.subscribe((event) => {
      if (!event || !event.type) {
        return;
      }

      if (event.type === "commentary") {
        if (event.actualMatchId !== selectedMatchIdRef.current) {
          return;
        }
        const result = attachCommentaryToMap(
          ballsByIdRef.current,
          pendingCommentaryRef.current,
          event,
        );
        ballsByIdRef.current = result.ballsById;
        pendingCommentaryRef.current = result.pendingCommentaryByBallId;
        setBallsById(result.ballsById);
        return;
      }

      if (event.type !== "ball") {
        return;
      }

      const currentData = matchesDataRef.current;
      const knownDemoMatchId = currentData?.currentDemoMatchId ?? null;
      const matchTransitioned =
        knownDemoMatchId !== null && event.actualMatchId !== knownDemoMatchId;

      if (matchTransitioned) {
        // Keep the demo socket intact and refresh authoritative match snapshots.
        void requestMatchesRefresh({ silent: true });
        if (!isFollowingLiveRef.current) {
          return;
        }
      }

      if (event.actualMatchId !== selectedMatchIdRef.current) {
        if (isFollowingLiveRef.current && event.actualMatchId) {
          void requestMatchesRefresh({ silent: true });
        }
        return;
      }

      const activeSnapshot = (currentData?.matches ?? []).find(
        (match) => match.id === event.actualMatchId,
      );
      const rosterMap = new Map(
        (currentData?.players ?? []).map((player) => [player.id, player]),
      );
      const inningsMap = new Map(
        (activeSnapshot?.innings ?? []).map((inning) => [inning.id, inning]),
      );

      // Compute normalized ball, merged state, and refresh decision purely
      // outside React state updaters using the synchronous authoritative refs.
      const normalized = normalizeSocketBall(event, {
        playersById: rosterMap,
        inningsById: inningsMap,
        ballsById: ballsByIdRef.current,
      });
      if (!normalized) {
        return;
      }

      const merged = mergeBallIntoMap(
        ballsByIdRef.current,
        pendingCommentaryRef.current,
        normalized,
      );
      ballsByIdRef.current = merged.ballsById;
      pendingCommentaryRef.current = merged.pendingCommentaryByBallId;
      setBallsById(merged.ballsById);

      const ordered = sortMatchBalls(merged.ballsById);
      const projected = activeSnapshot
        ? applySnapshotScoreboard(activeSnapshot, ordered)
        : null;
      if (shouldRefreshMatchProjection(normalized, projected)) {
        void requestMatchesRefresh({ silent: true });
      }
    });

    const unsubscribeChat = feed.subscribeChat((event) => {
      for (const listener of chatListenersRef.current) {
        try {
          listener(event);
        } catch (error) {
          console.error("Chat subscriber failed:", error);
        }
      }
    });

    let cancelled = false;
    Promise.resolve().then(() => {
      if (!cancelled && !feed.connected) {
        setConnectionStatus("connecting");
      }
    });
    feed.connect();

    return () => {
      cancelled = true;
      unsubscribeChat();
      unsubscribe();
      feed.close();
    };
  }, [
    isAuthenticated,
    token,
    feedRestartCount,
    handleUnauthorized,
    requestMatchesRefresh,
  ]);

  const orderedBalls = useMemo(() => {
    const filtered = new Map();
    for (const [id, ball] of ballsById.entries()) {
      if (ball.matchId === selectedMatchId) {
        filtered.set(id, ball);
      }
    }
    return sortMatchBalls(filtered);
  }, [ballsById, selectedMatchId]);

  const selectedSnapshot = useMemo(
    () => matches.find((match) => match.id === selectedMatchId) ?? null,
    [matches, selectedMatchId],
  );

  const selectedMatch = useMemo(
    () => applySnapshotScoreboard(selectedSnapshot, orderedBalls),
    [selectedSnapshot, orderedBalls],
  );

  const selectMatch = useCallback((matchId) => {
    if (typeof matchId !== "string" || matchId.length === 0) {
      return;
    }
    const following = matchId === matchesDataRef.current?.currentDemoMatchId;
    isFollowingLiveRef.current = following;
    setIsFollowingLive(following);
    selectedMatchIdRef.current = matchId;
    setSelectedMatchId(matchId);
    const emptyBalls = new Map();
    ballsByIdRef.current = emptyBalls;
    pendingCommentaryRef.current = new Map();
    setBallsById(emptyBalls);
    setBallsError(null);
  }, []);

  const followLiveMatch = useCallback(() => {
    const liveId = matchesDataRef.current?.currentDemoMatchId;
    if (!liveId) {
      return;
    }
    isFollowingLiveRef.current = true;
    setIsFollowingLive(true);
    if (selectedMatchIdRef.current !== liveId) {
      selectedMatchIdRef.current = liveId;
      setSelectedMatchId(liveId);
      const emptyBalls = new Map();
      ballsByIdRef.current = emptyBalls;
      pendingCommentaryRef.current = new Map();
      setBallsById(emptyBalls);
      setBallsError(null);
    }
  }, []);

  // Reconcile public match snapshot and ball history cleanly after logout so
  // no stale authenticated/live-projected state remains displayed.
  useEffect(() => {
    const loggedOut = wasAuthenticatedRef.current && !isAuthenticated;
    wasAuthenticatedRef.current = isAuthenticated;
    if (!loggedOut) {
      return;
    }

    historyAbortRef.current?.abort();
    ballsRequestVersionRef.current += 1;
    ballsByIdRef.current = new Map();
    pendingCommentaryRef.current = new Map();

    Promise.resolve().then(() => {
      setBallsById(new Map());
      setBallsError(null);
      setFeedError(null);
      setConnectionStatus("placeholder");
      setBallsReloadCount((count) => count + 1);
    });
    void requestMatchesRefresh({ silent: false });
  }, [isAuthenticated, requestMatchesRefresh]);

  const refresh = useCallback(async () => {
    const prevSelectedId = selectedMatchIdRef.current;
    const data = await requestMatchesRefresh({ silent: false });
    // Re-fetch authoritative ball history for the same match so manual Refresh
    // reconciles scoreboard, match selector, and ball feed together. If the
    // match ID changed during refresh, the selectedMatchId effect already reloads.
    if (data && prevSelectedId && selectedMatchIdRef.current === prevSelectedId) {
      setBallsReloadCount((count) => count + 1);
    }
  }, [requestMatchesRefresh]);

  const retryBalls = useCallback(() => {
    if (!selectedMatchIdRef.current) {
      return;
    }
    setBallsReloadCount((count) => count + 1);
  }, []);

  const resetFeedCursor = useCallback(() => {
    try {
      if (typeof window !== "undefined") {
        clearFeedCursors(window.localStorage, DEMO_FEED_ID);
      }
    } catch {
      // Ignore SecurityError / restricted localStorage access.
    }
    setFeedError(null);
    setConnectionStatus("connecting");
    setFeedRestartCount((count) => count + 1);
  }, []);

  const subscribeToChat = useCallback((listener) => {
    if (typeof listener !== "function") {
      return () => {};
    }
    chatListenersRef.current.add(listener);
    return () => {
      chatListenersRef.current.delete(listener);
    };
  }, []);

  const effectiveConnectionStatus =
    !isAuthenticated || !token ? "placeholder" : connectionStatus;

  return {
    matches,
    players,
    playersById,
    currentDemoMatchId,
    selectedMatchId,
    isFollowingLive,
    selectedMatch,
    balls: orderedBalls,
    isLoadingMatches,
    isLoadingBalls,
    matchesError,
    ballsError,
    connectionStatus: effectiveConnectionStatus,
    feedError: isAuthenticated && token ? feedError : null,
    selectMatch,
    followLiveMatch,
    refresh,
    retryBalls,
    resetFeedCursor,
    subscribeToChat,
  };
}
