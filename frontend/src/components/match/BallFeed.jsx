import { deliveryBadge } from "../../utils/cricket.js";
import { StatePanel } from "../common/StatePanel.jsx";

const BADGE_TONE_CLASSES = {
  wicket: "border-danger/40 bg-danger-soft text-danger",
  boundary: "border-pitch/40 bg-pitch-soft text-pitch",
  extra: "border-amber/35 bg-amber-soft text-amber",
  run: "border-line-strong bg-surface-elevated text-ink",
  dot: "border-line bg-canvas/70 text-ink-muted",
};

function resolvePlayerName(explicitName, playerId, playersById) {
  if (typeof explicitName === "string" && explicitName.trim().length > 0) {
    return explicitName.trim();
  }
  if (playerId && playersById instanceof Map) {
    return playersById.get(playerId)?.displayName ?? null;
  }
  return null;
}

function formatPosition(ball) {
  const parts = [];
  if (Number.isInteger(ball.inningsNo)) {
    parts.push(`Inn ${ball.inningsNo}`);
  }
  if (Number.isInteger(ball.overNo) && Number.isInteger(ball.ballInOver)) {
    parts.push(`${ball.overNo}.${ball.ballInOver}`);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

function formatMatchup(ball, playersById) {
  const striker = resolvePlayerName(
    ball.strikerName,
    ball.strikerPlayerId,
    playersById,
  );
  const bowler = resolvePlayerName(
    ball.bowlerName,
    ball.bowlerPlayerId,
    playersById,
  );
  if (striker && bowler) {
    return `${bowler} to ${striker}`;
  }
  if (striker) {
    return striker;
  }
  if (bowler) {
    return bowler;
  }
  return null;
}

function renderCommentary(ball) {
  if (
    ball.commentaryStatus === "completed" &&
    typeof ball.commentary === "string" &&
    ball.commentary.trim().length > 0
  ) {
    return (
      <p className="mt-1.5 text-sm leading-relaxed text-ink">
        {ball.commentary}
      </p>
    );
  }
  if (ball.commentaryStatus === "pending") {
    return (
      <p className="mt-1 text-xs text-ink-subtle italic">
        Commentary pending…
      </p>
    );
  }
  return (
    <p className="mt-1 text-xs text-ink-subtle italic">
      Commentary unavailable
    </p>
  );
}

export function BallFeed({
  balls,
  playersById,
  isLoading,
  error,
  onRefresh,
}) {
  if (isLoading) {
    return (
      <StatePanel
        variant="loading"
        title="Loading ball-by-ball feed"
        description="Fetching persisted deliveries for the selected match."
      />
    );
  }

  if (error) {
    return (
      <StatePanel
        variant="error"
        title="Unable to load delivery history"
        description={error}
        actionLabel={typeof onRefresh === "function" ? "Refresh" : undefined}
        onAction={onRefresh}
      />
    );
  }

  if (!Array.isArray(balls) || balls.length === 0) {
    return (
      <StatePanel
        variant="empty"
        title="No deliveries recorded yet"
        description="Balls will appear here as soon as they are persisted."
      />
    );
  }

  // Newest first without mutating the hook's ordered array.
  const newestFirst = [...balls].reverse();

  return (
    <section aria-label="Ball-by-ball feed" className="kb-card overflow-hidden">
      <div className="flex items-center justify-between gap-2 border-b border-line bg-canvas/40 px-4 py-3 sm:px-6">
        <h2 className="text-sm font-semibold text-ink">Ball-by-Ball Feed</h2>
        <span className="text-xs text-ink-muted tabular-nums">
          {balls.length} {balls.length === 1 ? "delivery" : "deliveries"}
        </span>
      </div>

      <ol className="divide-y divide-line/80">
        {newestFirst.map((ball) => {
          const badge = deliveryBadge(ball);
          const toneClass = BADGE_TONE_CLASSES[badge.tone] ?? BADGE_TONE_CLASSES.run;
          const position = formatPosition(ball);
          const matchup = formatMatchup(ball, playersById);

          return (
            <li
              key={ball.id}
              className="flex items-start gap-3 px-4 py-3.5 sm:px-6"
            >
              <span
                className={`mt-0.5 inline-flex min-w-[3.25rem] shrink-0 items-center justify-center rounded-lg border px-2 py-1 text-center font-mono text-xs font-bold tabular-nums ${toneClass}`}
                aria-label={badge.ariaLabel}
              >
                {badge.label}
              </span>

              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-ink-muted">
                  {position ? (
                    <span className="font-mono font-semibold text-ink tabular-nums">
                      {position}
                    </span>
                  ) : null}
                  {matchup ? (
                    <span className="truncate">{matchup}</span>
                  ) : null}
                </div>
                {renderCommentary(ball)}
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
