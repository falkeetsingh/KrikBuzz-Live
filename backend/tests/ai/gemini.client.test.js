import { afterEach, describe, expect, it, jest } from "@jest/globals";
import {
  DEFAULT_GEMINI_MODEL,
  extractCandidateJson,
  hasGeminiApiKey,
  requestGeminiJson,
} from "../../src/shared/gemini.client.js";
import {
  DEFAULT_BATCH_MAX_OUTPUT_TOKENS,
  buildBallCommentaryFacts,
  buildDeterministicBallCommentary,
  generateBallCommentary,
  generateBatchBallCommentary,
  resolveBatchCommentaryLines,
  validateBatchCommentaryOutput,
  validateCommentaryLineFacts,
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
    delete process.env.GEMINI_API_KEY;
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

  it("defaults to gemma-4-26b-a4b-it and validates batch commentary output strictly", async () => {
    expect(DEFAULT_GEMINI_MODEL).toBe("gemma-4-26b-a4b-it");

    process.env.GEMINI_API_KEY = "test-key";
    delete process.env.GEMINI_MODEL;

    const batchFacts = [1, 2, 3, 4, 5, 6].map((seq) => ({
      deliverySeq: seq,
      inningsNo: 1,
      over: `1.${seq}`,
      deliveryKind: "legal",
      batterRuns: seq % 2,
      extraRuns: 0,
      totalRuns: seq % 2,
      wickets: 0,
    }));

    // Return out-of-order entries with a thinking part to verify both features.
    const outOfOrder = [6, 2, 4, 1, 5, 3].map((seq) => ({
      deliverySeq: seq,
      commentary: `Line for ball ${seq}.`,
    }));
    const fetchImpl = jest.fn(async () =>
      candidateResponse([
        { thought: true, text: "planning 6 lines..." },
        { text: JSON.stringify({ commentaries: outOfOrder }) },
      ]),
    );

    const mapped = await generateBatchBallCommentary(batchFacts, { fetchImpl });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemma-4-26b-a4b-it:generateContent",
    );
    const body = JSON.parse(init.body);
    expect(body.generationConfig.maxOutputTokens).toBe(
      DEFAULT_BATCH_MAX_OUTPUT_TOKENS,
    );
    expect(body.generationConfig.responseMimeType).toBe("application/json");
    expect(body.generationConfig.responseSchema.required).toEqual([
      "commentaries",
    ]);

    expect(mapped.size).toBe(6);
    for (let seq = 1; seq <= 6; seq += 1) {
      expect(mapped.get(seq)).toBe(`Line for ball ${seq}.`);
    }

    // Missing entry rejected as transient.
    expect(() =>
      validateBatchCommentaryOutput(
        { commentaries: outOfOrder.slice(0, 5) },
        [1, 2, 3, 4, 5, 6],
      ),
    ).toThrow(expect.objectContaining({ transient: true }));

    // Duplicate deliverySeq rejected as transient.
    expect(() =>
      validateBatchCommentaryOutput(
        {
          commentaries: [
            ...outOfOrder.slice(0, 5),
            { deliverySeq: 6, commentary: "Duplicate." },
          ],
        },
        [1, 2, 3, 4, 5, 6],
      ),
    ).toThrow(expect.objectContaining({ transient: true }));

    // Unexpected extra deliverySeq rejected as transient.
    expect(() =>
      validateBatchCommentaryOutput(
        {
          commentaries: [
            ...outOfOrder.slice(0, 5),
            { deliverySeq: 99, commentary: "Wrong ball." },
          ],
        },
        [1, 2, 3, 4, 5, 6],
      ),
    ).toThrow(expect.objectContaining({ transient: true }));
  });

  it("includes batch fields (deliverySeq, inningsNo, over) only when requested", () => {
    const facts = buildBallCommentaryFacts(
      {
        matchSeq: 7n,
        deliveryKind: "wide",
        batterRuns: 0,
        extraRuns: 1,
        wickets: 0,
        match: { sideAName: "India", sideBName: "Australia" },
        owningInnings: { inningsNo: 2, battingSide: "side_b" },
      },
      { includeBatchFields: true, over: "2.0" },
    );

    expect(facts).toMatchObject({
      deliverySeq: 7,
      inningsNo: 2,
      over: "2.0",
      deliveryKind: "wide",
      extraRuns: 1,
      totalRuns: 1,
      battingTeam: "Australia",
      bowlingTeam: "India",
    });
  });

  it("builds deterministic commentary strictly from persisted facts without inventing details", () => {
    expect(
      buildDeterministicBallCommentary({
        deliveryKind: "legal",
        batterRuns: 0,
        extraRuns: 0,
        wickets: 0,
        striker: "Virat Kohli",
        bowler: "Mitchell Starc",
      }),
    ).toBe("Mitchell Starc to Virat Kohli: Dot ball, no run.");

    expect(
      buildDeterministicBallCommentary({
        deliveryKind: "legal",
        batterRuns: 4,
        extraRuns: 0,
        wickets: 0,
        striker: "Rohit Sharma",
        bowler: "Pat Cummins",
      }),
    ).toBe("Pat Cummins to Rohit Sharma: Boundary, four runs.");

    expect(
      buildDeterministicBallCommentary({
        deliveryKind: "legal",
        batterRuns: 6,
        extraRuns: 0,
        wickets: 0,
        striker: "Rishabh Pant",
        bowler: "Adam Zampa",
      }),
    ).toBe("Adam Zampa to Rishabh Pant: Six runs.");

    expect(
      buildDeterministicBallCommentary({
        deliveryKind: "wide",
        batterRuns: 0,
        extraRuns: 1,
        wickets: 0,
        striker: "Rishabh Pant",
        bowler: "Mitchell Starc",
      }),
    ).toBe("Mitchell Starc to Rishabh Pant: Wide ball, 1 extra run.");

    expect(
      buildDeterministicBallCommentary({
        deliveryKind: "no_ball",
        batterRuns: 2,
        extraRuns: 1,
        wickets: 0,
        striker: "Ravindra Jadeja",
        bowler: "Mitchell Marsh",
      }),
    ).toBe("Mitchell Marsh to Ravindra Jadeja: No-ball, 2 batter runs and 1 extra run.");

    const legalExtras = buildDeterministicBallCommentary({
      deliveryKind: "legal",
      batterRuns: 0,
      extraRuns: 2,
      wickets: 0,
    });
    expect(legalExtras).toBe("2 extra runs scored.");
    expect(legalExtras).not.toMatch(/bye/i);

    const wicketBall = buildDeterministicBallCommentary({
      deliveryKind: "legal",
      batterRuns: 0,
      extraRuns: 0,
      wickets: 1,
      striker: "Hardik Pandya",
      bowler: "Adam Zampa",
    });
    expect(wicketBall).toBe("Adam Zampa to Hardik Pandya: Wicket falls, no run.");
    expect(wicketBall).not.toMatch(/caught|bowled|lbw|run out|stumped|takes a wicket/i);

    const multiWicket = buildDeterministicBallCommentary({
      deliveryKind: "legal",
      batterRuns: 1,
      extraRuns: 0,
      wickets: 2,
    });
    expect(multiWicket).toBe("1 run scored. 2 wickets fall on this delivery.");
  });

  it("rejects unsupported AI claims, leaks, loops, and wrong player attribution while allowing valid lines", () => {
    const knownPlayerNames = ["Rishabh Pant", "Mitchell Marsh", "Glenn Maxwell", "Adam Zampa", "Hardik Pandya"];
    const baseFacts = {
      deliverySeq: 107,
      deliveryKind: "legal",
      batterRuns: 5,
      extraRuns: 0,
      totalRuns: 5,
      wickets: 0,
      striker: "Rishabh Pant",
      bowler: "Mitchell Marsh",
    };

    expect(
      validateCommentaryLineFacts(
        "Rishabh Pant takes five runs off Mitchell Marsh.",
        baseFacts,
        { knownPlayerNames },
      ),
    ).toEqual({ valid: true });

    expect(
      validateCommentaryLineFacts(
        "totalRuns: 5, deliveryKind: legal, bowler: Glenn Maxwell.",
        baseFacts,
        { knownPlayerNames },
      ).valid,
    ).toBe(false);

    expect(
      validateCommentaryLineFacts(
        "107, Rishabh Pant hits five runs off Mitchell Marsh.",
        baseFacts,
        { knownPlayerNames },
      ).valid,
    ).toBe(false);

    expect(
      validateCommentaryLineFacts(
        "constantly_error_constantly_error_error_error",
        baseFacts,
        { knownPlayerNames },
      ).valid,
    ).toBe(false);

    expect(
      validateCommentaryLineFacts(
        "Glenn Maxwell bowls to Rishabh Pant for five runs.",
        baseFacts,
        { knownPlayerNames },
      ),
    ).toEqual({ valid: false, reason: "wrong_player_attribution" });

    expect(
      validateCommentaryLineFacts(
        "Rishabh Pant hits a six off Mitchell Marsh.",
        baseFacts,
        { knownPlayerNames },
      ).valid,
    ).toBe(false);

    expect(
      validateCommentaryLineFacts(
        "Mitchell Marsh bowls a wide, gifting extra runs.",
        baseFacts,
        { knownPlayerNames },
      ).valid,
    ).toBe(false);

    expect(
      validateCommentaryLineFacts(
        "Two leg byes taken by Rishabh Pant.",
        { ...baseFacts, batterRuns: 0, extraRuns: 2, totalRuns: 2 },
        { knownPlayerNames },
      ).valid,
    ).toBe(false);

    expect(
      validateCommentaryLineFacts(
        "Adam Zampa takes a wicket, and Hardik Pandya scores zero runs.",
        {
          deliveryKind: "legal",
          batterRuns: 0,
          extraRuns: 0,
          totalRuns: 0,
          wickets: 1,
          striker: "Hardik Pandya",
          bowler: "Adam Zampa",
        },
        { knownPlayerNames },
      ),
    ).toEqual({ valid: false, reason: "unsupported_bowler_wicket_credit" });

    expect(
      validateCommentaryLineFacts(
        "Hardik Pandya caught behind off Adam Zampa.",
        {
          deliveryKind: "legal",
          batterRuns: 0,
          extraRuns: 0,
          totalRuns: 0,
          wickets: 1,
          striker: "Hardik Pandya",
          bowler: "Adam Zampa",
        },
        { knownPlayerNames },
      ),
    ).toEqual({ valid: false, reason: "unsupported_dismissal_mode" });

    // Valid wide, no-ball, and zero-run commentary remain accepted.
    expect(
      validateCommentaryLineFacts(
        "Mitchell Marsh bowls a wide, adding one extra run.",
        { deliveryKind: "wide", batterRuns: 0, extraRuns: 1, totalRuns: 1, wickets: 0, striker: "Rishabh Pant", bowler: "Mitchell Marsh" },
        { knownPlayerNames },
      ),
    ).toEqual({ valid: true });

    expect(
      validateCommentaryLineFacts(
        "0 runs scored by Rishabh Pant against Mitchell Marsh.",
        { deliveryKind: "legal", batterRuns: 0, extraRuns: 0, totalRuns: 0, wickets: 0, striker: "Rishabh Pant", bowler: "Mitchell Marsh" },
        { knownPlayerNames },
      ),
    ).toEqual({ valid: true });
  });

  it("enforces role-aware player attribution and rejects swaps, non-striker credit, non-roster names, misspellings, and partial surnames", () => {
    const knownPlayerNames = [
      "Rishabh Pant",
      "Ravindra Jadeja",
      "Mitchell Marsh",
      "Glenn Maxwell",
      "Axar Patel",
    ];
    const facts = {
      deliverySeq: 42,
      deliveryKind: "legal",
      batterRuns: 4,
      extraRuns: 0,
      totalRuns: 4,
      wickets: 0,
      striker: "Rishabh Pant",
      nonStriker: "Ravindra Jadeja",
      bowler: "Mitchell Marsh",
      battingTeam: "India",
      bowlingTeam: "Australia",
    };

    // Valid: mentions both correct participants with correct roles.
    expect(
      validateCommentaryLineFacts(
        "Rishabh Pant drives Mitchell Marsh for four runs.",
        facts,
        { knownPlayerNames },
      ),
    ).toEqual({ valid: true });

    expect(
      validateCommentaryLineFacts(
        "Four runs conceded by Mitchell Marsh to Rishabh Pant.",
        facts,
        { knownPlayerNames },
      ),
    ).toEqual({ valid: true });

    // Striker and bowler swapped.
    expect(
      validateCommentaryLineFacts(
        "Rishabh Pant bowls a legal delivery and Mitchell Marsh hits it for four runs.",
        facts,
        { knownPlayerNames },
      ).valid,
    ).toBe(false);

    expect(
      validateCommentaryLineFacts(
        "Rishabh Pant to Mitchell Marsh, four runs.",
        facts,
        { knownPlayerNames },
      ).valid,
    ).toBe(false);

    // Non-striker credited with runs / batting action.
    expect(
      validateCommentaryLineFacts(
        "Ravindra Jadeja smashes Mitchell Marsh for four runs.",
        facts,
        { knownPlayerNames },
      ),
    ).toEqual({ valid: false, reason: "non_striker_attribution" });

    // Invented non-roster name (live acceptance defect match_seq 203).
    expect(
      validateCommentaryLineFacts(
        "Smithers's third run is a three for Mitchell Marsh against Axar Patel.",
        {
          deliveryKind: "legal",
          batterRuns: 3,
          extraRuns: 0,
          totalRuns: 3,
          wickets: 0,
          striker: "Mitchell Marsh",
          bowler: "Axar Patel",
        },
        { knownPlayerNames },
      ).valid,
    ).toBe(false);

    // Misspelled name (live acceptance defect match_seq 106).
    expect(
      validateCommentaryLineFacts(
        "Mitchel Marsh bowls to Rishabh Pant for four runs.",
        facts,
        { knownPlayerNames },
      ).valid,
    ).toBe(false);

    // Surname-only / partial attribution.
    expect(
      validateCommentaryLineFacts(
        "Maxwell bowls to Pant for four runs.",
        facts,
        { knownPlayerNames },
      ).valid,
    ).toBe(false);

    expect(
      validateCommentaryLineFacts(
        "Pant hits four runs off Mitchell Marsh.",
        facts,
        { knownPlayerNames },
      ),
    ).toEqual({ valid: false, reason: "partial_player_reference" });
  });

  it("rejects all concrete factual, wicket, dismissal, schema-leak, and prefix bypasses from adversarial review", () => {
    const knownPlayerNames = ["Rishabh Pant", "Mitchell Marsh", "Hardik Pandya", "Adam Zampa"];
    const twoRunFacts = {
      deliveryKind: "legal",
      batterRuns: 2,
      extraRuns: 0,
      totalRuns: 2,
      wickets: 0,
      striker: "Rishabh Pant",
      bowler: "Mitchell Marsh",
    };
    const wideFacts = {
      deliveryKind: "wide",
      batterRuns: 0,
      extraRuns: 1,
      totalRuns: 1,
      wickets: 0,
      striker: "Rishabh Pant",
      bowler: "Mitchell Marsh",
    };
    const wicketFacts = {
      deliveryKind: "legal",
      batterRuns: 0,
      extraRuns: 0,
      totalRuns: 0,
      wickets: 1,
      striker: "Hardik Pandya",
      bowler: "Adam Zampa",
    };

    const invalidCases = [
      ["Rishabh Pant scores no runs against Mitchell Marsh.", twoRunFacts],
      ["Rishabh Pant hits a triple off Mitchell Marsh.", twoRunFacts],
      ["Rishabh Pant hits it for 4.", twoRunFacts],
      ["Rishabh Pant hits it for 6.", twoRunFacts],
      ["Rishabh Pant takes a single off Mitchell Marsh.", twoRunFacts],
      ["Mitchell Marsh bowls a wide, zero runs on the board.", wideFacts],
      ["Hardik Pandya is out on this delivery.", twoRunFacts],
      ["Adam Zampa took the wicket of Hardik Pandya.", wicketFacts],
      ["Adam Zampa removes Hardik Pandya.", wicketFacts],
      ["Adam Zampa strikes!", wicketFacts],
      ["Wicket to Adam Zampa!", wicketFacts],
      ["Hardik Pandya is bowled by Adam Zampa.", wicketFacts],
      ["Trapped in front on this delivery.", wicketFacts],
      ["Edged behind on this delivery.", wicketFacts],
      ["totalRuns 2, deliveryKind legal", twoRunFacts],
      ["striker: Rishabh Pant hits two runs.", twoRunFacts],
      ["matchSeq: 12 Rishabh Pant hits two runs.", twoRunFacts],
      ["Ball 211: Rishabh Pant hits two runs.", twoRunFacts],
      ["#211 Rishabh Pant hits two runs.", twoRunFacts],
    ];

    for (const [sentence, facts] of invalidCases) {
      expect(
        validateCommentaryLineFacts(sentence, facts, { knownPlayerNames }).valid,
      ).toBe(false);
    }

    // Legitimate wide wording mentioning "no batter runs" stays accepted.
    expect(
      validateCommentaryLineFacts(
        "Mitchell Marsh bowls a wide, no batter runs and one extra run.",
        wideFacts,
        { knownPlayerNames },
      ),
    ).toEqual({ valid: true });
  });

  it("keeps valid AI lines and replaces only invalid lines in mixed batches", () => {
    const knownPlayerNames = ["Rishabh Pant", "Mitchell Marsh", "Glenn Maxwell"];
    const factsList = [
      { deliverySeq: 1, deliveryKind: "legal", batterRuns: 4, extraRuns: 0, totalRuns: 4, wickets: 0, striker: "Rishabh Pant", bowler: "Mitchell Marsh" },
      { deliverySeq: 2, deliveryKind: "legal", batterRuns: 2, extraRuns: 0, totalRuns: 2, wickets: 0, striker: "Rishabh Pant", bowler: "Mitchell Marsh" },
    ];

    const mixed = resolveBatchCommentaryLines(
      {
        commentaries: [
          { deliverySeq: 1, commentary: "Rishabh Pant strikes four off Mitchell Marsh." },
          { deliverySeq: 2, commentary: "Glenn Maxwell concedes two runs." },
        ],
      },
      factsList,
      { knownPlayerNames },
    );

    expect(mixed.source).toBe("mixed");
    expect(mixed.aiCount).toBe(1);
    expect(mixed.fallbackCount).toBe(1);
    expect(mixed.lines.get(1)).toBe("Rishabh Pant strikes four off Mitchell Marsh.");
    expect(mixed.lines.get(2)).toBe("Mitchell Marsh to Rishabh Pant: 2 runs scored.");

    // All lines invalid throws transient error so retries can run first.
    expect(() =>
      resolveBatchCommentaryLines(
        {
          commentaries: [
            { deliverySeq: 1, commentary: "Glenn Maxwell concedes four." },
            { deliverySeq: 2, commentary: "totalRuns: 2" },
          ],
        },
        factsList,
        { knownPlayerNames },
      ),
    ).toThrow(expect.objectContaining({ transient: true }));
  });
});
