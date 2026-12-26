import { AlertCircle, Loader2, LogIn, Sparkles } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { useAuth } from "../../context/auth-context.js";
import { askMatch } from "../../services/ai.js";

const MAX_QUESTION_LENGTH = 500;
const SUGGESTED_QUESTIONS = [
  "Who is the top run-scorer so far?",
  "What happened in the latest over?",
  "How many boundaries have been hit?",
];

export function AskMatchPanel({ matchId }) {
  const { token, isAuthenticated } = useAuth();
  const location = useLocation();

  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState(null);
  const [askedQuestion, setAskedQuestion] = useState(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState(null);

  const activeMatchRef = useRef(matchId);
  const abortRef = useRef(null);

  useEffect(() => {
    activeMatchRef.current = matchId;
    return () => {
      abortRef.current?.abort();
    };
  }, [matchId]);

  async function submitQuestion(text) {
    if (!isAuthenticated || !token || !matchId || isLoading) {
      return;
    }
    const trimmed = text.trim();
    if (trimmed.length === 0) {
      setError("Enter a question about this match.");
      return;
    }
    if (trimmed.length > MAX_QUESTION_LENGTH) {
      setError(`Question must not exceed ${MAX_QUESTION_LENGTH} characters.`);
      return;
    }

    const requestMatchId = matchId;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    setIsLoading(true);
    setError(null);
    setAnswer(null);
    setAskedQuestion(trimmed);

    try {
      const responseText = await askMatch({
        matchId: requestMatchId,
        token,
        question: trimmed,
        signal: controller.signal,
      });
      if (
        controller.signal.aborted ||
        activeMatchRef.current !== requestMatchId
      ) {
        return;
      }
      if (typeof responseText !== "string" || responseText.trim().length === 0) {
        setError("The match assistant did not return an answer.");
        return;
      }
      setAnswer(responseText.trim());
    } catch (err) {
      if (
        controller.signal.aborted ||
        err?.name === "AbortError" ||
        activeMatchRef.current !== requestMatchId
      ) {
        return;
      }
      if (err?.status === 503) {
        setError(
          "AI assistant is currently unavailable. Please try again shortly.",
        );
      } else {
        setError(err?.message || "Could not answer your question right now.");
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      if (activeMatchRef.current === requestMatchId) {
        setIsLoading(false);
      }
    }
  }

  function handleSubmit(event) {
    event.preventDefault();
    void submitQuestion(question);
  }

  return (
    <section aria-label="Ask the Match" className="kb-card p-4 sm:p-5">
      <div className="flex items-center gap-2">
        <Sparkles className="h-4 w-4 text-pitch" aria-hidden="true" />
        <h2 className="text-sm font-semibold text-ink">Ask the Match</h2>
      </div>
      <p className="mt-1 text-xs text-ink-muted">
        Answers come strictly from stored match data. Unavailable facts (like
        toss, venue, or dismissal type) are disclosed rather than guessed.
      </p>

      {!isAuthenticated ? (
        <div className="mt-4 flex flex-col items-start gap-3 rounded-xl border border-line bg-canvas/50 p-3.5 text-xs text-ink-muted">
          <span>Sign in to ask questions about this match.</span>
          <Link
            to="/auth"
            state={{ from: location }}
            className="kb-btn-secondary px-3 py-1.5 text-xs no-underline"
          >
            <LogIn className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Sign in</span>
          </Link>
        </div>
      ) : (
        <div className="mt-4 space-y-3">
          <div className="flex flex-wrap gap-1.5">
            {SUGGESTED_QUESTIONS.map((suggestion) => (
              <button
                key={suggestion}
                type="button"
                disabled={isLoading}
                onClick={() => {
                  setQuestion(suggestion);
                  void submitQuestion(suggestion);
                }}
                className="rounded-full border border-line-strong bg-surface-elevated px-2.5 py-1 text-[11px] text-ink-muted transition-colors hover:border-pitch/50 hover:text-ink disabled:opacity-60"
              >
                {suggestion}
              </button>
            ))}
          </div>

          <form onSubmit={handleSubmit} className="space-y-2.5">
            <div>
              <label htmlFor="ask-match-input" className="sr-only">
                Ask a question about this match
              </label>
              <textarea
                id="ask-match-input"
                rows={2}
                value={question}
                maxLength={MAX_QUESTION_LENGTH}
                disabled={isLoading}
                onChange={(event) => setQuestion(event.target.value)}
                placeholder="Ask about score, overs, batters, or specific deliveries…"
                className="kb-input resize-none text-xs"
              />
            </div>

            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] text-ink-subtle tabular-nums">
                {question.length}/{MAX_QUESTION_LENGTH}
              </span>
              <button
                type="submit"
                disabled={isLoading || question.trim().length === 0}
                className="kb-btn-primary px-3.5 py-1.5 text-xs"
              >
                {isLoading ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    <span>Thinking…</span>
                  </>
                ) : (
                  <>
                    <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Ask</span>
                  </>
                )}
              </button>
            </div>
          </form>

          {error ? (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-danger/35 bg-danger-soft px-3 py-2 text-xs text-danger"
            >
              <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{error}</span>
            </div>
          ) : null}

          {answer ? (
            <div
              role="status"
              aria-live="polite"
              className="rounded-xl border border-line-strong bg-canvas/60 p-3.5"
            >
              {askedQuestion ? (
                <p className="text-[11px] font-medium text-ink-subtle">
                  Q: {askedQuestion}
                </p>
              ) : null}
              <p className="mt-1.5 text-xs leading-relaxed whitespace-pre-wrap text-ink">
                {answer}
              </p>
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}
