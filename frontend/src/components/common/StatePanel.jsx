import { AlertCircle, Inbox, Loader2 } from "lucide-react";

export function StatePanel({
  variant = "empty",
  title,
  description,
  actionLabel,
  onAction,
}) {
  if (variant === "loading") {
    return (
      <div
        className="kb-card flex flex-col items-center justify-center px-6 py-12 text-center"
        role="status"
        aria-live="polite"
      >
        <Loader2
          className="mb-3 h-6 w-6 animate-spin text-pitch"
          aria-hidden="true"
        />
        <p className="text-sm font-medium text-ink">{title ?? "Loading..."}</p>
        {description ? (
          <p className="mt-1 max-w-md text-xs text-ink-muted">{description}</p>
        ) : null}
      </div>
    );
  }

  const isError = variant === "error";
  const Icon = isError ? AlertCircle : Inbox;

  return (
    <div
      className={`kb-card flex flex-col items-center justify-center px-6 py-12 text-center ${
        isError ? "border-danger/35" : ""
      }`}
      role={isError ? "alert" : "status"}
    >
      <div
        className={`mb-3 flex h-10 w-10 items-center justify-center rounded-full border ${
          isError
            ? "border-danger/30 bg-danger-soft text-danger"
            : "border-line-strong bg-surface-elevated text-ink-muted"
        }`}
      >
        <Icon className="h-5 w-5" aria-hidden="true" />
      </div>
      <p className="text-base font-semibold text-ink">{title}</p>
      {description ? (
        <p className="mt-1.5 max-w-md text-sm text-ink-muted">{description}</p>
      ) : null}
      {actionLabel && typeof onAction === "function" ? (
        <button
          type="button"
          onClick={onAction}
          className="kb-btn-secondary mt-5 text-sm"
        >
          {actionLabel}
        </button>
      ) : null}
    </div>
  );
}
