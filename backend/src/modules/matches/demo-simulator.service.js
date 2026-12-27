import prisma from "../../config/database.js";
import { DEMO_PLAYERS } from "../../../prisma/seed.js";
import { recordDelivery } from "./delivery.service.js";
import { recoverDemoMatch } from "./demo-recovery.service.js";
import { transitionDemoMatch } from "./demo-match.service.js";

export const DEFAULT_TICK_INTERVAL_MS = 2_000;
export const MIN_TICK_INTERVAL_MS = 500;
export const MAX_TICK_INTERVAL_MS = 3_000;
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/;

export function resolveConfiguredTickIntervalMs(
  rawValue = process.env.SIMULATOR_TICK_INTERVAL_MS,
) {
  if (rawValue === undefined || rawValue === "") {
    return DEFAULT_TICK_INTERVAL_MS;
  }

  let parsed;
  if (typeof rawValue === "number") {
    parsed = rawValue;
  } else if (
    typeof rawValue === "string" &&
    POSITIVE_INT_PATTERN.test(rawValue.trim())
  ) {
    parsed = Number(rawValue.trim());
  } else {
    throw createError(
      `SIMULATOR_TICK_INTERVAL_MS must be an integer between ${MIN_TICK_INTERVAL_MS} and ${MAX_TICK_INTERVAL_MS} ms`,
    );
  }

  if (
    !Number.isInteger(parsed) ||
    parsed < MIN_TICK_INTERVAL_MS ||
    parsed > MAX_TICK_INTERVAL_MS
  ) {
    throw createError(
      `SIMULATOR_TICK_INTERVAL_MS must be an integer between ${MIN_TICK_INTERVAL_MS} and ${MAX_TICK_INTERVAL_MS} ms`,
    );
  }

  return parsed;
}
const DEFAULT_TRANSIENT_BACKOFF_BASE_MS = 1_000;
const DEFAULT_TRANSIENT_BACKOFF_MAX_MS = 15_000;
const MAX_OVERS = 20;
const MAX_WICKETS = 10;
const MAX_OVERS_PER_BOWLER = 4;
const BOWLER_ROLES = new Set(["bowler", "all_rounder"]);
const TRANSIENT_ERROR_CODES = new Set([
  "P1001",
  "P1002",
  "P1008",
  "P1017",
  "P2024",
  "P2028",
  "P2034",
  "08000",
  "08003",
  "08006",
  "40001",
  "40P01",
  "53300",
  "57P01",
  "57P02",
  "57P03",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
]);

export function isTransientSimulatorError(error) {
  if (!error) {
    return false;
  }
  if (error.transient === true) {
    return true;
  }
  const code = error.code ?? error.cause?.code;
  if (typeof code === "string" && TRANSIENT_ERROR_CODES.has(code)) {
    return true;
  }
  const metaCode = error.meta?.code;
  return typeof metaCode === "string" && TRANSIENT_ERROR_CODES.has(metaCode);
}

let activeSimulator = null;

function createError(message) {
  return new Error(message);
}

function supportedTeamName(name) {
  if (typeof name !== "string") {
    return null;
  }

  const team = name.trim().toLowerCase();
  return team === "india" || team === "australia" ? team : null;
}

function getInningsTeams(match, innings) {
  const sideA = supportedTeamName(match.sideAName);
  const sideB = supportedTeamName(match.sideBName);
  if (!sideA || !sideB || sideA === sideB) {
    throw createError("Demo match has unsupported or duplicate team names");
  }

  if (innings.battingSide === "side_a") {
    return { battingTeam: sideA, bowlingTeam: sideB };
  }
  if (innings.battingSide === "side_b") {
    return { battingTeam: sideB, bowlingTeam: sideA };
  }
  throw createError(`Unsupported batting side: ${innings.battingSide}`);
}

async function loadRoster(client) {
  const seededPlayers = await client.player.findMany({
    where: { seedKey: { in: DEMO_PLAYERS.map(({ seedKey }) => seedKey) } },
    select: {
      id: true,
      seedKey: true,
      team: true,
      role: true,
      battingOrder: true,
    },
  });
  const playersBySeedKey = new Map(
    seededPlayers.map((player) => [player.seedKey, player]),
  );

  if (seededPlayers.length !== DEMO_PLAYERS.length) {
    throw createError(
      `Expected ${DEMO_PLAYERS.length} seeded demo players; found ${seededPlayers.length}`,
    );
  }

  return DEMO_PLAYERS.map((expected) => {
    const player = playersBySeedKey.get(expected.seedKey);
    if (
      !player ||
      player.team !== expected.team ||
      player.role !== expected.role ||
      player.battingOrder !== expected.battingOrder ||
      typeof player.id !== "string"
    ) {
      throw createError(`Seeded player is missing or inconsistent: ${expected.seedKey}`);
    }
    return { ...expected, id: player.id, battingOrder: player.battingOrder };
  });
}

function createInningsState(match, innings, roster, targetRuns) {
  const { battingTeam, bowlingTeam } = getInningsTeams(match, innings);
  const battingOrder = roster
    .filter((player) => player.team === battingTeam)
    .sort((left, right) => left.battingOrder - right.battingOrder);
  const bowlers = roster.filter(
    (player) =>
      player.team === bowlingTeam && BOWLER_ROLES.has(player.role),
  );

  if (
    battingOrder.length !== 11 ||
    battingOrder.some((player, index) => player.battingOrder !== index + 1)
  ) {
    throw createError(
      `Invalid persisted batting order for innings ${innings.inningsNo}`,
    );
  }
  if (bowlers.length < Math.ceil(MAX_OVERS / MAX_OVERS_PER_BOWLER)) {
    throw createError(
      `Not enough eligible bowlers for innings ${innings.inningsNo} under the four-over limit`,
    );
  }

  return {
    innings,
    inningsNo: innings.inningsNo,
    targetRuns,
    battingOrder,
    bowlers,
    nextBatterIndex: 2,
    usedBatters: new Set([battingOrder[0].id, battingOrder[1].id]),
    dismissedBatters: new Set(),
    strikerPlayerId: battingOrder[0].id,
    nonStrikerPlayerId: battingOrder[1].id,
    runs: 0,
    wickets: 0,
    legalBalls: 0,
    bowlerOvers: new Map(),
    ended: false,
  };
}

function expectedBowlerForOver(state, overNo) {
  const bowler = state.bowlers[overNo % state.bowlers.length];
  const overs = state.bowlerOvers.get(bowler.id) ?? 0;
  if (overs >= MAX_OVERS_PER_BOWLER) {
    throw createError(`Bowler exceeded the four-over limit: ${bowler.seedKey}`);
  }
  return bowler.id;
}

function validateDeliveryShape(ball) {
  const { deliveryKind, batterRuns, extraRuns, wickets } = ball;
  if (
    !Number.isInteger(batterRuns) ||
    batterRuns < 0 ||
    batterRuns > 6 ||
    !Number.isInteger(extraRuns) ||
    extraRuns < 0 ||
    !Number.isInteger(wickets) ||
    wickets < 0
  ) {
    throw createError("Persisted demo ball has invalid delivery values");
  }

  if (
    deliveryKind === "wide" &&
    (batterRuns !== 0 || extraRuns !== 1 || wickets !== 0)
  ) {
    throw createError("Persisted wide violates the simulator delivery rules");
  }
  if (
    deliveryKind === "no_ball" &&
    (extraRuns !== 1 || wickets !== 0)
  ) {
    throw createError("Persisted no-ball violates the simulator delivery rules");
  }
  if (
    deliveryKind === "legal" &&
    (extraRuns !== 0 ||
      wickets > 1 ||
      (wickets === 1 && batterRuns !== 0))
  ) {
    throw createError("Persisted legal delivery violates the simulator delivery rules");
  }
  if (!["legal", "wide", "no_ball"].includes(deliveryKind)) {
    throw createError(`Unsupported persisted delivery kind: ${deliveryKind}`);
  }
}

function nextBatter(state) {
  while (state.nextBatterIndex < state.battingOrder.length) {
    const candidate = state.battingOrder[state.nextBatterIndex];
    state.nextBatterIndex += 1;
    if (!state.usedBatters.has(candidate.id)) {
      state.usedBatters.add(candidate.id);
      return candidate.id;
    }
  }
  throw createError(`No unused batter remains for innings ${state.inningsNo}`);
}

function applyPersistedBall(state, ball) {
  if (state.ended) {
    throw createError(`Persisted delivery follows the end of innings ${state.inningsNo}`);
  }
  if (
    typeof ball.strikerPlayerId !== "string" ||
    typeof ball.nonStrikerPlayerId !== "string" ||
    typeof ball.bowlerPlayerId !== "string"
  ) {
    throw createError("Persisted demo ball is missing player attribution");
  }
  if (
    ball.strikerPlayerId !== state.strikerPlayerId ||
    ball.nonStrikerPlayerId !== state.nonStrikerPlayerId
  ) {
    throw createError("Persisted batting pair does not match reconstructed state");
  }

  const overNo = Math.floor(state.legalBalls / 6);
  const expectedBowler = expectedBowlerForOver(state, overNo);
  if (ball.bowlerPlayerId !== expectedBowler) {
    throw createError("Persisted bowler does not match deterministic over assignment");
  }
  validateDeliveryShape(ball);

  const previousLegalBalls = state.legalBalls;
  const updatedRuns = state.runs + ball.batterRuns + ball.extraRuns;
  const updatedWickets = state.wickets + ball.wickets;
  const updatedLegalBalls =
    state.legalBalls + (ball.deliveryKind === "legal" ? 1 : 0);
  const completedByRules =
    updatedWickets >= MAX_WICKETS ||
    updatedLegalBalls >= MAX_OVERS * 6 ||
    (state.targetRuns !== null && updatedRuns > state.targetRuns);

  state.runs = updatedRuns;
  state.wickets = updatedWickets;
  state.legalBalls = updatedLegalBalls;
  if (ball.wickets === 1) {
    state.dismissedBatters.add(state.strikerPlayerId);
    if (!completedByRules) {
      state.strikerPlayerId = nextBatter(state);
    }
  } else if (!completedByRules && ball.batterRuns % 2 === 1) {
    [state.strikerPlayerId, state.nonStrikerPlayerId] = [
      state.nonStrikerPlayerId,
      state.strikerPlayerId,
    ];
  }

  if (
    !completedByRules &&
    state.legalBalls > previousLegalBalls &&
    state.legalBalls % 6 === 0
  ) {
    [state.strikerPlayerId, state.nonStrikerPlayerId] = [
      state.nonStrikerPlayerId,
      state.strikerPlayerId,
    ];
    const completedOver = state.legalBalls / 6 - 1;
    const bowlerId = expectedBowlerForOver(state, completedOver);
    state.bowlerOvers.set(bowlerId, (state.bowlerOvers.get(bowlerId) ?? 0) + 1);
  } else if (
    completedByRules &&
    state.legalBalls > previousLegalBalls &&
    state.legalBalls % 6 === 0
  ) {
    const completedOver = state.legalBalls / 6 - 1;
    const bowlerId = expectedBowlerForOver(state, completedOver);
    state.bowlerOvers.set(bowlerId, (state.bowlerOvers.get(bowlerId) ?? 0) + 1);
  }

  state.ended = completedByRules;
}

function assertInningsProjection(state, innings) {
  if (
    state.runs !== innings.runs ||
    state.wickets !== innings.wickets ||
    state.legalBalls !== innings.legalBalls ||
    state.ended !== (innings.status === "completed")
  ) {
    throw createError(
      `Innings ${innings.inningsNo} history disagrees with its persisted projection`,
    );
  }
}

async function reconstructMatch(recovery, roster, client) {
  if (
    recovery?.state !== "active" ||
    !recovery.match ||
    recovery.match.status !== "live" ||
    !Array.isArray(recovery.innings) ||
    recovery.innings.length !== 2 ||
    !recovery.currentInnings
  ) {
    throw createError("Simulator requires a recovered active demo match");
  }

  const [firstInnings, secondInnings] = recovery.innings;
  if (
    firstInnings.inningsNo !== 1 ||
    secondInnings.inningsNo !== 2
  ) {
    throw createError("Recovered demo match must contain innings 1 and 2");
  }

  const histories = await client.ball.findMany({
    where: { matchId: recovery.match.id },
    orderBy: { matchSeq: "asc" },
    select: {
      inningsId: true,
      matchSeq: true,
      strikerPlayerId: true,
      nonStrikerPlayerId: true,
      bowlerPlayerId: true,
      deliveryKind: true,
      batterRuns: true,
      extraRuns: true,
      wickets: true,
    },
  });
  const lastBallSeq = recovery.match.lastBallSeq;
  if (
    typeof lastBallSeq !== "bigint" ||
    lastBallSeq >= BigInt(Number.MAX_SAFE_INTEGER) ||
    BigInt(histories.length) !== lastBallSeq
  ) {
    throw createError("Persisted match ball history disagrees with its sequence counter");
  }
  histories.forEach((ball, index) => {
    if (ball.matchSeq !== BigInt(index + 1)) {
      throw createError("Persisted match ball sequence is not contiguous");
    }
  });

  const ballsByInnings = new Map([
    [firstInnings.id, []],
    [secondInnings.id, []],
  ]);
  for (const ball of histories) {
    const inningsBalls = ballsByInnings.get(ball.inningsId);
    if (!inningsBalls) {
      throw createError("Persisted ball references an unknown innings");
    }
    inningsBalls.push(ball);
  }

  const firstState = createInningsState(recovery.match, firstInnings, roster, null);
  const secondState = createInningsState(
    recovery.match,
    secondInnings,
    roster,
    firstInnings.runs,
  );
  const states = new Map([
    [firstInnings.id, firstState],
    [secondInnings.id, secondState],
  ]);

  for (const innings of [firstInnings, secondInnings]) {
    const state = states.get(innings.id);
    if (innings.inningsNo === 2 && !firstState.ended && ballsByInnings.get(innings.id).length > 0) {
      throw createError("Second-innings balls exist before the first innings completed");
    }
    for (const ball of ballsByInnings.get(innings.id)) {
      applyPersistedBall(state, ball);
    }
    assertInningsProjection(state, innings);
  }

  const activeState = states.get(recovery.currentInnings.id);
  if (!activeState || activeState.ended) {
    throw createError("Recovered current innings does not match replayed state");
  }

  return { states, activeState, lastBallSeq };
}

function randomValue(random) {
  const value = random();
  if (!Number.isFinite(value) || value < 0 || value >= 1) {
    throw createError("Simulator random source must return a value in [0, 1)");
  }
  return value;
}

function randomInt(random, maxExclusive) {
  return Math.floor(randomValue(random) * maxExclusive);
}

function generateDelivery(state, random) {
  const event = randomValue(random);

  let delivery;
  if (event < 0.06) {
    delivery = {
      deliveryKind: "wide",
      batterRuns: 0,
      extraRuns: 1,
      wickets: 0,
    };
  } else if (event < 0.12) {
    delivery = {
      deliveryKind: "no_ball",
      batterRuns: randomInt(random, 7),
      extraRuns: 1,
      wickets: 0,
    };
  } else if (
    state.wickets < MAX_WICKETS &&
    (state.wickets === MAX_WICKETS - 1 ||
      state.nextBatterIndex < state.battingOrder.length) &&
    randomValue(random) < 0.035
  ) {
    delivery = {
      deliveryKind: "legal",
      batterRuns: 0,
      extraRuns: 0,
      wickets: 1,
    };
  } else {
    delivery = {
      deliveryKind: "legal",
      batterRuns: randomInt(random, 7),
      extraRuns: 0,
      wickets: 0,
    };
  }

  const overNo = Math.floor(state.legalBalls / 6);
  return {
    ...delivery,
    strikerPlayerId: state.strikerPlayerId,
    nonStrikerPlayerId: state.nonStrikerPlayerId,
    bowlerPlayerId: expectedBowlerForOver(state, overNo),
  };
}

async function reconstructForRecovery(recovery, roster, client) {
  const reconstructed = await reconstructMatch(recovery, roster, client);
  if (
    recovery.currentInnings.inningsNo !== reconstructed.activeState.inningsNo ||
    recovery.currentInnings.id !== reconstructed.activeState.innings.id
  ) {
    throw createError("Recovered current innings is inconsistent with replay");
  }
  return reconstructed;
}

export async function startDemoSimulator(recovery, dependencies = {}) {
  if (activeSimulator) {
    throw createError("Demo simulator is already running");
  }

  const runtime = {
    client: dependencies.client ?? prisma,
    recordDelivery: dependencies.recordDelivery ?? recordDelivery,
    recoverDemoMatch: dependencies.recoverDemoMatch ?? recoverDemoMatch,
    transitionDemoMatch: dependencies.transitionDemoMatch ?? transitionDemoMatch,
    random: dependencies.random ?? Math.random,
    setTimeout: dependencies.setTimeout ?? globalThis.setTimeout,
    clearTimeout: dependencies.clearTimeout ?? globalThis.clearTimeout,
    logger: dependencies.logger ?? console,
    tickIntervalMs:
      dependencies.tickIntervalMs !== undefined
        ? dependencies.tickIntervalMs
        : resolveConfiguredTickIntervalMs(),
    transientBackoffBaseMs:
      dependencies.transientBackoffBaseMs ?? DEFAULT_TRANSIENT_BACKOFF_BASE_MS,
    transientBackoffMaxMs:
      dependencies.transientBackoffMaxMs ?? DEFAULT_TRANSIENT_BACKOFF_MAX_MS,
  };
  if (
    !Number.isInteger(runtime.tickIntervalMs) ||
    runtime.tickIntervalMs < (dependencies.tickIntervalMs !== undefined ? 0 : MIN_TICK_INTERVAL_MS) ||
    runtime.tickIntervalMs > MAX_TICK_INTERVAL_MS
  ) {
    throw createError(
      `Simulator tick interval must be between ${MIN_TICK_INTERVAL_MS} and ${MAX_TICK_INTERVAL_MS} ms`,
    );
  }

  const instance = {
    stopped: false,
    running: false,
    timer: null,
    context: null,
    needsRecovery: false,
    consecutiveTransientErrors: 0,
    stop: null,
  };
  instance.stop = () => {
    if (instance.stopped) {
      return;
    }
    instance.stopped = true;
    if (instance.timer !== null) {
      runtime.clearTimeout(instance.timer);
      instance.timer = null;
    }
    if (activeSimulator === instance) {
      activeSimulator = null;
    }
  };
  activeSimulator = instance;

  const scheduleNext = (delayMs = runtime.tickIntervalMs) => {
    if (instance.stopped) {
      return;
    }
    instance.timer = runtime.setTimeout(() => {
      void runTick();
    }, delayMs);
  };

  const initialize = async (recovered) => {
    const roster = await loadRoster(runtime.client);
    const reconstructed = await reconstructForRecovery(
      recovered,
      roster,
      runtime.client,
    );
    return { recovery: recovered, roster, ...reconstructed };
  };

  const runTick = async () => {
    if (instance.stopped || instance.running) {
      return;
    }
    instance.running = true;
    let nextDelayMs = runtime.tickIntervalMs;
    try {
      if (instance.needsRecovery) {
        const recovered = await runtime.recoverDemoMatch();
        if (recovered.state === "completed") {
          await runtime.transitionDemoMatch();
          const transitioned = await runtime.recoverDemoMatch();
          instance.context = await initialize(transitioned);
        } else {
          instance.context = await initialize(recovered);
        }
        instance.needsRecovery = false;
      }

      const { recovery, activeState } = instance.context;
      const delivery = generateDelivery(activeState, runtime.random);
      const expectedMatchSeq = instance.context.lastBallSeq + 1n;
      const result = await runtime.recordDelivery({
        matchId: recovery.match.id,
        inningsId: activeState.innings.id,
        delivery,
      });

      if (
        !result?.ball ||
        !result.innings ||
        result.ball.matchSeq !== Number(expectedMatchSeq) ||
        result.ball.strikerPlayerId !== delivery.strikerPlayerId ||
        result.ball.nonStrikerPlayerId !== delivery.nonStrikerPlayerId ||
        result.ball.bowlerPlayerId !== delivery.bowlerPlayerId
      ) {
        throw createError("recordDelivery returned an inconsistent result");
      }

      applyPersistedBall(activeState, result.ball);
      instance.context.lastBallSeq = expectedMatchSeq;
      if (
        result.innings.id !== activeState.innings.id ||
        result.innings.runs !== activeState.runs ||
        result.innings.wickets !== activeState.wickets ||
        result.innings.legalBalls !== activeState.legalBalls ||
        (result.innings.status === "completed") !== activeState.ended
      ) {
        throw createError("recordDelivery score disagrees with simulator replay");
      }

      if (activeState.ended && activeState.inningsNo === 2) {
        const transition = await runtime.transitionDemoMatch();
        const recovered = await runtime.recoverDemoMatch();
        if (
          recovered.state !== "active" ||
          recovered.match.id !== transition.newMatch.id
        ) {
          throw createError("Demo match transition did not recover its new active match");
        }
        instance.context = await initialize(recovered);
      } else if (activeState.ended && activeState.inningsNo === 1) {
        const secondInnings = instance.context.recovery.innings.find(
          ({ inningsNo }) => inningsNo === 2,
        );
        const secondState = instance.context.states.get(secondInnings?.id);
        if (!secondState || secondState.ended) {
          throw createError("Second innings is not ready after first-innings completion");
        }
        secondState.targetRuns = activeState.runs;
        instance.context.activeState = secondState;
      }
      instance.consecutiveTransientErrors = 0;
    } catch (error) {
      if (isTransientSimulatorError(error)) {
        instance.consecutiveTransientErrors += 1;
        instance.needsRecovery = true;
        nextDelayMs = Math.min(
          runtime.transientBackoffMaxMs,
          runtime.transientBackoffBaseMs *
            2 ** Math.max(instance.consecutiveTransientErrors - 1, 0),
        );
        runtime.logger.warn?.(
          `Demo simulator encountered a transient error (attempt ${instance.consecutiveTransientErrors}); retrying in ${nextDelayMs}ms:`,
          error,
        );
      } else {
        runtime.logger.error("Demo simulator stopped after an error:", error);
        instance.stop();
      }
    } finally {
      instance.running = false;
      scheduleNext(nextDelayMs);
    }
  };

  try {
    instance.context = await initialize(recovery);
    scheduleNext();
    return instance.stop;
  } catch (error) {
    instance.stop();
    throw error;
  }
}
