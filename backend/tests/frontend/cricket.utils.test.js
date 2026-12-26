import { describe, expect, it } from "@jest/globals";
import {
  computeMatchResult,
  deliveryBadge,
  deriveOverPosition,
  formatOvers,
  formatRunRate,
} from "../../../frontend/src/utils/cricket.js";

describe("formatOvers", () => {
  it("formats legal-ball counts across over boundaries", () => {
    expect(formatOvers(0)).toBe("0.0");
    expect(formatOvers(5)).toBe("0.5");
    expect(formatOvers(6)).toBe("1.0");
    expect(formatOvers(14)).toBe("2.2");
    expect(formatOvers(120)).toBe("20.0");
  });

  it("rejects negative, fractional, and non-numeric inputs", () => {
    for (const bad of [-1, 1.5, NaN, Infinity, "6", null, undefined]) {
      expect(() => formatOvers(bad)).toThrow(TypeError);
    }
  });
});

describe("formatRunRate", () => {
  it("returns null before any legal ball and formats to two decimal places otherwise", () => {
    expect(formatRunRate(0, 0)).toBeNull();
    expect(formatRunRate(3, 0)).toBeNull();
    expect(formatRunRate(8, 6)).toBe("8.00");
    expect(formatRunRate(25, 14)).toBe("10.71");
    expect(formatRunRate(120, 102)).toBe("7.06");
  });

  it("rejects invalid inputs", () => {
    expect(() => formatRunRate(-1, 6)).toThrow(TypeError);
    expect(() => formatRunRate(10, -1)).toThrow(TypeError);
    expect(() => formatRunRate(10.5, 6)).toThrow(TypeError);
    expect(() => formatRunRate(10, "6")).toThrow(TypeError);
  });
});

describe("deriveOverPosition", () => {
  it("computes one-based over and ball positions for legal, wide, and no-ball deliveries", () => {
    expect(deriveOverPosition(0, "legal")).toEqual({ overNo: 1, ballInOver: 1 });
    expect(deriveOverPosition(5, "legal")).toEqual({ overNo: 1, ballInOver: 6 });
    expect(deriveOverPosition(6, "legal")).toEqual({ overNo: 2, ballInOver: 1 });
    expect(deriveOverPosition(0, "wide")).toEqual({ overNo: 1, ballInOver: 0 });
    expect(deriveOverPosition(6, "wide")).toEqual({ overNo: 2, ballInOver: 0 });
    expect(deriveOverPosition(7, "no_ball")).toEqual({ overNo: 2, ballInOver: 1 });
  });

  it("rejects unsupported delivery kinds and invalid counts", () => {
    expect(() => deriveOverPosition(0, "bye")).toThrow(TypeError);
    expect(() => deriveOverPosition(-1, "legal")).toThrow(TypeError);
    expect(() => deriveOverPosition(1.5, "legal")).toThrow(TypeError);
  });
});

describe("computeMatchResult", () => {
  it("handles win by runs, win by wickets, tie, and both batting orders", () => {
    expect(
      computeMatchResult([
        { inningsNo: 1, status: "completed", runs: 150, wickets: 7, battingTeam: "India" },
        { inningsNo: 2, status: "completed", runs: 140, wickets: 10, battingTeam: "Australia" },
      ]),
    ).toEqual({
      status: "completed",
      winnerTeam: "India",
      margin: 10,
      marginUnit: "runs",
      summary: "India won by 10 runs",
    });

    expect(
      computeMatchResult([
        { inningsNo: 1, status: "completed", runs: 120, wickets: 8, battingTeam: "Australia" },
        { inningsNo: 2, status: "completed", runs: 121, wickets: 9, battingTeam: "India" },
      ]),
    ).toEqual({
      status: "completed",
      winnerTeam: "India",
      margin: 1,
      marginUnit: "wickets",
      summary: "India won by 1 wicket",
    });

    expect(
      computeMatchResult([
        { inningsNo: 1, status: "completed", runs: 135, wickets: 6, battingTeam: "India" },
        { inningsNo: 2, status: "completed", runs: 135, wickets: 8, battingTeam: "Australia" },
      ]),
    ).toEqual({
      status: "tied",
      winnerTeam: null,
      margin: 0,
      marginUnit: null,
      summary: "Match tied",
    });
  });

  it("returns in_progress for incomplete matches and unavailable for insufficient data", () => {
    expect(
      computeMatchResult([
        { inningsNo: 1, status: "completed", runs: 120, wickets: 7, battingTeam: "India" },
        { inningsNo: 2, status: "in_progress", runs: 40, wickets: 1, battingTeam: "Australia" },
      ]).status,
    ).toBe("in_progress");

    expect(computeMatchResult([]).status).toBe("unavailable");
    expect(computeMatchResult([{ inningsNo: 1, status: "completed", runs: 100, wickets: 5 }]).status).toBe("unavailable");
    expect(computeMatchResult(null).status).toBe("unavailable");
    expect(
      computeMatchResult([
        { inningsNo: 1, status: "completed", runs: 100, wickets: 11 },
        { inningsNo: 2, status: "completed", runs: 90, wickets: 10 },
      ]).status,
    ).toBe("unavailable");
  });
});

describe("deliveryBadge", () => {
  it("formats legal runs, dots, and boundaries", () => {
    expect(deliveryBadge({ deliveryKind: "legal", batterRuns: 0, extraRuns: 0, wickets: 0 })).toMatchObject({ label: "•", tone: "dot" });
    expect(deliveryBadge({ deliveryKind: "legal", batterRuns: 1, extraRuns: 0, wickets: 0 })).toMatchObject({ label: "1", tone: "run" });
    expect(deliveryBadge({ deliveryKind: "legal", batterRuns: 2, extraRuns: 0, wickets: 0 })).toMatchObject({ label: "2", tone: "run" });
    expect(deliveryBadge({ deliveryKind: "legal", batterRuns: 3, extraRuns: 0, wickets: 0 })).toMatchObject({ label: "3", tone: "run" });
    expect(deliveryBadge({ deliveryKind: "legal", batterRuns: 4, extraRuns: 0, wickets: 0 })).toMatchObject({ label: "4", tone: "boundary" });
    expect(deliveryBadge({ deliveryKind: "legal", batterRuns: 6, extraRuns: 0, wickets: 0 })).toMatchObject({ label: "6", tone: "boundary" });
    expect(deliveryBadge({ deliveryKind: "legal", batterRuns: 0, extraRuns: 1, wickets: 0 })).toMatchObject({ label: "1E", tone: "extra" });
  });

  it("formats wides, no-balls, and boundary/wicket combinations without losing indicators", () => {
    expect(deliveryBadge({ deliveryKind: "wide", batterRuns: 0, extraRuns: 1, wickets: 0 })).toMatchObject({ label: "WD", tone: "extra" });
    expect(deliveryBadge({ deliveryKind: "wide", batterRuns: 0, extraRuns: 2, wickets: 0 })).toMatchObject({ label: "2WD", tone: "extra" });
    expect(deliveryBadge({ deliveryKind: "no_ball", batterRuns: 0, extraRuns: 1, wickets: 0 })).toMatchObject({ label: "NB", tone: "extra" });
    expect(deliveryBadge({ deliveryKind: "no_ball", batterRuns: 4, extraRuns: 1, wickets: 0 })).toMatchObject({ label: "NB+4", tone: "extra" });
    expect(deliveryBadge({ deliveryKind: "no_ball", batterRuns: 6, extraRuns: 1, wickets: 0 })).toMatchObject({ label: "NB+6", tone: "extra" });
    expect(deliveryBadge({ deliveryKind: "legal", batterRuns: 0, extraRuns: 0, wickets: 1 })).toMatchObject({ label: "W", tone: "wicket" });
    expect(deliveryBadge({ deliveryKind: "wide", batterRuns: 0, extraRuns: 1, wickets: 1 })).toMatchObject({ label: "WD+W", tone: "wicket" });
    expect(deliveryBadge({ deliveryKind: "no_ball", batterRuns: 1, extraRuns: 1, wickets: 1 })).toMatchObject({ label: "NB+1+W", tone: "wicket" });
    expect(deliveryBadge({ deliveryKind: "legal", batterRuns: 0, extraRuns: 1, wickets: 1 })).toMatchObject({ label: "1E+W", tone: "wicket" });
  });
});
