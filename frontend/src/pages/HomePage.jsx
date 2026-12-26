import { Activity, Database, RefreshCw, ShieldCheck } from "lucide-react";
import { useEffect, useState } from "react";
import { ConnectionBadge } from "../components/common/ConnectionBadge.jsx";
import { StatePanel } from "../components/common/StatePanel.jsx";
import { fetchMatches } from "../services/matches.js";

function getDemoFeedSummary(data) {
  const demoFeed = data?.demoFeed ?? null;
  const currentDemoMatchId = data?.currentDemoMatchId ?? null;
  return {
    feedId: demoFeed?.id ?? "demo",
    hasActiveMatch: typeof currentDemoMatchId === "string" && currentDemoMatchId.length > 0,
    currentMatchId: currentDemoMatchId,
    lastBallSeq: demoFeed?.lastBallSeq ?? 0,
  };
}

export function HomePage() {
  const [reloadCount, setReloadCount] = useState(0);
  const [state, setState] = useState({
    status: "loading",
    data: null,
    error: null,
  });

  useEffect(() => {
    const controller = new AbortController();

    fetchMatches({ signal: controller.signal })
      .then((data) => {
        if (controller.signal.aborted) {
          return;
        }
        setState({ status: "ready", data, error: null });
      })
      .catch((error) => {
        if (controller.signal.aborted || error?.name === "AbortError") {
          return;
        }
        setState({
          status: "error",
          data: null,
          error: error?.message || "Could not load match data from the server.",
        });
      });

    return () => controller.abort();
  }, [reloadCount]);

  function handleRetry() {
    setState({ status: "loading", data: null, error: null });
    setReloadCount((count) => count + 1);
  }

  const matches = state.data?.matches ?? [];
  const demoSummary = getDemoFeedSummary(state.data);
  const liveCount = matches.filter((match) => match.status === "live").length;
  const completedCount = matches.filter((match) => match.status === "completed").length;

  return (
    <div className="space-y-6">
      <section className="kb-card overflow-hidden p-5 sm:p-7">
        <div className="flex flex-col gap-5 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <p className="text-xs font-semibold tracking-widest text-pitch uppercase">
              Match Centre Foundation
            </p>
            <h1 className="mt-2 text-2xl font-bold tracking-tight text-ink sm:text-3xl">
              Live cricket, built on real-time ground truth
            </h1>
            <p className="mt-2 max-w-2xl text-sm leading-relaxed text-ink-muted">
              This foundation connects to the match API and authentication layer.
              The live scoreboard, ball-by-ball feed, predictions, leaderboard,
              fan chat, and Ask the Match views attach in the next phases.
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <ConnectionBadge status="placeholder" />
            <button
              type="button"
              onClick={handleRetry}
              disabled={state.status === "loading"}
              className="kb-btn-secondary px-3 py-1.5 text-xs"
            >
              <RefreshCw
                className={`h-3.5 w-3.5 ${state.status === "loading" ? "animate-spin" : ""}`}
                aria-hidden="true"
              />
              <span>Refresh</span>
            </button>
          </div>
        </div>
      </section>

      {state.status === "loading" ? (
        <StatePanel
          variant="loading"
          title="Loading match directory"
          description="Fetching the demo feed state and persisted matches from the backend."
        />
      ) : null}

      {state.status === "error" ? (
        <StatePanel
          variant="error"
          title="Unable to load matches"
          description={state.error}
          actionLabel="Try again"
          onAction={handleRetry}
        />
      ) : null}

      {state.status === "ready" && matches.length === 0 ? (
        <StatePanel
          variant="empty"
          title="No matches recorded yet"
          description="The backend responded cleanly, but no actual cricket matches have been created yet. Once the demo simulator runs, matches will appear here."
          actionLabel="Refresh"
          onAction={handleRetry}
        />
      ) : null}

      {state.status === "ready" && matches.length > 0 ? (
        <section
          aria-label="Foundation status summary"
          className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3"
        >
          <article className="kb-card p-5">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-medium text-ink-muted">
                Demo Feed Channel
              </h2>
              <Activity className="h-4 w-4 text-pitch" aria-hidden="true" />
            </div>
            <p className="mt-3 font-mono text-lg font-semibold text-ink">
              {demoSummary.feedId}
            </p>
            <p className="mt-1.5 text-xs text-ink-muted">
              {demoSummary.hasActiveMatch
                ? `Active match linked · Feed seq ${demoSummary.lastBallSeq}`
                : "No active demo match right now"}
            </p>
            {demoSummary.currentMatchId ? (
              <p
                className="mt-2 truncate font-mono text-[11px] text-ink-subtle"
                title={demoSummary.currentMatchId}
              >
                UUID: {demoSummary.currentMatchId}
              </p>
            ) : null}
          </article>

          <article className="kb-card p-5">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-medium text-ink-muted">
                Persisted Matches
              </h2>
              <Database className="h-4 w-4 text-pitch" aria-hidden="true" />
            </div>
            <p className="mt-3 text-2xl font-bold text-ink tabular-nums">
              {matches.length}
            </p>
            <p className="mt-1.5 text-xs text-ink-muted tabular-nums">
              {liveCount} live · {completedCount} completed
            </p>
          </article>

          <article className="kb-card p-5 sm:col-span-2 lg:col-span-1">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-medium text-ink-muted">
                Next UI Phases
              </h2>
              <ShieldCheck className="h-4 w-4 text-pitch" aria-hidden="true" />
            </div>
            <p className="mt-3 text-sm font-semibold text-ink">
              Foundation ready
            </p>
            <p className="mt-1.5 text-xs leading-relaxed text-ink-muted">
              Scoreboard, live Socket.IO feed, commentary, predictions,
              leaderboard, chat, and Ask the Match remain intentionally deferred
              to the next phases.
            </p>
          </article>
        </section>
      ) : null}
    </div>
  );
}
