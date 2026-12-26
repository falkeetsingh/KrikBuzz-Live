import { describe, expect, it } from "@jest/globals";
import {
  bucketForRuns,
  inspectOverHistory,
  overNumberForLegalBalls,
  runsForOver,
  scorePrediction,
} from "../../src/modules/predictions/prediction.logic.js";

describe("prediction scoring logic", () => {
  it.each([
    [0, "0-5"],
    [5, "0-5"],
    [6, "6-10"],
    [10, "6-10"],
    [11, "11+"],
  ])("maps %i runs into the correct bucket", (runs, expected) => {
    expect(bucketForRuns(runs)).toBe(expected);
  });

  it.each([
    ["0-5", 5, 10],
    ["0-5", 6, 3],
    ["0-5", 11, 0],
    ["6-10", 6, 10],
    ["6-10", 11, 3],
    ["11+", 5, 0],
  ])("scores %s against %i actual runs", (predicted, actual, points) => {
    expect(scorePrediction(predicted, actual)).toBe(points);
  });

  it.each([
    [0, 1],
    [5, 1],
    [6, 2],
    [119, 20],
  ])("uses one-based over %i for prior legal balls", (legalBalls, overNo) => {
    expect(overNumberForLegalBalls(legalBalls)).toBe(overNo);
  });

  it("counts a wide and no-ball as starting the next over without advancing legal balls", () => {
    const deliveries = [
      ...Array.from({ length: 6 }, () => ({
        deliveryKind: "legal",
        batterRuns: 0,
        extraRuns: 0,
      })),
      { deliveryKind: "wide", batterRuns: 0, extraRuns: 1 },
      { deliveryKind: "no_ball", batterRuns: 1, extraRuns: 1 },
    ];

    expect(inspectOverHistory(deliveries)).toEqual({
      legalBalls: 6,
      lastStartedOver: 2,
      nextUnstartedOver: 3,
    });
  });

  it("assigns every delivery's batter and extra runs to its over", () => {
    const deliveries = [
      ...Array.from({ length: 5 }, () => ({
        deliveryKind: "legal",
        batterRuns: 2,
        extraRuns: 0,
      })),
      { deliveryKind: "legal", batterRuns: 0, extraRuns: 0 },
      { deliveryKind: "wide", batterRuns: 0, extraRuns: 1 },
      { deliveryKind: "no_ball", batterRuns: 0, extraRuns: 1 },
      { deliveryKind: "legal", batterRuns: 0, extraRuns: 1 },
    ];

    expect(runsForOver(deliveries, 1)).toBe(10);
    expect(runsForOver(deliveries, 2)).toBe(3);
  });
});
