import { Trophy } from "lucide-react";
import {
  computeMatchResult,
  formatOvers,
  formatRunRate,
} from "../../utils/cricket.js";

function pickDisplayInnings(match) {
  const innings = Array.isArray(match?.innings) ? match.innings : [];
  if (match?.currentInnings) {
    return match.currentInnings;
  }
  if (match?.status === "live") {
    return innings.find((inning) => inning.status === "in_progress") ?? null;
  }
  // For completed matches, spotlight the latest innings that exists.
  const ordered = [...innings].sort((a, b) => b.inningsNo - a.inningsNo);
  return ordered[0] ?? null;
}

export function Scoreboard({ match }) {
  if (!match) {
    return null;
  }

  const innings = Array.isArray(match.innings) ? match.innings : [];
  const primaryInnings = pickDisplayInnings(match);
  const otherInnings = innings.filter(
    (inning) => inning.id !== primaryInnings?.id,
  );
  const isLive = match.status === "live";
  const result = !isLive ? computeMatchResult(innings) : null;
  const runRate = primaryInnings
    ? formatRunRate(primaryInnings.runs, primaryInnings.legalBalls)
    : null;
  const runsNeeded =
    isLive &&
    primaryInnings?.inningsNo === 2 &&
    Number.isSafeInteger(match.target)
      ? Math.max(match.target - primaryInnings.runs, 0)
      : null;

  return (
    <section aria-label="Scoreboard" className="kb-card overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line bg-canvas/40 px-4 py-3 sm:px-6">
        <div className="flex min-w-0 items-center gap-2.5">
          <span
            className={`inline-flex shrink-0 items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold tracking-wide uppercase ${
              isLive
                ? "border-pitch/35 bg-pitch-soft text-pitch"
                : "border-line-strong bg-surface-elevated text-ink-muted"
            }`}
          >
            {isLive ? "Live" : "Completed"}
          </span>
          <h2 className="truncate text-sm font-semibold text-ink sm:text-base">
            {match.sideAName} vs {match.sideBName}
          </h2>
        </div>
        <span
          className="font-mono text-[11px] text-ink-subtle"
          title={`Match ID: ${match.id}`}
        >
          {match.id.slice(0, 8)}
        </span>
      </div>

      <div className="p-4 sm:p-6">
        {primaryInnings ? (
          <div aria-live="polite" aria-atomic="true">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
              <div className="min-w-0">
                <p className="text-xs font-medium tracking-wide text-ink-muted uppercase">
                  Innings {primaryInnings.inningsNo} ·{" "}
                  {primaryInnings.battingTeam} batting
                </p>
                <div className="mt-1.5 flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <span className="text-4xl font-bold tracking-tight text-ink tabular-nums sm:text-5xl">
                    {primaryInnings.runs}/{primaryInnings.wickets}
                  </span>
                  <span className="text-base font-medium text-ink-muted tabular-nums sm:text-lg">
                    ({formatOvers(primaryInnings.legalBalls)} ov)
                  </span>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 sm:flex-col sm:items-end">
                <span className="rounded-lg border border-line bg-surface-elevated px-3 py-1.5 text-xs font-medium text-ink tabular-nums">
                  CRR {runRate ?? "—"}
                </span>
                {isLive && Number.isSafeInteger(match.target) ? (
                  <span className="rounded-lg border border-pitch/30 bg-pitch-soft px-3 py-1.5 text-xs font-semibold text-pitch tabular-nums">
                    Target {match.target}
                    {runsNeeded !== null ? ` · Need ${runsNeeded}` : ""}
                  </span>
                ) : null}
              </div>
            </div>

            {primaryInnings.bowlingTeam ? (
              <p className="mt-2 text-xs text-ink-subtle">
                Bowling: {primaryInnings.bowlingTeam}
              </p>
            ) : null}
          </div>
        ) : (
          <div className="py-4 text-sm text-ink-muted">
            Current innings information is unavailable right now.
          </div>
        )}

        {otherInnings.length > 0 ? (
          <div className="mt-4 space-y-1.5 border-t border-line/80 pt-3">
            {otherInnings.map((inning) => {
              const otherRate = formatRunRate(inning.runs, inning.legalBalls);
              return (
                <div
                  key={inning.id}
                  className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-muted sm:text-sm"
                >
                  <span className="font-medium text-ink">
                    Inn {inning.inningsNo} · {inning.battingTeam}
                  </span>
                  <span className="tabular-nums">
                    {inning.runs}/{inning.wickets} ({formatOvers(inning.legalBalls)}{" "}
                    ov){otherRate ? ` · CRR ${otherRate}` : ""}
                  </span>
                </div>
              );
            })}
          </div>
        ) : null}

        {!isLive && result ? (
          <div className="mt-4 flex items-center gap-2 rounded-xl border border-line-strong bg-surface-elevated px-3.5 py-2.5 text-sm font-medium text-ink">
            <Trophy className="h-4 w-4 shrink-0 text-pitch" aria-hidden="true" />
            <span>{result.summary}</span>
          </div>
        ) : null}
      </div>
    </section>
  );
}
