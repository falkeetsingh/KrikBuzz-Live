import { describe, expect, it } from "@jest/globals";
import { calculateInningsScore } from "../../src/modules/matches/scoring.js";

describe("calculateInningsScore", () => {
  it("scores a dot ball and a batter-scoring delivery", () => {
    const innings = { runs: 12, wickets: 1, legalBalls: 8 };

    expect(
      calculateInningsScore(innings, {
        deliveryKind: "legal",
        batterRuns: 0,
        extraRuns: 0,
        wickets: 0,
      }),
    ).toEqual({
      runs: 12,
      wickets: 1,
      legalBalls: 9,
      overs: "1.3",
      runRate: 8,
    });

    expect(
      calculateInningsScore(innings, {
        deliveryKind: "legal",
        batterRuns: 4,
        extraRuns: 0,
        wickets: 0,
      }).runs,
    ).toBe(16);
  });

  it.each([
    ["wide", 1, 0],
    ["no_ball", 2, 0],
  ])("adds runs without a legal ball for a %s", (deliveryKind, extraRuns, batterRuns) => {
    expect(
      calculateInningsScore(
        { runs: 10, wickets: 0, legalBalls: 5 },
        { deliveryKind, batterRuns, extraRuns, wickets: 0 },
      ),
    ).toMatchObject({
      runs: 10 + batterRuns + extraRuns,
      legalBalls: 5,
      overs: "0.5",
    });
  });

  it.each([1, 2])("counts %s bye/leg-bye run(s) as extras on a legal delivery", (extraRuns) => {
    expect(
      calculateInningsScore(
        { runs: 7, wickets: 0, legalBalls: 11 },
        { deliveryKind: "legal", batterRuns: 0, extraRuns, wickets: 0 },
      ),
    ).toMatchObject({
      runs: 7 + extraRuns,
      legalBalls: 12,
      overs: "2.0",
    });
  });

  it("adds delivery wickets to the innings total", () => {
    expect(
      calculateInningsScore(
        { runs: 20, wickets: 2, legalBalls: 17 },
        { deliveryKind: "legal", batterRuns: 0, extraRuns: 0, wickets: 1 },
      ),
    ).toMatchObject({ wickets: 3 });
  });

  it("transitions from 5.5 to 6.0 after a legal delivery", () => {
    expect(
      calculateInningsScore(
        { runs: 30, wickets: 3, legalBalls: 35 },
        { deliveryKind: "legal", batterRuns: 1, extraRuns: 0, wickets: 0 },
      ),
    ).toMatchObject({ legalBalls: 36, overs: "6.0" });
  });

  it("calculates run rate using total runs and legal balls", () => {
    expect(
      calculateInningsScore(
        { runs: 12, wickets: 0, legalBalls: 4 },
        { deliveryKind: "legal", batterRuns: 1, extraRuns: 0, wickets: 0 },
      ).runRate,
    ).toBe(15.6);
  });

  it("returns null run rate when there are no legal balls", () => {
    expect(
      calculateInningsScore(
        { runs: 0, wickets: 0, legalBalls: 0 },
        { deliveryKind: "wide", batterRuns: 0, extraRuns: 1, wickets: 0 },
      ),
    ).toMatchObject({ legalBalls: 0, overs: "0.0", runRate: null });
  });

  it.each([
    [null, { deliveryKind: "legal", batterRuns: 0, extraRuns: 0, wickets: 0 }],
    [{ runs: 0, wickets: 0, legalBalls: 0 }, null],
    [[], { deliveryKind: "legal", batterRuns: 0, extraRuns: 0, wickets: 0 }],
    [{ runs: 0, wickets: 0, legalBalls: 0 }, []],
  ])("rejects non-object inputs", (innings, delivery) => {
    expect(() => calculateInningsScore(innings, delivery)).toThrow(TypeError);
  });

  it.each([
    ["runs", -1, "innings"],
    ["wickets", 1.5, "innings"],
    ["legalBalls", "6", "innings"],
    ["batterRuns", -1, "delivery"],
    ["extraRuns", 0.5, "delivery"],
    ["wickets", "1", "delivery"],
  ])("rejects invalid %s values", (field, value, input) => {
    const innings = { runs: 0, wickets: 0, legalBalls: 0 };
    const delivery = {
      deliveryKind: "legal",
      batterRuns: 0,
      extraRuns: 0,
      wickets: 0,
    };
    (input === "innings" ? innings : delivery)[field] = value;

    expect(() => calculateInningsScore(innings, delivery)).toThrow(TypeError);
  });

  it("rejects unsupported delivery kinds", () => {
    expect(() =>
      calculateInningsScore(
        { runs: 0, wickets: 0, legalBalls: 0 },
        { deliveryKind: "bye", batterRuns: 0, extraRuns: 1, wickets: 0 },
      ),
    ).toThrow(/unsupported/);
  });

  it("does not mutate the innings or delivery inputs", () => {
    const innings = Object.freeze({ runs: 3, wickets: 1, legalBalls: 5 });
    const delivery = Object.freeze({
      deliveryKind: "legal",
      batterRuns: 2,
      extraRuns: 1,
      wickets: 0,
    });

    calculateInningsScore(innings, delivery);

    expect(innings).toEqual({ runs: 3, wickets: 1, legalBalls: 5 });
    expect(delivery).toEqual({
      deliveryKind: "legal",
      batterRuns: 2,
      extraRuns: 1,
      wickets: 0,
    });
  });
});
