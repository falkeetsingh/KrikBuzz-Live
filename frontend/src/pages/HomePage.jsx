import { RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ConnectionBadge } from "../components/common/ConnectionBadge.jsx";
import { StatePanel } from "../components/common/StatePanel.jsx";
import { AskMatchPanel } from "../components/match/AskMatchPanel.jsx";
import { BallFeed } from "../components/match/BallFeed.jsx";
import { ChatPanel } from "../components/match/ChatPanel.jsx";
import { FeedStatusBanner } from "../components/match/FeedStatusBanner.jsx";
import { LeaderboardPanel } from "../components/match/LeaderboardPanel.jsx";
import { MatchSelector } from "../components/match/MatchSelector.jsx";
import { PredictionPanel } from "../components/match/PredictionPanel.jsx";
import { Scoreboard } from "../components/match/Scoreboard.jsx";
import { useAuth } from "../context/auth-context.js";
import { useMatchCentre } from "../hooks/useMatchCentre.js";

const TABS = [
  { id: "feed", label: "Feed", desktopHidden: true },
  { id: "predict", label: "Predict", desktopHidden: false },
  { id: "chat", label: "Chat", desktopHidden: false },
  { id: "ask", label: "Ask", desktopHidden: false },
];

function useIsDesktop() {
  const [isDesktop, setIsDesktop] = useState(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return false;
    }
    return window.matchMedia("(min-width: 1024px)").matches;
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return undefined;
    }
    const mq = window.matchMedia("(min-width: 1024px)");
    const handleChange = (event) => setIsDesktop(event.matches);
    mq.addEventListener("change", handleChange);
    return () => mq.removeEventListener("change", handleChange);
  }, []);

  return isDesktop;
}

export function HomePage() {
  const { user, isAuthenticated } = useAuth();
  const isDesktop = useIsDesktop();
  const {
    matches,
    playersById,
    currentDemoMatchId,
    selectedMatchId,
    isFollowingLive,
    selectedMatch,
    balls,
    isLoadingMatches,
    isLoadingBalls,
    matchesError,
    ballsError,
    connectionStatus,
    feedError,
    selectMatch,
    followLiveMatch,
    refresh,
    retryBalls,
    resetFeedCursor,
    subscribeToChat,
  } = useMatchCentre();

  const [selectedTab, setSelectedTab] = useState("feed");
  const [predictionRefreshTick, setPredictionRefreshTick] = useState(0);
  const mobileTabRefs = useRef({});
  const desktopTabRefs = useRef({});

  const visibleTabs = isDesktop
    ? TABS.filter((tab) => !tab.desktopHidden)
    : TABS;
  const activeEngagementTab =
    isDesktop && selectedTab === "feed" ? "predict" : selectedTab;

  const badgeLabel = !isAuthenticated
    ? "Sign in for live"
    : !isFollowingLive && connectionStatus === "live"
      ? "Live demo active"
      : undefined;

  const leaderboardRefreshKey = useMemo(() => {
    const inningsState = (selectedMatch?.innings ?? [])
      .map(
        (inning) =>
          `${inning.inningsNo}:${Math.floor(inning.legalBalls / 6)}:${inning.status}`,
      )
      .join("|");
    return `${selectedMatchId ?? ""}:${inningsState}:${predictionRefreshTick}`;
  }, [selectedMatch, selectedMatchId, predictionRefreshTick]);

  const handlePredictionSaved = useCallback(() => {
    setPredictionRefreshTick((count) => count + 1);
  }, []);

  function handleTabKeyDown(event) {
    const currentIndex = visibleTabs.findIndex(
      (tab) => tab.id === activeEngagementTab,
    );
    let next = null;
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      event.preventDefault();
      const offset = event.key === "ArrowRight" ? 1 : -1;
      next =
        visibleTabs[(currentIndex + offset + visibleTabs.length) % visibleTabs.length];
    } else if (event.key === "Home") {
      event.preventDefault();
      next = visibleTabs[0];
    } else if (event.key === "End") {
      event.preventDefault();
      next = visibleTabs[visibleTabs.length - 1];
    }
    if (next) {
      setSelectedTab(next.id);
      const targetRefs = isDesktop ? desktopTabRefs.current : mobileTabRefs.current;
      targetRefs[next.id]?.focus();
    }
  }

  return (
    <div className="space-y-4 sm:space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold tracking-tight text-ink sm:text-2xl">
            Match Centre
          </h1>
          <p className="mt-0.5 text-xs text-ink-muted sm:text-sm">
            Live scoreboard, commentary, predictions, fan chat, and AI insights
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <ConnectionBadge status={connectionStatus} label={badgeLabel} />
          <button
            type="button"
            onClick={() => void refresh()}
            disabled={isLoadingMatches}
            className="kb-btn-secondary px-3 py-1.5 text-xs"
          >
            <RefreshCw
              className={`h-3.5 w-3.5 ${isLoadingMatches ? "animate-spin" : ""}`}
              aria-hidden="true"
            />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {isLoadingMatches && matches.length === 0 ? (
        <StatePanel
          variant="loading"
          title="Loading matches"
          description="Fetching the live demo feed and persisted match directory."
        />
      ) : null}

      {!isLoadingMatches && matchesError && matches.length === 0 ? (
        <StatePanel
          variant="error"
          title="Unable to load matches"
          description={matchesError}
          actionLabel="Try again"
          onAction={() => void refresh()}
        />
      ) : null}

      {!isLoadingMatches && !matchesError && matches.length === 0 ? (
        <StatePanel
          variant="empty"
          title="No matches recorded yet"
          description="The backend responded cleanly, but no cricket matches have been created yet."
          actionLabel="Refresh"
          onAction={() => void refresh()}
        />
      ) : null}

      {matches.length > 0 ? (
        <>
          {matchesError ? (
            <div
              role="alert"
              className="rounded-xl border border-danger/35 bg-danger-soft px-4 py-2.5 text-sm text-danger"
            >
              Could not refresh matches: {matchesError}
            </div>
          ) : null}

          <FeedStatusBanner
            isAuthenticated={isAuthenticated}
            connectionStatus={connectionStatus}
            feedError={feedError}
            onRefresh={() => void refresh()}
            onResetCursor={resetFeedCursor}
          />

          <MatchSelector
            matches={matches}
            currentDemoMatchId={currentDemoMatchId}
            selectedMatchId={selectedMatchId}
            isFollowingLive={isFollowingLive}
            onSelectMatch={selectMatch}
            onFollowLive={followLiveMatch}
          />

          <Scoreboard match={selectedMatch} />

          {/* Single-instance responsive layout: no duplicate panel mounts or duplicate fetches. */}
          <div className="space-y-4 lg:grid lg:grid-cols-12 lg:items-start lg:gap-5 lg:space-y-0">
            <div
              role="tablist"
              aria-label="Match centre sections"
              onKeyDown={handleTabKeyDown}
              className="grid grid-cols-4 gap-1 rounded-xl border border-line bg-surface p-1 lg:hidden"
            >
              {TABS.map((tab) => {
                const selected = activeEngagementTab === tab.id;
                return (
                  <button
                    key={tab.id}
                    ref={(el) => {
                      mobileTabRefs.current[tab.id] = el;
                    }}
                    id={`mc-mobile-tab-${tab.id}`}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    aria-controls={`mc-panel-${tab.id}`}
                    tabIndex={selected ? 0 : -1}
                    onClick={() => setSelectedTab(tab.id)}
                    className={`rounded-lg py-2 text-xs font-semibold transition-colors ${
                      selected
                        ? "bg-surface-elevated text-ink ring-1 ring-line-strong"
                        : "text-ink-muted hover:text-ink"
                    }`}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>

            {isDesktop || activeEngagementTab === "feed" ? (
              <div
                id="mc-panel-feed"
                role={isDesktop ? undefined : "tabpanel"}
                aria-labelledby={isDesktop ? undefined : "mc-mobile-tab-feed"}
                className="space-y-3 lg:col-span-7"
              >
                {ballsError && balls.length > 0 ? (
                  <div
                    role="alert"
                    className="flex flex-col gap-3 rounded-xl border border-danger/35 bg-danger-soft px-4 py-2.5 text-sm text-danger sm:flex-row sm:items-center sm:justify-between"
                  >
                    <span>
                      Could not load full delivery history: {ballsError}
                    </span>
                    <button
                      type="button"
                      onClick={retryBalls}
                      disabled={isLoadingBalls}
                      className="kb-btn-secondary shrink-0 px-3 py-1.5 text-xs"
                    >
                      <RefreshCw
                        className={`h-3.5 w-3.5 ${isLoadingBalls ? "animate-spin" : ""}`}
                        aria-hidden="true"
                      />
                      <span>Retry history</span>
                    </button>
                  </div>
                ) : null}

                <BallFeed
                  balls={balls}
                  playersById={playersById}
                  isLoading={isLoadingBalls && balls.length === 0}
                  error={balls.length === 0 ? ballsError : null}
                  onRefresh={retryBalls}
                />
              </div>
            ) : null}

            {isDesktop || activeEngagementTab !== "feed" ? (
              <div className="space-y-4 lg:col-span-5">
                <div
                  role="tablist"
                  aria-label="Match engagement panels"
                  onKeyDown={handleTabKeyDown}
                  className="hidden grid-cols-3 gap-1 rounded-xl border border-line bg-surface p-1 lg:grid"
                >
                  {TABS.filter((tab) => !tab.desktopHidden).map((tab) => {
                    const selected = activeEngagementTab === tab.id;
                    return (
                      <button
                        key={tab.id}
                        ref={(el) => {
                          desktopTabRefs.current[tab.id] = el;
                        }}
                        id={`mc-desktop-tab-${tab.id}`}
                        type="button"
                        role="tab"
                        aria-selected={selected}
                        aria-controls={`mc-panel-${tab.id}`}
                        tabIndex={selected ? 0 : -1}
                        onClick={() => setSelectedTab(tab.id)}
                        className={`rounded-lg py-2 text-xs font-semibold transition-colors ${
                          selected
                            ? "bg-surface-elevated text-ink ring-1 ring-line-strong"
                            : "text-ink-muted hover:text-ink"
                        }`}
                      >
                        {tab.label}
                      </button>
                    );
                  })}
                </div>

                <div
                  id={`mc-panel-${activeEngagementTab}`}
                  role="tabpanel"
                  aria-labelledby={
                    isDesktop
                      ? `mc-desktop-tab-${activeEngagementTab}`
                      : `mc-mobile-tab-${activeEngagementTab}`
                  }
                >
                  {activeEngagementTab === "predict" ? (
                    <div className="space-y-4">
                      <PredictionPanel
                        key={`${selectedMatchId ?? ""}:${user?.id ?? ""}`}
                        match={selectedMatch}
                        balls={balls}
                        onPredictionSaved={handlePredictionSaved}
                      />
                      <LeaderboardPanel
                        key={selectedMatchId ?? "none"}
                        matchId={selectedMatchId}
                        refreshKey={leaderboardRefreshKey}
                      />
                    </div>
                  ) : activeEngagementTab === "chat" ? (
                    <ChatPanel
                      key={`${selectedMatchId ?? ""}:${user?.id ?? ""}`}
                      match={selectedMatch}
                      connectionStatus={connectionStatus}
                      subscribeToChat={subscribeToChat}
                    />
                  ) : (
                    <AskMatchPanel
                      key={`${selectedMatchId ?? ""}:${user?.id ?? ""}`}
                      matchId={selectedMatchId}
                    />
                  )}
                </div>
              </div>
            ) : null}
          </div>
        </>
      ) : null}
    </div>
  );
}
