import { Radio } from "lucide-react";
import { computeMatchResult, formatOvers } from "../../utils/cricket.js";

function formatMatchOptionLabel(match, currentDemoMatchId) {
  const teams = `${match.sideAName} vs ${match.sideBName}`;
  if (match.id === currentDemoMatchId) {
    const active = match.currentInnings;
    const score = active
      ? ` — ${active.runs}/${active.wickets} (${formatOvers(active.legalBalls)})`
      : "";
    return `LIVE DEMO · ${teams}${score}`;
  }
  if (match.status === "live") {
    return `LIVE · ${teams}`;
  }
  const result = computeMatchResult(match.innings);
  const suffix =
    result.status === "completed" || result.status === "tied"
      ? ` — ${result.summary}`
      : "";
  return `Completed · ${teams}${suffix}`;
}

export function MatchSelector({
  matches,
  currentDemoMatchId,
  selectedMatchId,
  isFollowingLive,
  onSelectMatch,
  onFollowLive,
}) {
  if (!Array.isArray(matches) || matches.length === 0) {
    return null;
  }

  const showReturnToLive =
    Boolean(currentDemoMatchId) &&
    (!isFollowingLive || selectedMatchId !== currentDemoMatchId);

  return (
    <section
      aria-label="Match selector"
      className="kb-card flex flex-col gap-3 p-4 sm:flex-row sm:items-end sm:justify-between"
    >
      <div className="min-w-0 flex-1">
        <label
          htmlFor="match-selector"
          className="mb-1.5 flex items-center gap-2 text-xs font-semibold tracking-wide text-ink-muted uppercase"
        >
          <span>Match</span>
          {isFollowingLive && currentDemoMatchId ? (
            <span className="inline-flex items-center gap-1 rounded-full border border-pitch/30 bg-pitch-soft px-2 py-0.5 text-[10px] font-semibold tracking-normal text-pitch normal-case">
              <Radio className="h-2.5 w-2.5" aria-hidden="true" />
              Following live demo
            </span>
          ) : null}
        </label>
        <select
          id="match-selector"
          value={selectedMatchId ?? ""}
          onChange={(event) => onSelectMatch(event.target.value)}
          className="kb-input min-w-0 text-sm"
        >
          {matches.map((match) => (
            <option key={match.id} value={match.id}>
              {formatMatchOptionLabel(match, currentDemoMatchId)}
            </option>
          ))}
        </select>
      </div>

      {showReturnToLive ? (
        <button
          type="button"
          onClick={onFollowLive}
          className="kb-btn-primary shrink-0 px-4 py-2.5 text-sm"
        >
          <Radio className="h-4 w-4" aria-hidden="true" />
          <span>Return to live</span>
        </button>
      ) : null}
    </section>
  );
}
