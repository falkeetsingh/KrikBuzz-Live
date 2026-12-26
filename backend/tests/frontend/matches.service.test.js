import { afterEach, describe, expect, it, jest } from "@jest/globals";

jest.unstable_mockModule("../../../frontend/src/config/env.js", () => ({
  API_BASE_URL: "http://localhost:5000",
}));

const { fetchMatchBalls } = await import(
  "../../../frontend/src/services/matches.js"
);

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  jest.restoreAllMocks();
});

describe("fetchMatchBalls", () => {
  it("requests demo and UUID balls with query params, token, and AbortSignal", async () => {
    const controller = new AbortController();
    const matchUuid = "11111111-1111-4111-8111-111111111111";
    globalThis.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({ balls: [], hasMore: false, nextSince: 0 }),
    }));

    await fetchMatchBalls({ matchId: "demo" });
    expect(globalThis.fetch.mock.calls[0][0]).toBe(
      "http://localhost:5000/api/matches/demo/balls?since=0&limit=100",
    );
    expect(globalThis.fetch.mock.calls[0][1].headers.Authorization).toBeUndefined();

    await fetchMatchBalls({
      matchId: matchUuid.toUpperCase(),
      since: 25,
      limit: 50,
      token: "my.jwt.token",
      signal: controller.signal,
    });
    const [url, options] = globalThis.fetch.mock.calls[1];
    expect(url).toBe(
      `http://localhost:5000/api/matches/${matchUuid}/balls?since=25&limit=50`,
    );
    expect(options.headers.Authorization).toBe("Bearer my.jwt.token");
    expect(options.signal).toBe(controller.signal);
  });

  it("preserves API error status and message without retrying", async () => {
    globalThis.fetch = jest.fn(async () => ({
      ok: false,
      status: 404,
      text: async () => JSON.stringify({ success: false, message: "Match not found" }),
    }));

    await expect(
      fetchMatchBalls({ matchId: "demo", since: 10 }),
    ).rejects.toMatchObject({
      status: 404,
      message: "Match not found",
    });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it("validates matchId, since, and limit", async () => {
    await expect(fetchMatchBalls({ matchId: "invalid" })).rejects.toThrow(TypeError);
    await expect(fetchMatchBalls({ matchId: "demo", since: -1 })).rejects.toThrow(TypeError);
    await expect(fetchMatchBalls({ matchId: "demo", since: 1.5 })).rejects.toThrow(TypeError);
    await expect(
      fetchMatchBalls({ matchId: "demo", since: "9007199254740992" }),
    ).rejects.toThrow(TypeError);
    await expect(fetchMatchBalls({ matchId: "demo", limit: 0 })).rejects.toThrow(TypeError);
    await expect(fetchMatchBalls({ matchId: "demo", limit: 201 })).rejects.toThrow(TypeError);
  });
});
