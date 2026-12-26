import { AlertTriangle, Loader2, LogIn, RefreshCw, RotateCcw } from "lucide-react";
import { Link, useLocation } from "react-router-dom";

export function FeedStatusBanner({
  isAuthenticated,
  connectionStatus,
  feedError,
  onRefresh,
  onResetCursor,
}) {
  const location = useLocation();

  if (!isAuthenticated) {
    return (
      <div
        role="status"
        className="flex flex-col gap-3 rounded-xl border border-line-strong bg-surface px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
      >
        <p className="text-sm text-ink-muted">
          Showing public match snapshots and ball history. Sign in to connect to
          the live realtime feed.
        </p>
        <Link
          to="/auth"
          state={{ from: location }}
          className="kb-btn-secondary shrink-0 px-3 py-1.5 text-xs no-underline"
        >
          <LogIn className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Sign in for live updates</span>
        </Link>
      </div>
    );
  }

  if (feedError?.code === "FUTURE_CURSOR") {
    return (
      <div
        role="alert"
        className="flex flex-col gap-3 rounded-xl border border-amber/35 bg-amber-soft px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
      >
        <div className="flex items-start gap-2.5 text-sm text-amber">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>{feedError.message}</span>
        </div>
        <button
          type="button"
          onClick={onResetCursor}
          className="kb-btn-secondary shrink-0 px-3 py-1.5 text-xs"
        >
          <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Reset cursor &amp; reconnect</span>
        </button>
      </div>
    );
  }

  if (connectionStatus === "connecting") {
    return (
      <div
        role="status"
        aria-live="polite"
        className="flex items-center gap-2.5 rounded-xl border border-amber/30 bg-amber-soft px-4 py-2.5 text-sm text-amber"
      >
        <Loader2 className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />
        <span>Connecting to the live demo feed…</span>
      </div>
    );
  }

  if (connectionStatus === "disconnected") {
    return (
      <div
        role="alert"
        className="flex flex-col gap-3 rounded-xl border border-danger/35 bg-danger-soft px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
      >
        <div className="flex items-start gap-2.5 text-sm text-danger">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          <span>
            {feedError?.message ||
              "Live feed disconnected. Showing the latest loaded deliveries."}
          </span>
        </div>
        {typeof onRefresh === "function" ? (
          <button
            type="button"
            onClick={onRefresh}
            className="kb-btn-secondary shrink-0 px-3 py-1.5 text-xs"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Refresh</span>
          </button>
        ) : null}
      </div>
    );
  }

  return null;
}
