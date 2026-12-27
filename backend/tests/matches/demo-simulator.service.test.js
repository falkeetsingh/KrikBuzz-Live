import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { DEMO_PLAYERS } from "../../prisma/seed.js";
import {
  DEFAULT_TICK_INTERVAL_MS,
  MAX_TICK_INTERVAL_MS,
  MIN_TICK_INTERVAL_MS,
  resolveConfiguredTickIntervalMs,
  startDemoSimulator,
} from "../../src/modules/matches/demo-simulator.service.js";

const playerRows = DEMO_PLAYERS.map((player, index) => ({
  ...player,
  id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
}));
const playerBySeedKey = new Map(
  playerRows.map((player) => [player.seedKey, player]),
);
const playersForTeam = (team, roles) =>
  DEMO_PLAYERS.filter(
    (player) => player.team === team && roles.includes(player.role),
  ).map(({ seedKey }) => playerBySeedKey.get(seedKey));
const battersForTeam = (team) =>
  DEMO_PLAYERS.filter((player) => player.team === team)
    .sort((left, right) => left.battingOrder - right.battingOrder)
    .map(({ seedKey }) => playerBySeedKey.get(seedKey));
const eligibleBatters = {
  india: battersForTeam("india"),
  australia: battersForTeam("australia"),
};
const eligibleBowlers = {
  india: playersForTeam("india", ["bowler", "all_rounder"]),
  australia: playersForTeam("australia", ["bowler", "all_rounder"]),
};

let stopSimulator;

function makeInnings(inningsNo, { outcomes = [], status = "in_progress" } = {}) {
  return {
    id: `innings-${inningsNo}`,
    matchId: "match-1",
    inningsNo,
    battingSide: inningsNo === 1 ? "side_a" : "side_b",
    status,
    completedAt: status === "completed" ? new Date() : null,
    outcomes,
  };
}

function buildBalls(innings, seqOffset = 0) {
  const battingTeam = innings.inningsNo === 1 ? "india" : "australia";
  const bowlingTeam = innings.inningsNo === 1 ? "australia" : "india";
  const battingOrder = eligibleBatters[battingTeam];
  const bowlers = eligibleBowlers[bowlingTeam];
  let nextBatterIndex = 2;
  let striker = battingOrder[0].id;
  let nonStriker = battingOrder[1].id;
  let legalBalls = 0;
  let wickets = 0;
  const balls = [];

  for (const [index, outcome] of innings.outcomes.entries()) {
    const delivery = {
      deliveryKind: "legal",
      batterRuns: 0,
      extraRuns: 0,
      wickets: 0,
      ...outcome,
    };
    const overNo = Math.floor(legalBalls / 6);
    balls.push({
      inningsId: innings.id,
      matchSeq: BigInt(seqOffset + index + 1),
      strikerPlayerId: striker,
      nonStrikerPlayerId: nonStriker,
      bowlerPlayerId: bowlers[overNo % bowlers.length].id,
      ...delivery,
    });

    if (delivery.wickets === 1) {
      wickets += 1;
      if (wickets < 10) {
        striker = battingOrder[nextBatterIndex].id;
        nextBatterIndex += 1;
      }
    } else if (
      delivery.deliveryKind !== "wide" &&
      delivery.batterRuns % 2 === 1
    ) {
      [striker, nonStriker] = [nonStriker, striker];
    }

    if (delivery.deliveryKind === "legal") {
      legalBalls += 1;
      if (legalBalls % 6 === 0) {
        [striker, nonStriker] = [nonStriker, striker];
      }
    }
  }
  return balls;
}

function scoreBalls(balls) {
  return balls.reduce(
    (score, ball) => ({
      runs: score.runs + ball.batterRuns + ball.extraRuns,
      wickets: score.wickets + ball.wickets,
      legalBalls:
        score.legalBalls + (ball.deliveryKind === "legal" ? 1 : 0),
    }),
    { runs: 0, wickets: 0, legalBalls: 0 },
  );
}

function createRecovery({
  firstOutcomes = [],
  secondOutcomes = [],
  firstStatus,
  secondStatus = "in_progress",
  matchId = "match-1",
} = {}) {
  const innings = [
    makeInnings(1, { outcomes: firstOutcomes, status: firstStatus ?? "in_progress" }),
    makeInnings(2, { outcomes: secondOutcomes, status: secondStatus }),
  ];
  const ballsFirst = buildBalls(innings[0]);
  const ballsSecond = buildBalls(innings[1], ballsFirst.length);
  const histories = [...ballsFirst, ...ballsSecond];

  for (const inning of innings) {
    const inningBalls = histories.filter((ball) => ball.inningsId === inning.id);
    Object.assign(inning, scoreBalls(inningBalls));
    inning.matchId = matchId;
  }
  const currentInnings = innings.find(({ status }) => status === "in_progress");

  return {
    recovery: {
      state: "active",
      match: {
        id: matchId,
        sideAName: "India",
        sideBName: "Australia",
        status: "live",
        lastBallSeq: BigInt(histories.length),
      },
      innings,
      currentInnings,
      inningsScores: innings.map(({ inningsNo, runs, wickets, legalBalls }) => ({
        inningsNo,
        runs,
        wickets,
        legalBalls,
      })),
      sequenceCounters: {
        match: { lastBallSeq: BigInt(histories.length), lastCommentarySeq: 0n },
        demoFeed: { lastSeq: BigInt(histories.length), lastCommentarySeq: 0n },
      },
    },
    histories,
  };
}

function createRuntime(initialRecovery, initialHistory = []) {
  let currentRecovery = initialRecovery;
  const histories = new Map([[initialRecovery.match.id, [...initialHistory]]]);
  const deliveryCalls = [];
  let transitionCalls = 0;

  const client = {
    player: {
      async findMany() {
        return playerRows.map(({ id, seedKey, team, role, battingOrder }) => ({
          id,
          seedKey,
          team,
          role,
          battingOrder,
        }));
      },
    },
    ball: {
      async findMany({ where }) {
        return [...(histories.get(where.matchId) ?? [])];
      },
    },
  };

  async function recordDelivery(input) {
    deliveryCalls.push(input);
    const inning = currentRecovery.innings.find(
      ({ id }) => id === input.inningsId,
    );
    if (!inning || inning.status !== "in_progress") {
      throw new Error("test fixture received a delivery for an inactive innings");
    }

    inning.runs += input.delivery.batterRuns + input.delivery.extraRuns;
    inning.wickets += input.delivery.wickets;
    if (input.delivery.deliveryKind === "legal") {
      inning.legalBalls += 1;
    }
    const firstInnings = currentRecovery.innings[0];
    const completed =
      inning.wickets >= 10 ||
      inning.legalBalls >= 120 ||
      (inning.inningsNo === 2 && inning.runs > firstInnings.runs);
    if (completed) {
      inning.status = "completed";
      inning.completedAt = new Date();
    }

    currentRecovery.match.lastBallSeq += 1n;
    const ball = {
      inningsId: inning.id,
      matchSeq: currentRecovery.match.lastBallSeq,
      ...input.delivery,
    };
    histories.get(currentRecovery.match.id).push(ball);

    return {
      ball: { ...ball, matchSeq: Number(ball.matchSeq) },
      innings: {
        id: inning.id,
        runs: inning.runs,
        wickets: inning.wickets,
        legalBalls: inning.legalBalls,
        status: inning.status,
      },
    };
  }

  async function transitionDemoMatch() {
    transitionCalls += 1;
    const newMatchId = `match-${transitionCalls + 1}`;
    const next = createRecovery({ matchId: newMatchId });
    currentRecovery = next.recovery;
    histories.set(newMatchId, []);
    return { completedMatch: {}, newMatch: { id: newMatchId } };
  }

  return {
    client,
    deliveryCalls,
    histories,
    get currentRecovery() {
      return currentRecovery;
    },
    get transitionCalls() {
      return transitionCalls;
    },
    recordDelivery,
    recoverDemoMatch: async () => currentRecovery,
    transitionDemoMatch,
  };
}

async function startWith(recovery, histories, overrides = {}) {
  const runtime = createRuntime(recovery, histories);
  stopSimulator = await startDemoSimulator(recovery, {
    ...runtime,
    tickIntervalMs: 10,
    random: () => 0.5,
    logger: { error: jest.fn() },
    ...overrides,
  });
  return runtime;
}

afterEach(() => {
  stopSimulator?.();
  stopSimulator = null;
  jest.useRealTimers();
});

describe("demo simulator state reconstruction", () => {
  it("starts a new match with the first two roster-ordered batters", async () => {
    jest.useFakeTimers();
    const { recovery } = createRecovery();
    const runtime = await startWith(recovery, []);

    await jest.advanceTimersByTimeAsync(10);

    const call = runtime.deliveryCalls[0];
    const persistedBall = runtime.histories.get(recovery.match.id)[0];
    expect(call.delivery.strikerPlayerId).toBe(eligibleBatters.india[0].id);
    expect(call.delivery.nonStrikerPlayerId).toBe(eligibleBatters.india[1].id);
    expect(call.delivery.bowlerPlayerId).toBe(eligibleBowlers.australia[0].id);
    expect(persistedBall).toMatchObject({
      strikerPlayerId: eligibleBatters.india[0].id,
      nonStrikerPlayerId: eligibleBatters.india[1].id,
    });
  });

  it("starts Australia's innings with batting positions one and two in order", async () => {
    jest.useFakeTimers();
    const firstOutcomes = Array.from({ length: 120 }, () => ({
      deliveryKind: "legal",
    }));
    const { recovery } = createRecovery({
      firstOutcomes,
      firstStatus: "completed",
    });
    const runtime = await startWith(recovery, buildBalls(recovery.innings[0]));

    await jest.advanceTimersByTimeAsync(10);

    const firstDelivery = runtime.deliveryCalls[0].delivery;
    const persistedBall = runtime.histories.get(recovery.match.id)[120];
    expect(firstDelivery.strikerPlayerId).toBe(eligibleBatters.australia[0].id);
    expect(firstDelivery.nonStrikerPlayerId).toBe(eligibleBatters.australia[1].id);
    expect(persistedBall).toMatchObject({
      strikerPlayerId: eligibleBatters.australia[0].id,
      nonStrikerPlayerId: eligibleBatters.australia[1].id,
    });
  });

  it("reconstructs legal odd-run strike rotation", async () => {
    jest.useFakeTimers();
    const { recovery, histories } = createRecovery({
      firstOutcomes: [{ deliveryKind: "legal", batterRuns: 1 }],
    });
    const runtime = await startWith(recovery, histories);

    await jest.advanceTimersByTimeAsync(10);

    expect(runtime.deliveryCalls[0].delivery).toMatchObject({
      strikerPlayerId: eligibleBatters.india[1].id,
      nonStrikerPlayerId: eligibleBatters.india[0].id,
    });
  });

  it("reconstructs wides and no-ball strike behavior", async () => {
    jest.useFakeTimers();
    const { recovery, histories } = createRecovery({
      firstOutcomes: [
        { deliveryKind: "wide", extraRuns: 1 },
        { deliveryKind: "no_ball", batterRuns: 1, extraRuns: 1 },
      ],
    });
    const runtime = await startWith(recovery, histories);

    await jest.advanceTimersByTimeAsync(10);

    expect(runtime.deliveryCalls[0].delivery).toMatchObject({
      strikerPlayerId: eligibleBatters.india[1].id,
      nonStrikerPlayerId: eligibleBatters.india[0].id,
      bowlerPlayerId: eligibleBowlers.australia[0].id,
    });
  });

  it("replaces a dismissed striker and never reuses that batter", async () => {
    jest.useFakeTimers();
    const { recovery, histories } = createRecovery({
      firstOutcomes: [{ deliveryKind: "legal", wickets: 1 }],
    });
    const runtime = await startWith(recovery, histories);

    await jest.advanceTimersByTimeAsync(10);

    expect(runtime.deliveryCalls[0].delivery).toMatchObject({
      strikerPlayerId: eligibleBatters.india[2].id,
      nonStrikerPlayerId: eligibleBatters.india[1].id,
    });
    expect(runtime.deliveryCalls[0].delivery.strikerPlayerId).not.toBe(
      eligibleBatters.india[0].id,
    );
  });

  it("brings specialist bowlers into the batting order at their fixed position", async () => {
    jest.useFakeTimers();
    const { recovery, histories } = createRecovery({
      firstOutcomes: Array.from({ length: 7 }, () => ({
        deliveryKind: "legal",
        wickets: 1,
      })),
    });
    const runtime = await startWith(recovery, histories);

    await jest.advanceTimersByTimeAsync(10);

    expect(runtime.deliveryCalls[0].delivery.strikerPlayerId).toBe(
      eligibleBatters.india[8].id,
    );
    expect(DEMO_PLAYERS.find(
      ({ seedKey }) => seedKey === "india_jasprit_bumrah",
    ).role).toBe("bowler");
  });

  it("rotates strike and bowler at an over boundary", async () => {
    jest.useFakeTimers();
    const { recovery, histories } = createRecovery({
      firstOutcomes: Array.from({ length: 6 }, () => ({
        deliveryKind: "legal",
      })),
    });
    const runtime = await startWith(recovery, histories);

    await jest.advanceTimersByTimeAsync(10);

    expect(runtime.deliveryCalls[0].delivery).toMatchObject({
      strikerPlayerId: eligibleBatters.india[1].id,
      nonStrikerPlayerId: eligibleBatters.india[0].id,
      bowlerPlayerId: eligibleBowlers.australia[1].id,
    });
  });

  it("continues the same deterministic bowler within an over after restart", async () => {
    jest.useFakeTimers();
    const { recovery, histories } = createRecovery({
      firstOutcomes: [
        { deliveryKind: "legal" },
        { deliveryKind: "wide", extraRuns: 1 },
        { deliveryKind: "no_ball", extraRuns: 1 },
      ],
    });
    const runtime = await startWith(recovery, histories);

    await jest.advanceTimersByTimeAsync(10);

    expect(runtime.deliveryCalls[0].delivery.bowlerPlayerId).toBe(
      eligibleBowlers.australia[0].id,
    );
  });

  it("replays a full T20 innings without assigning more than four overs per bowler", async () => {
    jest.useFakeTimers();
    const { recovery, histories } = createRecovery({
      firstOutcomes: Array.from({ length: 120 }, () => ({
        deliveryKind: "legal",
      })),
      firstStatus: "completed",
    });

    await expect(startWith(recovery, histories)).resolves.toBeDefined();
  });

  it.each([
    ["unattributed ball", { strikerPlayerId: null }],
    ["invalid bowler", { bowlerPlayerId: playerRows[0].id }],
    ["unsupported wide runs", { deliveryKind: "wide", batterRuns: 2, extraRuns: 1 }],
  ])("rejects %s instead of guessing simulator state", async (_label, overrides) => {
    const { recovery, histories } = createRecovery({
      firstOutcomes: [{ deliveryKind: "legal" }],
    });
    Object.assign(histories[0], overrides);
    const runtime = createRuntime(recovery, histories);

    await expect(
      startDemoSimulator(recovery, {
        ...runtime,
        logger: { error: jest.fn() },
      }),
    ).rejects.toThrow();
    expect(runtime.deliveryCalls).toHaveLength(0);
  });

  it("rejects a second simulator start in the same process", async () => {
    const { recovery } = createRecovery();
    const runtime = createRuntime(recovery);
    stopSimulator = await startDemoSimulator(recovery, {
      ...runtime,
      logger: { error: jest.fn() },
    });

    await expect(
      startDemoSimulator(recovery, {
        ...runtime,
        logger: { error: jest.fn() },
      }),
    ).rejects.toThrow("already running");
  });
});

describe("demo simulator scheduling and lifecycle", () => {
  it("does not overlap ticks while a delivery is pending", async () => {
    jest.useFakeTimers();
    const { recovery } = createRecovery();
    const runtime = createRuntime(recovery);
    let resolveDelivery;
    const recordDelivery = jest.fn(
      () =>
        new Promise((resolve) => {
          resolveDelivery = resolve;
        }),
    );
    stopSimulator = await startDemoSimulator(recovery, {
      ...runtime,
      recordDelivery,
      tickIntervalMs: 10,
      random: () => 0.5,
      logger: { error: jest.fn() },
    });

    await jest.advanceTimersByTimeAsync(10);
    expect(recordDelivery).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(100);
    expect(recordDelivery).toHaveBeenCalledTimes(1);

    resolveDelivery({
      ball: {
        matchSeq: 1,
        strikerPlayerId: recordDelivery.mock.calls[0][0].delivery.strikerPlayerId,
        nonStrikerPlayerId:
          recordDelivery.mock.calls[0][0].delivery.nonStrikerPlayerId,
        bowlerPlayerId: recordDelivery.mock.calls[0][0].delivery.bowlerPlayerId,
        ...recordDelivery.mock.calls[0][0].delivery,
      },
      innings: {
        id: recovery.innings[0].id,
        runs: 3,
        wickets: 0,
        legalBalls: 1,
        status: "in_progress",
      },
    });
    await Promise.resolve();
    await jest.advanceTimersByTimeAsync(10);
    expect(recordDelivery).toHaveBeenCalledTimes(2);
  });

  it("switches from the first innings to the second when the first ends", async () => {
    jest.useFakeTimers();
    const firstOutcomes = Array.from({ length: 119 }, () => ({
      deliveryKind: "legal",
    }));
    const { recovery, histories } = createRecovery({ firstOutcomes });
    const runtime = await startWith(recovery, histories);

    await jest.advanceTimersByTimeAsync(10);
    await jest.advanceTimersByTimeAsync(10);

    expect(runtime.deliveryCalls).toHaveLength(2);
    expect(runtime.deliveryCalls[0].inningsId).toBe(recovery.innings[0].id);
    expect(runtime.deliveryCalls[1].inningsId).toBe(recovery.innings[1].id);
  });

  it("ends at the tenth wicket without trying to select a twelfth batter", async () => {
    jest.useFakeTimers();
    const { recovery, histories } = createRecovery({
      firstOutcomes: Array.from({ length: 9 }, () => ({
        deliveryKind: "legal",
        wickets: 1,
      })),
    });
    const randomValues = [0.5, 0.01, 0.5, 0.5, 0.5, 0.5];
    const runtime = await startWith(recovery, histories, {
      random: () => randomValues.shift() ?? 0.5,
    });

    await jest.advanceTimersByTimeAsync(10);
    await jest.advanceTimersByTimeAsync(10);

    expect(runtime.deliveryCalls[0].delivery).toMatchObject({
      wickets: 1,
      strikerPlayerId: eligibleBatters.india[10].id,
    });
    expect(runtime.deliveryCalls[1].inningsId).toBe(recovery.innings[1].id);
    expect(runtime.deliveryCalls[1].delivery).toMatchObject({
      strikerPlayerId: eligibleBatters.australia[0].id,
      nonStrikerPlayerId: eligibleBatters.australia[1].id,
    });
  });

  it("transitions once after the chase and continues on the new match", async () => {
    jest.useFakeTimers();
    const firstOutcomes = Array.from({ length: 120 }, () => ({
      deliveryKind: "legal",
    }));
    const { recovery, histories } = createRecovery({
      firstOutcomes,
      firstStatus: "completed",
    });
    const runtime = await startWith(recovery, histories);

    await jest.advanceTimersByTimeAsync(10);
    await jest.advanceTimersByTimeAsync(10);

    expect(runtime.transitionCalls).toBe(1);
    expect(runtime.deliveryCalls).toHaveLength(2);
    expect(runtime.deliveryCalls[0].inningsId).toBe(recovery.innings[1].id);
    expect(runtime.deliveryCalls[1].matchId).toBe("match-2");
  });

  it("stops and logs after delivery failure without retrying", async () => {
    jest.useFakeTimers();
    const { recovery } = createRecovery();
    const runtime = createRuntime(recovery);
    const error = new Error("uncertain delivery result");
    const logger = { error: jest.fn() };
    const recordDelivery = jest.fn().mockRejectedValue(error);
    stopSimulator = await startDemoSimulator(recovery, {
      ...runtime,
      recordDelivery,
      tickIntervalMs: 10,
      logger,
    });

    await jest.advanceTimersByTimeAsync(10);
    await jest.advanceTimersByTimeAsync(100);

    expect(recordDelivery).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      "Demo simulator stopped after an error:",
      error,
    );
  });

  it("retries transient database errors with backoff, re-recovers state, and resumes", async () => {
    jest.useFakeTimers();
    const { recovery } = createRecovery();
    const runtime = createRuntime(recovery);
    const recoverDemoMatch = jest.fn(async () => runtime.currentRecovery);
    const transientError = Object.assign(new Error("connection reset"), {
      code: "P1017",
    });
    const recordDelivery = jest
      .fn()
      .mockRejectedValueOnce(transientError)
      .mockImplementation((input) => runtime.recordDelivery(input));
    const logger = { error: jest.fn(), warn: jest.fn() };

    stopSimulator = await startDemoSimulator(recovery, {
      ...runtime,
      recordDelivery,
      recoverDemoMatch,
      tickIntervalMs: 10,
      transientBackoffBaseMs: 25,
      transientBackoffMaxMs: 100,
      random: () => 0.5,
      logger,
    });

    await jest.advanceTimersByTimeAsync(10);
    expect(recordDelivery).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.error).not.toHaveBeenCalled();

    // Still waiting for backoff delay.
    await jest.advanceTimersByTimeAsync(10);
    expect(recordDelivery).toHaveBeenCalledTimes(1);

    // Backoff fires: recovers state and succeeds without duplicating ball seq 1.
    await jest.advanceTimersByTimeAsync(15);
    expect(recoverDemoMatch).toHaveBeenCalledTimes(1);
    expect(recordDelivery).toHaveBeenCalledTimes(2);
    expect(runtime.histories.get(recovery.match.id)).toHaveLength(1);
    expect(runtime.histories.get(recovery.match.id)[0].matchSeq).toBe(1n);
  });

  it("defaults simulator delivery cadence to 2000ms", async () => {
    jest.useFakeTimers();
    expect(DEFAULT_TICK_INTERVAL_MS).toBe(2_000);
    const { recovery } = createRecovery();
    const runtime = createRuntime(recovery);
    stopSimulator = await startDemoSimulator(recovery, {
      ...runtime,
      random: () => 0.5,
      logger: { error: jest.fn(), warn: jest.fn() },
    });

    await jest.advanceTimersByTimeAsync(1_900);
    expect(runtime.deliveryCalls).toHaveLength(0);

    await jest.advanceTimersByTimeAsync(100);
    expect(runtime.deliveryCalls).toHaveLength(1);
  });

  it("validates SIMULATOR_TICK_INTERVAL_MS strictly between 500ms and 3000ms", () => {
    expect(MIN_TICK_INTERVAL_MS).toBe(500);
    expect(MAX_TICK_INTERVAL_MS).toBe(3_000);
    expect(resolveConfiguredTickIntervalMs(undefined)).toBe(2_000);
    expect(resolveConfiguredTickIntervalMs("")).toBe(2_000);
    expect(resolveConfiguredTickIntervalMs("500")).toBe(500);
    expect(resolveConfiguredTickIntervalMs("2000")).toBe(2_000);
    expect(resolveConfiguredTickIntervalMs("3000")).toBe(3_000);

    for (const invalid of ["0", "-100", "499", "3001", "1500.5", "abc", 0, -1, 499, 3001]) {
      expect(() => resolveConfiguredTickIntervalMs(invalid)).toThrow(
        "SIMULATOR_TICK_INTERVAL_MS",
      );
    }
  });
});
