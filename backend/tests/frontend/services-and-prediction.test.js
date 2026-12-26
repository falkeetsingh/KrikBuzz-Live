import { afterEach, describe, expect, it, jest } from "@jest/globals";

jest.unstable_mockModule("../../../frontend/src/config/env.js", () => ({
  API_BASE_URL: "http://localhost:5000",
}));

const { setUnauthorizedHandler } = await import(
  "../../../frontend/src/services/api.js"
);
const { askMatch, fetchMatchCommentary } = await import(
  "../../../frontend/src/services/ai.js"
);
const { fetchChatMessages, sendChatMessage } = await import(
  "../../../frontend/src/services/chat.js"
);
const { fetchLeaderboard, fetchMyPrediction, submitPrediction } =
  await import("../../../frontend/src/services/predictions.js");
const { applySnapshotScoreboard, deriveNextPredictionTarget } = await import(
  "../../../frontend/src/utils/match-centre.js"
);

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function mockResponse({ ok = true, status = 200, text = "{}" }) {
  globalThis.fetch = jest.fn(async () => ({
    ok,
    status,
    text: async () => text,
  }));
}

describe("frontend shared API client adoption (F6)", () => {
  it("routes predictions, chat, and AI services through apiRequest and triggers 401 handler", async () => {
    const onUnauthorized = jest.fn();
    const cleanup = setUnauthorizedHandler(onUnauthorized);

    try {
      mockResponse({ ok: false, status: 401, text: JSON.stringify({ message: "Expired" }) });
      await expect(
        submitPrediction({
          apiBaseUrl: "http://example.test",
          matchId: "m1",
          token: "tok-1",
          innings: 1,
          over: 2,
          bucket: "6-10",
        }),
      ).rejects.toMatchObject({ status: 401, message: "Expired" });
      expect(onUnauthorized).toHaveBeenCalledWith(401, "tok-1");

      onUnauthorized.mockClear();
      mockResponse({ ok: false, status: 403, text: JSON.stringify({ message: "Forbidden" }) });
      await expect(
        sendChatMessage({
          apiBaseUrl: "http://example.test",
          matchId: "m1",
          token: "tok-1",
          text: "hello",
        }),
      ).rejects.toMatchObject({ status: 403, message: "Forbidden" });
      expect(onUnauthorized).not.toHaveBeenCalled();

      mockResponse({ ok: false, status: 502, text: "<html>bad gateway</html>" });
      await expect(
        fetchLeaderboard({
          apiBaseUrl: "http://example.test",
          matchId: "m1",
          token: "tok-1",
        }),
      ).rejects.toMatchObject({ status: 502, message: "Request failed (502)" });

      mockResponse({ ok: true, status: 200, text: JSON.stringify({ answer: "42 runs" }) });
      const answer = await askMatch({
        apiBaseUrl: "http://example.test",
        matchId: "m1",
        token: "tok-1",
        question: "Score?",
      });
      expect(answer).toBe("42 runs");

      mockResponse({ ok: true, status: 200, text: JSON.stringify({ messages: [{ id: "c1" }] }) });
      const msgs = await fetchChatMessages({
        apiBaseUrl: "http://example.test",
        matchId: "m1",
        token: "tok-1",
        limit: 20,
      });
      expect(msgs).toEqual([{ id: "c1" }]);

      mockResponse({ ok: true, status: 200, text: JSON.stringify({ commentary: [{ ballId: "b1" }] }) });
      const commentary = await fetchMatchCommentary({
        apiBaseUrl: "http://example.test",
        matchId: "demo",
        token: "tok-1",
        since: 0,
        limit: 10,
      });
      expect(commentary).toEqual([{ ballId: "b1" }]);
    } finally {
      cleanup();
    }
  });
});

describe("scoreboard runRate type consistency (F11)", () => {
  it("keeps runRate numeric (or null for 0 legal balls) after live delta application", () => {
    const snapshot = {
      id: "m1",
      status: "live",
      lastBallSeq: 0,
      innings: [
        {
          id: "inn-1",
          inningsNo: 1,
          status: "in_progress",
          runs: 0,
          wickets: 0,
          legalBalls: 0,
          overs: "0.0",
          runRate: null,
        },
      ],
    };

    const afterWide = applySnapshotScoreboard(snapshot, [
      { id: "b1", matchId: "m1", inningsId: "inn-1", matchSeq: 1, deliveryKind: "wide", batterRuns: 0, extraRuns: 1, wickets: 0 },
    ]);
    expect(afterWide.currentInnings.runRate).toBeNull();

    const afterLegal = applySnapshotScoreboard(snapshot, [
      { id: "b1", matchId: "m1", inningsId: "inn-1", matchSeq: 1, deliveryKind: "wide", batterRuns: 0, extraRuns: 1, wickets: 0 },
      { id: "b2", matchId: "m1", inningsId: "inn-1", matchSeq: 2, deliveryKind: "legal", batterRuns: 4, extraRuns: 0, wickets: 0 },
    ]);
    expect(typeof afterLegal.currentInnings.runRate).toBe("number");
    expect(afterLegal.currentInnings.runRate).toBe(30);
  });
});

describe("deriveNextPredictionTarget", () => {
  const liveMatch = {
    id: "m1",
    status: "live",
    isCurrentDemoMatch: true,
    innings: [
      { id: "inn-1", inningsNo: 1, status: "in_progress" },
      { id: "inn-2", inningsNo: 2, status: "in_progress" },
    ],
  };

  it("targets over 1 before any ball, locks over 1 on a wide, and targets over 2", () => {
    expect(deriveNextPredictionTarget(liveMatch, [])).toMatchObject({
      canPredict: true,
      inningsNo: 1,
      overNo: 1,
    });

    const afterWide = deriveNextPredictionTarget(liveMatch, [
      { inningsId: "inn-1", deliveryKind: "wide" },
    ]);
    expect(afterWide).toMatchObject({
      canPredict: true,
      inningsNo: 1,
      overNo: 2,
      lastStartedOver: 1,
    });
  });

  it("advances target over only after 6 legal balls complete over 1 and over 2 starts", () => {
    const sixLegal = Array.from({ length: 6 }, () => ({
      inningsId: "inn-1",
      deliveryKind: "legal",
    }));
    expect(deriveNextPredictionTarget(liveMatch, sixLegal)).toMatchObject({
      canPredict: true,
      overNo: 2,
      lastStartedOver: 1,
    });

    const overTwoStarted = [
      ...sixLegal,
      { inningsId: "inn-1", deliveryKind: "no_ball" },
    ];
    expect(deriveNextPredictionTarget(liveMatch, overTwoStarted)).toMatchObject({
      canPredict: true,
      overNo: 3,
      lastStartedOver: 2,
    });
  });

  it("blocks predictions for completed or non-current demo matches", () => {
    expect(
      deriveNextPredictionTarget({ ...liveMatch, status: "completed" }, []).canPredict,
    ).toBe(false);
    expect(
      deriveNextPredictionTarget({ ...liveMatch, isCurrentDemoMatch: false }, []).canPredict,
    ).toBe(false);
  });
});

describe("fetchMyPrediction", () => {
  it("requests the authenticated user's prediction with validated query params and supports demo sentinel", async () => {
    const controller = new AbortController();
    mockResponse({
      ok: true,
      status: 200,
      text: JSON.stringify({
        prediction: {
          id: "p1",
          innings: 1,
          over: 5,
          bucket: "11+",
          points: null,
          status: "pending",
          locked: false,
          canUpdate: true,
        },
      }),
    });

    const prediction = await fetchMyPrediction({
      apiBaseUrl: "http://example.test",
      matchId: "demo",
      innings: 1,
      overNo: 5,
      token: "tok-me",
      signal: controller.signal,
    });

    expect(prediction).toMatchObject({ id: "p1", bucket: "11+", canUpdate: true });
    expect(globalThis.fetch).toHaveBeenCalledWith(
      "http://example.test/api/matches/demo/predictions/me?innings=1&overNo=5",
      expect.objectContaining({
        method: "GET",
        signal: controller.signal,
        headers: expect.objectContaining({ Authorization: "Bearer tok-me" }),
      }),
    );

    mockResponse({ ok: true, status: 200, text: JSON.stringify({ prediction: null }) });
    const missing = await fetchMyPrediction({
      apiBaseUrl: "http://example.test",
      matchId: "11111111-1111-4111-8111-111111111111",
      innings: 2,
      overNo: 3,
      token: "tok-me",
    });
    expect(missing).toBeNull();
  });

  it("validates arguments and handles 401, 403, network failure, and non-JSON 500", async () => {
    await expect(
      fetchMyPrediction({ matchId: "", innings: 1, overNo: 1, token: "t" }),
    ).rejects.toThrow(TypeError);
    await expect(
      fetchMyPrediction({ matchId: "m1", innings: 3, overNo: 1, token: "t" }),
    ).rejects.toThrow(TypeError);
    await expect(
      fetchMyPrediction({ matchId: "m1", innings: 1, overNo: 21, token: "t" }),
    ).rejects.toThrow(TypeError);
    await expect(
      fetchMyPrediction({ matchId: "m1", innings: 1, overNo: 1, token: " " }),
    ).rejects.toThrow(TypeError);

    const onUnauthorized = jest.fn();
    const cleanup = setUnauthorizedHandler(onUnauthorized);
    try {
      mockResponse({ ok: false, status: 401, text: JSON.stringify({ message: "Unauthorized" }) });
      await expect(
        fetchMyPrediction({ matchId: "m1", innings: 1, overNo: 1, token: "tok-401" }),
      ).rejects.toMatchObject({ status: 401 });
      expect(onUnauthorized).toHaveBeenCalledWith(401, "tok-401");

      onUnauthorized.mockClear();
      mockResponse({ ok: false, status: 403, text: JSON.stringify({ message: "Forbidden" }) });
      await expect(
        fetchMyPrediction({ matchId: "m1", innings: 1, overNo: 1, token: "tok-403" }),
      ).rejects.toMatchObject({ status: 403 });
      expect(onUnauthorized).not.toHaveBeenCalled();

      mockResponse({ ok: false, status: 500, text: "plain error" });
      await expect(
        fetchMyPrediction({ matchId: "m1", innings: 1, overNo: 1, token: "tok-500" }),
      ).rejects.toMatchObject({ status: 500, message: "Request failed (500)" });

      globalThis.fetch = jest.fn(async () => {
        throw new Error("Network down");
      });
      await expect(
        fetchMyPrediction({ matchId: "m1", innings: 1, overNo: 1, token: "tok-net" }),
      ).rejects.toThrow("Network down");
    } finally {
      cleanup();
    }
  });
});
