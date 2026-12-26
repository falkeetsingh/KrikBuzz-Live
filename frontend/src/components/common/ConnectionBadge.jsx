import { Radio } from "lucide-react";

const STATUS_STYLES = {
  placeholder: {
    label: "Realtime offline",
    dot: "bg-ink-subtle",
    container: "border-line bg-surface-elevated text-ink-muted",
  },
  connecting: {
    label: "Connecting",
    dot: "bg-amber",
    container: "border-amber/30 bg-amber-soft text-amber",
  },
  live: {
    label: "Live",
    dot: "bg-pitch",
    container: "border-pitch/30 bg-pitch-soft text-pitch",
  },
  disconnected: {
    label: "Disconnected",
    dot: "bg-danger",
    container: "border-danger/30 bg-danger-soft text-danger",
  },
};

export function ConnectionBadge({ status = "placeholder", label }) {
  const style = STATUS_STYLES[status] ?? STATUS_STYLES.placeholder;
  const text = label ?? style.label;

  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium whitespace-nowrap ${style.container}`}
      role="status"
      aria-live="polite"
      title="Socket.IO realtime stream will connect in the next phase"
    >
      <span className={`h-1.5 w-1.5 rounded-full ${style.dot}`} aria-hidden="true" />
      <Radio className="h-3 w-3 opacity-80" aria-hidden="true" />
      <span>{text}</span>
    </span>
  );
}
