import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";

jest.unstable_mockModule("../../../frontend/src/config/env.js", () => ({
  API_BASE_URL: "http://localhost:5000",
}));

const { apiRequest, setUnauthorizedHandler } = await import(
  "../../../frontend/src/services/api.js"
);

const originalFetch = globalThis.fetch;
let cleanupHandler = null;

function jsonResponse(body, { ok, status }) {
  return {
    ok,
    status,
    text: async () => JSON.stringify(body),
  };
}

beforeEach(() => {
  cleanupHandler = null;
});

afterEach(() => {
  cleanupHandler?.();
  globalThis.fetch = originalFetch;
  jest.restoreAllMocks();
});

describe("frontend apiRequest auth and header handling", () => {
  it("invokes unauthorized handler with status and exact normalized token on authenticated 401", async () => {
    const onUnauthorized = jest.fn();
    cleanupHandler = setUnauthorizedHandler(onUnauthorized);
    globalThis.fetch = jest.fn(async () =>
      jsonResponse({ success: false, message: "Authentication required" }, { ok: false, status: 401 }),
    );

    await expect(
      apiRequest("/api/matches/demo/commentary", { token: "  valid.looking.jwt  " }),
    ).rejects.toMatchObject({
      status: 401,
      message: "Authentication required",
    });

    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(onUnauthorized).toHaveBeenCalledWith(401, "valid.looking.jwt");
    expect(globalThis.fetch.mock.calls[0][1].headers.Authorization).toBe(
      "Bearer valid.looking.jwt",
    );
  });

  it("does not invoke unauthorized handler on authenticated 403", async () => {
    const onUnauthorized = jest.fn();
    cleanupHandler = setUnauthorizedHandler(onUnauthorized);
    globalThis.fetch = jest.fn(async () =>
      jsonResponse({ success: false, message: "Forbidden" }, { ok: false, status: 403 }),
    );

    await expect(
      apiRequest("/api/matches/id/predictions", {
        method: "POST",
        token: "admin.jwt.token",
        body: { innings: 1, over: 1, bucket: "0-5" },
      }),
    ).rejects.toMatchObject({ status: 403, message: "Forbidden" });

    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it("does not invoke unauthorized handler on unauthenticated login/signup 401", async () => {
    const onUnauthorized = jest.fn();
    cleanupHandler = setUnauthorizedHandler(onUnauthorized);
    globalThis.fetch = jest.fn(async () =>
      jsonResponse({ success: false, message: "Invalid email or password" }, { ok: false, status: 401 }),
    );

    await expect(
      apiRequest("/api/auth/login", {
        method: "POST",
        body: { email: "fan@example.test", password: "wrong" },
      }),
    ).rejects.toMatchObject({ status: 401, message: "Invalid email or password" });

    expect(onUnauthorized).not.toHaveBeenCalled();
    expect(globalThis.fetch.mock.calls[0][1].headers.Authorization).toBeUndefined();
  });

  it("prevents stale StrictMode cleanup from clearing a newer handler", async () => {
    const oldHandler = jest.fn();
    const newHandler = jest.fn();

    const cleanupOld = setUnauthorizedHandler(oldHandler);
    const cleanupNew = setUnauthorizedHandler(newHandler);
    cleanupHandler = cleanupNew;

    // Simulates an old provider unmount cleanup running after a newer registration.
    cleanupOld();

    globalThis.fetch = jest.fn(async () =>
      jsonResponse({ message: "Expired" }, { ok: false, status: 401 }),
    );
    await expect(
      apiRequest("/api/matches/id/leaderboard", { token: "jwt.token.value" }),
    ).rejects.toMatchObject({ status: 401 });

    expect(oldHandler).not.toHaveBeenCalled();
    expect(newHandler).toHaveBeenCalledTimes(1);
    expect(newHandler).toHaveBeenCalledWith(401, "jwt.token.value");

    cleanupNew();
    await expect(
      apiRequest("/api/matches/id/leaderboard", { token: "jwt.token.value" }),
    ).rejects.toMatchObject({ status: 401 });
    expect(newHandler).toHaveBeenCalledTimes(1);
  });

  it("omits Authorization header and skips unauthorized handler for whitespace-only tokens", async () => {
    const onUnauthorized = jest.fn();
    cleanupHandler = setUnauthorizedHandler(onUnauthorized);
    globalThis.fetch = jest.fn(async () =>
      jsonResponse({ message: "Authentication required" }, { ok: false, status: 401 }),
    );

    for (const token of ["", "   ", "\t\n"]) {
      await expect(
        apiRequest("/api/matches/id/leaderboard", { token }),
      ).rejects.toMatchObject({ status: 401 });
      const lastHeaders =
        globalThis.fetch.mock.calls[globalThis.fetch.mock.calls.length - 1][1]
          .headers;
      expect(lastHeaders.Authorization).toBeUndefined();
    }

    expect(onUnauthorized).not.toHaveBeenCalled();
  });
});
