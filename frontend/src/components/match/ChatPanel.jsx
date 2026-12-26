import {
  AlertCircle,
  Loader2,
  LogIn,
  MessageSquare,
  Send,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { useAuth } from "../../context/auth-context.js";
import { fetchChatMessages, sendChatMessage } from "../../services/chat.js";

const MAX_MESSAGE_LENGTH = 500;

function mergeChatMessage(list, incoming) {
  if (!incoming || typeof incoming.id !== "string") {
    return list;
  }
  if (list.some((item) => item.id === incoming.id)) {
    return list;
  }
  return [...list, incoming].sort((a, b) => {
    const timeDiff =
      new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    if (timeDiff !== 0) {
      return timeDiff;
    }
    return String(a.id).localeCompare(String(b.id));
  });
}

function formatMessageTime(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) {
    return "";
  }
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export function ChatPanel({
  match,
  connectionStatus,
  subscribeToChat,
}) {
  const { user, token, isAuthenticated } = useAuth();
  const location = useLocation();
  const matchId = match?.id ?? null;
  const normalizedMatchId = matchId ? matchId.toLowerCase() : null;
  const canPost =
    isAuthenticated &&
    user?.role === "fan" &&
    match?.status === "live" &&
    Boolean(match?.isCurrentDemoMatch || match?.demoFeedId === null);

  const [messages, setMessages] = useState([]);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState(null);
  const [draft, setDraft] = useState("");
  const [isSending, setIsSending] = useState(false);
  const [sendError, setSendError] = useState(null);

  const activeMatchRef = useRef(normalizedMatchId);
  const fetchAbortRef = useRef(null);
  const fetchVersionRef = useRef(0);
  const sendAbortRef = useRef(null);

  useEffect(() => {
    activeMatchRef.current = normalizedMatchId;

    if (!isAuthenticated || !token || !normalizedMatchId) {
      return undefined;
    }

    const controller = new AbortController();
    fetchAbortRef.current = controller;
    const version = fetchVersionRef.current + 1;
    fetchVersionRef.current = version;

    Promise.resolve().then(() => {
      if (!controller.signal.aborted && version === fetchVersionRef.current) {
        setIsLoading(true);
        setLoadError(null);
      }
    });

    fetchChatMessages({
      matchId: normalizedMatchId,
      token,
      limit: 50,
      signal: controller.signal,
    })
      .then((history) => {
        if (controller.signal.aborted || version !== fetchVersionRef.current) {
          return;
        }
        setMessages((prev) => {
          let next = Array.isArray(history) ? history : [];
          for (const item of prev) {
            next = mergeChatMessage(next, item);
          }
          return next;
        });
      })
      .catch((err) => {
        if (
          controller.signal.aborted ||
          err?.name === "AbortError" ||
          version !== fetchVersionRef.current
        ) {
          return;
        }
        setLoadError(err?.message || "Could not load chat history.");
      })
      .finally(() => {
        if (!controller.signal.aborted && version === fetchVersionRef.current) {
          setIsLoading(false);
        }
      });

    return () => {
      controller.abort();
      sendAbortRef.current?.abort();
    };
  }, [isAuthenticated, token, normalizedMatchId]);

  useEffect(() => {
    if (!isAuthenticated || !normalizedMatchId || typeof subscribeToChat !== "function") {
      return undefined;
    }
    return subscribeToChat((event) => {
      if (
        !event ||
        typeof event.matchId !== "string" ||
        event.matchId.toLowerCase() !== activeMatchRef.current
      ) {
        return;
      }
      setMessages((prev) => mergeChatMessage(prev, event));
    });
  }, [isAuthenticated, normalizedMatchId, subscribeToChat]);

  async function handleSubmit(event) {
    event.preventDefault();
    if (!canPost || !token || !normalizedMatchId || isSending) {
      return;
    }
    const trimmed = draft.trim();
    if (trimmed.length === 0) {
      setSendError("Enter a message before sending.");
      return;
    }
    if (trimmed.length > MAX_MESSAGE_LENGTH) {
      setSendError(`Message must not exceed ${MAX_MESSAGE_LENGTH} characters.`);
      return;
    }

    const submittedMatchId = normalizedMatchId;
    sendAbortRef.current?.abort();
    const controller = new AbortController();
    sendAbortRef.current = controller;

    setIsSending(true);
    setSendError(null);

    try {
      const saved = await sendChatMessage({
        matchId: submittedMatchId,
        token,
        text: trimmed,
        signal: controller.signal,
      });
      if (
        controller.signal.aborted ||
        activeMatchRef.current !== submittedMatchId
      ) {
        return;
      }
      setMessages((prev) => mergeChatMessage(prev, saved));
      setDraft("");
    } catch (err) {
      if (
        controller.signal.aborted ||
        err?.name === "AbortError" ||
        activeMatchRef.current !== submittedMatchId
      ) {
        return;
      }
      if (err?.status === 422) {
        setSendError(
          err.message || "Message rejected by moderation. Please keep chat respectful.",
        );
      } else if (err?.status === 429) {
        setSendError(
          err.message ||
            "You are sending messages too quickly (max 5 messages per 10 seconds).",
        );
      } else if (err?.status === 503) {
        setSendError("Moderation service unavailable. Message was not sent.");
      } else {
        setSendError(err?.message || "Could not send message.");
      }
    } finally {
      if (sendAbortRef.current === controller) {
        sendAbortRef.current = null;
      }
      if (activeMatchRef.current === submittedMatchId) {
        setIsSending(false);
      }
    }
  }

  return (
    <section
      aria-label="Fan chat"
      className="kb-card flex flex-col overflow-hidden"
    >
      <div className="flex items-center justify-between gap-2 border-b border-line bg-canvas/40 px-4 py-3">
        <div className="flex items-center gap-2">
          <MessageSquare className="h-4 w-4 text-pitch" aria-hidden="true" />
          <h2 className="text-sm font-semibold text-ink">Fan Chat</h2>
        </div>
        {isAuthenticated && connectionStatus === "disconnected" ? (
          <span className="rounded-full border border-danger/35 bg-danger-soft px-2 py-0.5 text-[10px] font-semibold text-danger">
            Offline
          </span>
        ) : isAuthenticated && connectionStatus === "connecting" ? (
          <span className="rounded-full border border-amber/35 bg-amber-soft px-2 py-0.5 text-[10px] font-semibold text-amber">
            Reconnecting
          </span>
        ) : null}
      </div>

      {!isAuthenticated ? (
        <div className="flex flex-col items-start gap-3 p-4 text-xs text-ink-muted">
          <p>Sign in to read match chat and join the conversation.</p>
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
        <>
          <div
            className="max-h-72 min-h-[160px] flex-1 space-y-2.5 overflow-y-auto p-4"
            aria-live="polite"
            aria-relevant="additions"
          >
            {isLoading && messages.length === 0 ? (
              <div className="flex items-center justify-center gap-2 py-8 text-xs text-ink-muted" role="status">
                <Loader2 className="h-4 w-4 animate-spin text-pitch" aria-hidden="true" />
                <span>Loading chat history…</span>
              </div>
            ) : loadError && messages.length === 0 ? (
              <div
                role="alert"
                className="flex items-start gap-2 rounded-lg border border-danger/35 bg-danger-soft px-3 py-2 text-xs text-danger"
              >
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>{loadError}</span>
              </div>
            ) : messages.length === 0 ? (
              <p className="py-8 text-center text-xs text-ink-muted">
                No chat messages yet.{canPost ? " Say hello to start the thread." : ""}
              </p>
            ) : (
              messages.map((message) => {
                const isOwn = user?.id === message.userId;
                return (
                  <div
                    key={message.id}
                    className={`rounded-xl border px-3 py-2 text-xs ${
                      isOwn
                        ? "border-pitch/30 bg-pitch-soft/50"
                        : "border-line bg-canvas/50"
                    }`}
                  >
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="truncate font-semibold text-ink">
                        {message.userName}
                      </span>
                      <span className="shrink-0 font-mono text-[10px] text-ink-subtle tabular-nums">
                        {formatMessageTime(message.createdAt)}
                      </span>
                    </div>
                    <p className="mt-1 break-words whitespace-pre-wrap text-ink-muted">
                      {message.text}
                    </p>
                  </div>
                );
              })
            )}
          </div>

          <div className="border-t border-line p-3">
            {canPost ? (
              <form onSubmit={handleSubmit} className="space-y-2">
                {sendError ? (
                  <div
                    role="alert"
                    className="flex items-start gap-2 rounded-lg border border-danger/35 bg-danger-soft px-2.5 py-2 text-xs text-danger"
                  >
                    <AlertCircle
                      className="mt-0.5 h-3.5 w-3.5 shrink-0"
                      aria-hidden="true"
                    />
                    <span>{sendError}</span>
                  </div>
                ) : null}

                <div className="flex items-end gap-2">
                  <div className="min-w-0 flex-1">
                    <label htmlFor="fan-chat-input" className="sr-only">
                      Chat message
                    </label>
                    <input
                      id="fan-chat-input"
                      type="text"
                      value={draft}
                      onChange={(event) => setDraft(event.target.value)}
                      maxLength={MAX_MESSAGE_LENGTH}
                      disabled={isSending}
                      placeholder="Write a message (AI moderated)…"
                      className="kb-input py-2 text-xs"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={isSending || draft.trim().length === 0}
                    className="kb-btn-primary shrink-0 px-3 py-2 text-xs"
                    aria-label="Send message"
                  >
                    {isSending ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <Send className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                  </button>
                </div>
                <p className="flex items-center justify-between text-[10px] text-ink-subtle tabular-nums">
                  <span>Max 5 messages per 10 seconds</span>
                  <span>
                    {draft.length}/{MAX_MESSAGE_LENGTH}
                  </span>
                </p>
              </form>
            ) : (
              <p className="text-center text-xs text-ink-muted">
                {user?.role !== "fan"
                  ? "Only fan accounts can post chat messages."
                  : "Chat is read-only for completed or non-current matches."}
              </p>
            )}
          </div>
        </>
      )}
    </section>
  );
}
