import { AlertCircle, CheckCircle2, Loader2, Lock, LogIn } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { useAuth } from "../../context/auth-context.js";
import {
  fetchMyPrediction,
  submitPrediction,
} from "../../services/predictions.js";
import { deriveNextPredictionTarget } from "../../utils/match-centre.js";

const BUCKETS = [
  { id: "0-5", label: "0–5", hint: "Tight over" },
  { id: "6-10", label: "6–10", hint: "Steady scoring" },
  { id: "11+", label: "11+", hint: "Big over" },
];

const STATUS_BADGES = {
  pending: {
    label: "Pending",
    className: "bg-surface-elevated text-ink-muted border-line-strong",
  },
  locked: {
    label: "Locked",
    className: "bg-amber-soft text-amber border-amber/35",
  },
  scored: {
    label: "Scored",
    className: "bg-pitch-soft text-pitch border-pitch/35",
  },
};

function PredictionTimestamp({ prediction }) {
  if (!prediction?.createdAt) {
    return null;
  }
  const created = new Date(prediction.createdAt);
  const scored = prediction.scoredAt ? new Date(prediction.scoredAt) : null;
  if (!Number.isFinite(created.getTime())) {
    return null;
  }
  return (
    <p className="mt-1 text-[11px] text-ink-subtle tabular-nums">
      Submitted {created.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
      {scored && Number.isFinite(scored.getTime())
        ? ` · Scored ${scored.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`
        : ""}
    </p>
  );
}

export function PredictionPanel({ match, balls, onPredictionSaved }) {
  const { user, token, isAuthenticated } = useAuth();
  const location = useLocation();
  const matchId = match?.id ?? null;
  const isFan = user?.role === "fan";

  const liveTarget = useMemo(
    () => deriveNextPredictionTarget(match, balls),
    [match, balls],
  );

  // Default to the active upcoming over when available; users can also browse
  // any innings/over to inspect previously submitted locked or scored picks.
  const [manualSelection, setManualSelection] = useState(null);
  const viewInnings = manualSelection?.innings ?? liveTarget.inningsNo ?? 1;
  const viewOver = manualSelection?.over ?? liveTarget.overNo ?? 1;

  const isViewingUpcomingTarget =
    liveTarget.canPredict &&
    viewInnings === liveTarget.inningsNo &&
    viewOver === liveTarget.overNo;

  const targetKey = `${matchId ?? ""}:${user?.id ?? ""}:${viewInnings}:${viewOver}`;

  const [fetchedState, setFetchedState] = useState({
    key: null,
    prediction: null,
    error: null,
    isLoading: false,
  });
  const [selectedBucket, setSelectedBucket] = useState("6-10");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitErrorState, setSubmitErrorState] = useState({ key: null, message: null });
  const [feedbackState, setFeedbackState] = useState({ key: null, message: null });

  const fetchAbortRef = useRef(null);
  const fetchVersionRef = useRef(0);
  const submitAbortRef = useRef(null);
  const activeKeyRef = useRef(targetKey);

  useEffect(() => {
    activeKeyRef.current = targetKey;
  }, [targetKey]);

  const loadPrediction = useCallback(
    async ({ key, signal }) => {
      if (!isAuthenticated || !token || !matchId) {
        return null;
      }
      const version = fetchVersionRef.current + 1;
      fetchVersionRef.current = version;

      try {
        const prediction = await fetchMyPrediction({
          matchId,
          innings: viewInnings,
          overNo: viewOver,
          token,
          signal,
        });
        if (
          signal?.aborted ||
          version !== fetchVersionRef.current ||
          activeKeyRef.current !== key
        ) {
          return null;
        }
        setFetchedState({
          key,
          prediction,
          error: null,
          isLoading: false,
        });
        if (prediction?.bucket) {
          setSelectedBucket(prediction.bucket);
        }
        return prediction;
      } catch (err) {
        if (
          signal?.aborted ||
          err?.name === "AbortError" ||
          version !== fetchVersionRef.current ||
          activeKeyRef.current !== key
        ) {
          return null;
        }
        setFetchedState({
          key,
          prediction: null,
          error: err?.message || "Could not load your prediction.",
          isLoading: false,
        });
        return null;
      }
    },
    [isAuthenticated, token, matchId, viewInnings, viewOver],
  );

  // Re-fetch authoritative prediction state whenever match, user, innings,
  // over, over start/completion, or innings/match completion status changes.
  const viewedInningsSnapshot = (match?.innings ?? []).find(
    (inning) => inning.inningsNo === viewInnings,
  );
  const viewedCompletedOvers = viewedInningsSnapshot
    ? Math.floor((viewedInningsSnapshot.legalBalls ?? 0) / 6)
    : 0;
  const overStatusSignature = `${liveTarget.lastStartedOver}:${viewedCompletedOvers}:${viewedInningsSnapshot?.status ?? ""}:${match?.status ?? ""}`;
  useEffect(() => {
    if (!isAuthenticated || !token || !matchId) {
      return undefined;
    }

    fetchAbortRef.current?.abort();
    const controller = new AbortController();
    fetchAbortRef.current = controller;
    const key = targetKey;

    Promise.resolve().then(() => {
      if (controller.signal.aborted || activeKeyRef.current !== key) {
        return;
      }
      setFetchedState((prev) =>
        prev.key === key
          ? { ...prev, isLoading: true, error: null }
          : { key, prediction: null, error: null, isLoading: true },
      );
      void loadPrediction({ key, signal: controller.signal });
    });

    return () => {
      controller.abort();
    };
  }, [
    isAuthenticated,
    token,
    matchId,
    targetKey,
    overStatusSignature,
    loadPrediction,
  ]);

  useEffect(() => {
    return () => {
      submitAbortRef.current?.abort();
    };
  }, [targetKey]);

  // Never display another match/innings/over's prediction or message while switching.
  const matchesCurrentKey = fetchedState.key === targetKey;
  const persistedPrediction = matchesCurrentKey ? fetchedState.prediction : null;
  const loadError = matchesCurrentKey ? fetchedState.error : null;
  const submitError = submitErrorState.key === targetKey ? submitErrorState.message : null;
  const feedback = feedbackState.key === targetKey ? feedbackState.message : null;
  const isLoading = matchesCurrentKey ? fetchedState.isLoading : Boolean(isAuthenticated && token && matchId);

  const canEdit =
    isFan &&
    (persistedPrediction
      ? persistedPrediction.canUpdate
      : isViewingUpcomingTarget);

  async function handleSubmit(event) {
    event.preventDefault();
    if (!matchId || !token || !canEdit || isSubmitting) {
      return;
    }

    const submittedKey = targetKey;
    submitAbortRef.current?.abort();
    const controller = new AbortController();
    submitAbortRef.current = controller;

    setIsSubmitting(true);
    setSubmitErrorState({ key: null, message: null });
    setFeedbackState({ key: null, message: null });

    try {
      const saved = await submitPrediction({
        matchId,
        token,
        innings: viewInnings,
        over: viewOver,
        bucket: selectedBucket,
        signal: controller.signal,
      });
      if (
        controller.signal.aborted ||
        activeKeyRef.current !== submittedKey
      ) {
        return;
      }

      // Refresh authoritative server state (status, locked, canUpdate, points).
      const refreshed = await loadPrediction({
        key: submittedKey,
        signal: controller.signal,
      });
      if (
        controller.signal.aborted ||
        activeKeyRef.current !== submittedKey
      ) {
        return;
      }

      const display = refreshed ?? saved;
      setFeedbackState({
        key: submittedKey,
        message: `Saved ${display.bucket} runs for Inn ${display.innings} Over ${display.over}.`,
      });
      onPredictionSaved?.(display);
    } catch (err) {
      if (
        controller.signal.aborted ||
        err?.name === "AbortError" ||
        activeKeyRef.current !== submittedKey
      ) {
        return;
      }
      if (err?.status === 409) {
        setSubmitErrorState({
          key: submittedKey,
          message:
            err.message ||
            "This over is already locked. Wait for the next over to predict.",
        });
        // Refresh authoritative locked status from backend.
        void loadPrediction({ key: submittedKey, signal: controller.signal });
      } else if (err?.status === 403) {
        setSubmitErrorState({
          key: submittedKey,
          message: "Only fan accounts can submit over predictions.",
        });
      } else {
        setSubmitErrorState({
          key: submittedKey,
          message: err?.message || "Could not save your prediction.",
        });
      }
    } finally {
      if (submitAbortRef.current === controller) {
        submitAbortRef.current = null;
      }
      if (activeKeyRef.current === submittedKey) {
        setIsSubmitting(false);
      }
    }
  }

  function handleInningsChange(event) {
    const nextInnings = Number(event.target.value);
    setSubmitErrorState({ key: null, message: null });
    setFeedbackState({ key: null, message: null });
    setManualSelection({ innings: nextInnings, over: viewOver });
  }

  function handleOverChange(event) {
    const nextOver = Number(event.target.value);
    setSubmitErrorState({ key: null, message: null });
    setFeedbackState({ key: null, message: null });
    setManualSelection({ innings: viewInnings, over: nextOver });
  }

  function handleJumpToUpcoming() {
    setSubmitErrorState({ key: null, message: null });
    setFeedbackState({ key: null, message: null });
    setManualSelection(null);
  }

  const badge = persistedPrediction
    ? STATUS_BADGES[persistedPrediction.status] ?? STATUS_BADGES.pending
    : null;

  return (
    <section aria-label="Over predictions" className="kb-card p-4 sm:p-5">
      <div className="flex items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-ink">Over Predictions</h2>
          <p className="mt-0.5 text-xs text-ink-muted">
            Exact: 10 pts · Adjacent: 3 pts · Locks on first ball of the over
          </p>
        </div>
        <span className="shrink-0 rounded-full border border-pitch/30 bg-pitch-soft px-2.5 py-0.5 font-mono text-[11px] font-semibold text-pitch tabular-nums">
          Inn {viewInnings} · Ov {viewOver}
        </span>
      </div>

      {!isAuthenticated ? (
        <div className="mt-4 flex flex-col items-start gap-3 rounded-xl border border-line bg-canvas/50 p-3.5 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-xs text-ink-muted">
            Sign in with a fan account to view and submit over predictions.
          </p>
          <Link
            to="/auth"
            state={{ from: location }}
            className="kb-btn-secondary shrink-0 px-3 py-1.5 text-xs no-underline"
          >
            <LogIn className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Sign in</span>
          </Link>
        </div>
      ) : (
        <div className="mt-4 space-y-3">
          {/* Innings / Over selector to view upcoming, locked, or scored picks */}
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-[6.5rem] flex-1">
              <label
                htmlFor="prediction-innings-select"
                className="mb-1 block text-[10px] font-semibold tracking-wide text-ink-subtle uppercase"
              >
                Innings
              </label>
              <select
                id="prediction-innings-select"
                value={viewInnings}
                onChange={handleInningsChange}
                className="kb-input py-1.5 text-xs"
              >
                <option value={1}>Innings 1</option>
                <option value={2}>Innings 2</option>
              </select>
            </div>
            <div className="min-w-[6.5rem] flex-1">
              <label
                htmlFor="prediction-over-select"
                className="mb-1 block text-[10px] font-semibold tracking-wide text-ink-subtle uppercase"
              >
                Over
              </label>
              <select
                id="prediction-over-select"
                value={viewOver}
                onChange={handleOverChange}
                className="kb-input py-1.5 text-xs"
              >
                {Array.from({ length: 20 }, (_, i) => i + 1).map((over) => (
                  <option key={over} value={over}>
                    Over {over}
                  </option>
                ))}
              </select>
            </div>
            {liveTarget.canPredict && manualSelection !== null && !isViewingUpcomingTarget ? (
              <button
                type="button"
                onClick={handleJumpToUpcoming}
                className="kb-btn-secondary shrink-0 px-2.5 py-1.5 text-xs"
              >
                Next (Ov {liveTarget.overNo})
              </button>
            ) : null}
          </div>

          {isLoading ? (
            <div
              role="status"
              aria-live="polite"
              className="flex items-center gap-2 rounded-xl border border-line bg-canvas/50 px-3.5 py-3 text-xs text-ink-muted"
            >
              <Loader2 className="h-3.5 w-3.5 animate-spin text-pitch" aria-hidden="true" />
              <span>Loading prediction…</span>
            </div>
          ) : loadError ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-danger/35 bg-danger-soft px-3 py-2 text-xs text-danger"
            >
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{loadError}</span>
            </div>
          ) : (
            <>
              {persistedPrediction ? (
                <div className="rounded-xl border border-line-strong bg-canvas/60 px-3.5 py-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="text-xs text-ink-muted">
                      Saved pick:{" "}
                      <span className="font-mono font-bold text-ink">
                        {persistedPrediction.bucket}
                      </span>{" "}
                      runs
                    </div>
                    <span
                      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[10px] font-semibold ${badge.className}`}
                    >
                      {persistedPrediction.status === "locked" ? (
                        <Lock className="h-2.5 w-2.5" aria-hidden="true" />
                      ) : null}
                      <span>
                        {persistedPrediction.status === "scored"
                          ? `${persistedPrediction.points} pts`
                          : badge.label}
                      </span>
                    </span>
                  </div>
                  <PredictionTimestamp prediction={persistedPrediction} />
                </div>
              ) : (
                <p className="rounded-xl border border-line bg-canvas/40 px-3.5 py-2.5 text-xs text-ink-muted">
                  No prediction saved for Innings {viewInnings}, Over {viewOver}.
                </p>
              )}

              {submitError ? (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-lg border border-danger/35 bg-danger-soft px-3 py-2 text-xs text-danger"
                >
                  <AlertCircle
                    className="mt-0.5 h-3.5 w-3.5 shrink-0"
                    aria-hidden="true"
                  />
                  <span>{submitError}</span>
                </div>
              ) : null}

              {feedback ? (
                <div
                  role="status"
                  aria-live="polite"
                  className="flex items-start gap-2 rounded-lg border border-pitch/35 bg-pitch-soft px-3 py-2 text-xs text-pitch"
                >
                  <CheckCircle2
                    className="mt-0.5 h-3.5 w-3.5 shrink-0"
                    aria-hidden="true"
                  />
                  <span>{feedback}</span>
                </div>
              ) : null}

              {!isFan ? (
                <p className="rounded-xl border border-line bg-canvas/50 px-3.5 py-2.5 text-xs text-ink-muted">
                  Only fan accounts can submit predictions.
                </p>
              ) : canEdit ? (
                <form onSubmit={handleSubmit} className="space-y-3">
                  <fieldset disabled={isSubmitting}>
                    <legend className="mb-2 text-xs font-medium text-ink-muted">
                      Predict runs in Innings {viewInnings}, Over {viewOver}
                    </legend>
                    <div className="grid grid-cols-3 gap-2">
                      {BUCKETS.map((bucket) => {
                        const active = selectedBucket === bucket.id;
                        return (
                          <button
                            key={bucket.id}
                            type="button"
                            onClick={() => setSelectedBucket(bucket.id)}
                            aria-pressed={active}
                            className={`rounded-xl border px-2 py-2.5 text-center transition-colors ${
                              active
                                ? "border-pitch bg-pitch-soft text-pitch"
                                : "border-line-strong bg-surface-elevated text-ink hover:border-pitch/50"
                            }`}
                          >
                            <span className="block font-mono text-sm font-bold tabular-nums">
                              {bucket.label}
                            </span>
                            <span className="mt-0.5 block text-[10px] opacity-80">
                              {bucket.hint}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </fieldset>

                  <button
                    type="submit"
                    disabled={isSubmitting}
                    className="kb-btn-primary w-full py-2 text-sm"
                  >
                    {isSubmitting ? (
                      <>
                        <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                        <span>Saving prediction…</span>
                      </>
                    ) : persistedPrediction ? (
                      <span>Update prediction</span>
                    ) : (
                      <span>Lock in prediction</span>
                    )}
                  </button>
                </form>
              ) : (
                <div className="flex items-center gap-2 rounded-xl border border-line bg-canvas/50 px-3.5 py-2.5 text-xs text-ink-muted">
                  <Lock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span>
                    {liveTarget.canPredict
                      ? `Only the next unstarted over (Inn ${liveTarget.inningsNo}, Ov ${liveTarget.overNo}) can be predicted or updated.`
                      : liveTarget.reason}
                  </span>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
