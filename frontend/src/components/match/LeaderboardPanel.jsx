import { AlertCircle, Loader2, LogIn, RefreshCw, Trophy } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { useAuth } from "../../context/auth-context.js";
import { fetchLeaderboard } from "../../services/predictions.js";

export function LeaderboardPanel({ matchId, refreshKey }) {
  const { user, token, isAuthenticated } = useAuth();
  const location = useLocation();

  const [entries, setEntries] = useState([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState(null);
  const requestVersionRef = useRef(0);
  const abortRef = useRef(null);

  const loadLeaderboard = useCallback(() => {
    if (!isAuthenticated || !token || !matchId) {
      return;
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const version = requestVersionRef.current + 1;
    requestVersionRef.current = version;

    setIsLoading(true);
    setError(null);

    fetchLeaderboard({ matchId, token, signal: controller.signal })
      .then((leaderboard) => {
        if (
          controller.signal.aborted ||
          version !== requestVersionRef.current
        ) {
          return;
        }
        setEntries(Array.isArray(leaderboard) ? leaderboard : []);
      })
      .catch((err) => {
        if (
          controller.signal.aborted ||
          err?.name === "AbortError" ||
          version !== requestVersionRef.current
        ) {
          return;
        }
        setError(err?.message || "Could not load leaderboard.");
      })
      .finally(() => {
        if (
          !controller.signal.aborted &&
          version === requestVersionRef.current
        ) {
          setIsLoading(false);
        }
      });
  }, [isAuthenticated, token, matchId]);

  useEffect(() => {
    if (!isAuthenticated || !token || !matchId) {
      return undefined;
    }
    const timer = Promise.resolve().then(() => {
      loadLeaderboard();
    });
    void timer;
    return () => {
      abortRef.current?.abort();
    };
  }, [isAuthenticated, token, matchId, refreshKey, loadLeaderboard]);

  const tiedRanks = useMemo(() => {
    const counts = new Map();
    for (const entry of entries) {
      counts.set(entry.rank, (counts.get(entry.rank) ?? 0) + 1);
    }
    return new Set(
      [...counts.entries()]
        .filter(([, count]) => count > 1)
        .map(([rank]) => rank),
    );
  }, [entries]);

  return (
    <section aria-label="Match leaderboard" className="kb-card p-4 sm:p-5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Trophy className="h-4 w-4 text-pitch" aria-hidden="true" />
          <h2 className="text-sm font-semibold text-ink">Leaderboard</h2>
        </div>
        {isAuthenticated && matchId ? (
          <button
            type="button"
            onClick={loadLeaderboard}
            disabled={isLoading}
            className="kb-btn-secondary px-2.5 py-1 text-xs"
            aria-label="Refresh leaderboard"
          >
            <RefreshCw
              className={`h-3 w-3 ${isLoading ? "animate-spin" : ""}`}
              aria-hidden="true"
            />
            <span>Refresh</span>
          </button>
        ) : null}
      </div>

      {!isAuthenticated ? (
        <div className="mt-3 flex flex-col items-start gap-2 rounded-xl border border-line bg-canvas/50 p-3 text-xs text-ink-muted">
          <span>Sign in to view scored match rankings.</span>
          <Link
            to="/auth"
            state={{ from: location }}
            className="kb-btn-secondary px-3 py-1.5 text-xs no-underline"
          >
            <LogIn className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Sign in</span>
          </Link>
        </div>
      ) : isLoading && entries.length === 0 ? (
        <div className="mt-3 flex items-center gap-2 py-4 text-xs text-ink-muted" role="status">
          <Loader2 className="h-4 w-4 animate-spin text-pitch" aria-hidden="true" />
          <span>Loading leaderboard…</span>
        </div>
      ) : error ? (
        <div
          role="alert"
          className="mt-3 flex items-start gap-2 rounded-lg border border-danger/35 bg-danger-soft px-3 py-2 text-xs text-danger"
        >
          <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span>{error}</span>
        </div>
      ) : entries.length === 0 ? (
        <p className="mt-3 rounded-xl border border-line bg-canvas/50 px-3 py-4 text-center text-xs text-ink-muted">
          No scored predictions for this match yet. Pending picks appear once
          their over completes.
        </p>
      ) : (
        <ol className="mt-3 divide-y divide-line/80 rounded-xl border border-line bg-canvas/40">
          {entries.map((entry) => {
            const isCurrentUser = user?.id === entry.userId;
            const isTied = tiedRanks.has(entry.rank);
            return (
              <li
                key={entry.userId}
                className={`flex items-center justify-between gap-2 px-3 py-2.5 text-xs ${
                  isCurrentUser ? "bg-pitch-soft/60" : ""
                }`}
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <span className="w-8 shrink-0 font-mono font-bold text-ink-muted tabular-nums">
                    #{entry.rank}
                    {isTied ? "=" : ""}
                  </span>
                  <span className="truncate font-medium text-ink">
                    {entry.name}
                    {isCurrentUser ? (
                      <span className="ml-1.5 text-[10px] font-semibold text-pitch">
                        (You)
                      </span>
                    ) : null}
                  </span>
                </div>
                <span className="shrink-0 font-mono font-bold text-ink tabular-nums">
                  {entry.points} pts
                </span>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
