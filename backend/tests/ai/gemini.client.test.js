import { afterEach, describe, expect, it, jest } from "@jest/globals";
import {
  DEFAULT_GEMINI_MODEL,
  extractCandidateJson,
  hasGeminiApiKey,
  requestGeminiJson,
} from "../../src/shared/gemini.client.js";
import {
  buildBallCommentaryFacts,
  generateBallCommentary,
} from "../../src/modules/ai-commentary/commentary.service.js";
import { restoreEnvironmentVariable } from "../auth/test-support.js";

const originalApiKey = process.env.GEMINI_API_KEY;
const originalModel = process.env.GEMINI_MODEL;
const originalCommentaryTimeout = process.env.GEMINI_COMMENTARY_TIMEOUT_MS;

function candidateResponse(parts, finishReason = "STOP", extra = {}) {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      ...extra,
      candidates: [{ finishReason, content: { parts } }],
    }),
  };
}

afterEach(() => {
  restoreEnvironmentVariable("GEMINI_API_KEY", originalApiKey);
  restoreEnvironmentVariable("GEMINI_MODEL", originalModel);
  restoreEnvironmentVariable("GEMINI_COMMENTARY_TIMEOUT_MS", originalCommentaryTimeout);
  jest.restoreAllMocks();
});

describe("shared gemini.client", () => {
  it("reports API key presence accurately", () => {
    expect(hasGeminiApiKey(undefined)).toBe(false);
    expect(hasGeminiApiKey("")).toBe(false);
    expect(hasGeminiApiKey("   ")).toBe(false);
    expect(hasGeminiApiKey("abc")).toBe(true);
  });

  it("uses default model, x-goog-api-key header, and filters thinking parts", async () => {
    process.env.GEMINI_API_KEY = "shared-secret";
    delete process.env.GEMINI_MODEL;
    const fetchImpl = jest.fn(async () =>
      candidateResponse([
        { thought: true, text: "thinking..." },
        { text: JSON.stringify({ commentary: "Driven for four." }) },
      ]),
    );

    const { payload, safetyBlocked } = await requestGeminiJson({
      systemInstruction: "Be concise.",
      userText: "ball",
      responseSchema: {
        type: "OBJECT",
        properties: { commentary: { type: "STRING" } },
        required: ["commentary"],
      },
      fetchImpl,
    });

    expect(safetyBlocked).toBe(false);
    expect(extractCandidateJson(payload)).toEqual({
      commentary: "Driven for four.",
    });

    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(
      `https://generativelanguage.googleapis.com/v1beta/models/${DEFAULT_GEMINI_MODEL}:generateContent`,
    );
    expect(url).not.toContain("shared-secret");
    expect(init.headers["x-goog-api-key"]).toBe("shared-secret");
  });

  it("classifies 429/5xx as transient and 400/401/403 as non-transient without leaking secrets", async () => {
    process.env.GEMINI_API_KEY = "top-secret-key";

    for (const status of [429, 500, 503]) {
      const fetchImpl = jest.fn(async () => ({
        ok: false,
        status,
        json: async () => ({ error: "top-secret-key" }),
      }));
      await expect(
        requestGeminiJson({ userText: "x", fetchImpl }),
      ).rejects.toMatchObject({
        statusCode: 503,
        transient: true,
        exposeMessage: true,
        message: "AI service unavailable",
      });
    }

    for (const status of [400, 401, 403]) {
      const fetchImpl = jest.fn(async () => ({
        ok: false,
        status,
        json: async () => ({ error: "top-secret-key" }),
      }));
      await expect(
        requestGeminiJson({ userText: "x", fetchImpl }),
      ).rejects.toMatchObject({
        statusCode: 503,
        transient: false,
        exposeMessage: true,
        message: "AI service unavailable",
      });
    }
  });

  it("aborts timed-out requests and marks network errors transient", async () => {
    process.env.GEMINI_API_KEY = "test-key";
    let aborted = false;
    const timeoutFetch = jest.fn(
      (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            aborted = true;
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          });
        }),
    );

    await expect(
      requestGeminiJson({ userText: "x", timeoutMs: 25, fetchImpl: timeoutFetch }),
    ).rejects.toMatchObject({ statusCode: 503, transient: true });
    expect(aborted).toBe(true);
  });

  it("fails on missing API key and invalid model/timeout as non-transient", async () => {
    delete process.env.GEMINI_API_KEY;
    await expect(
      requestGeminiJson({ userText: "x", fetchImpl: jest.fn() }),
    ).rejects.toMatchObject({ statusCode: 503, transient: false });

    process.env.GEMINI_API_KEY = "test-key";
    await expect(
      requestGeminiJson({ userText: "x", model: "../bad", fetchImpl: jest.fn() }),
    ).rejects.toMatchObject({ statusCode: 503, transient: false });

    await expect(
      requestGeminiJson({ userText: "x", timeoutMs: 0, fetchImpl: jest.fn() }),
    ).rejects.toMatchObject({ statusCode: 503, transient: false });
  });

  it("rejects malformed candidate JSON as transient", () => {
    expect(() =>
      extractCandidateJson({
        candidates: [{ content: { parts: [{ text: "{bad" }] } }],
      }),
    ).toThrow(expect.objectContaining({ statusCode: 503, transient: true }));
  });
});

describe("commentary.service", () => {
  it("builds facts from only the single ball and directly associated names", () => {
    const facts = buildBallCommentaryFacts({
      deliveryKind: "no_ball",
      batterRuns: 4,
      extraRuns: 1,
      wickets: 0,
      match: { sideAName: "India", sideBName: "Australia" },
      owningInnings: { battingSide: "side_a" },
      strikerPlayer: { displayName: "Virat Kohli" },
      nonStrikerPlayer: { displayName: "Rohit Sharma" },
      bowlerPlayer: { displayName: "Mitchell Starc" },
      // Extra fields must not leak into commentary facts.
      matchSeq: 19n,
      inningsRuns: 140,
      previousBalls: [{ batterRuns: 6 }],
    });

    expect(facts).toEqual({
      deliveryKind: "no_ball",
      batterRuns: 4,
      extraRuns: 1,
      totalRuns: 5,
      wickets: 0,
      battingTeam: "India",
      bowlingTeam: "Australia",
      striker: "Virat Kohli",
      nonStriker: "Rohit Sharma",
      bowler: "Mitchell Starc",
    });
  });

  it("normalizes commentary to a single line and marks safety blocks non-transient", async () => {
    process.env.GEMINI_API_KEY = "test-key";
    const okFetch = jest.fn(async () =>
      candidateResponse([
        { text: JSON.stringify({ commentary: "  Four runs!\n  Superb timing.  " }) },
      ]),
    );
    await expect(
      generateBallCommentary({ deliveryKind: "legal", batterRuns: 4, extraRuns: 0, totalRuns: 4, wickets: 0 }, { fetchImpl: okFetch }),
    ).resolves.toBe("Four runs! Superb timing.");

    const blockedFetch = jest.fn(async () =>
      candidateResponse([], "SAFETY"),
    );
    await expect(
      generateBallCommentary({ deliveryKind: "legal", batterRuns: 0, extraRuns: 0, totalRuns: 0, wickets: 0 }, { fetchImpl: blockedFetch }),
    ).rejects.toMatchObject({ transient: false });

    const emptyFetch = jest.fn(async () =>
      candidateResponse([{ text: JSON.stringify({ commentary: "   " }) }]),
    );
    await expect(
      generateBallCommentary({ deliveryKind: "legal", batterRuns: 0, extraRuns: 0, totalRuns: 0, wickets: 0 }, { fetchImpl: emptyFetch }),
    ).rejects.toMatchObject({ transient: true });
  });
});
