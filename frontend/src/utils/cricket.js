const DELIVERY_KINDS = new Set(["legal", "wide", "no_ball"]);

function assertNonNegativeSafeInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative safe integer`);
  }
}

/**
 * Format a legal-ball count as conventional cricket overs notation (e.g. 14 -> "2.2").
 * @param {number} legalBalls
 * @returns {string}
 */
export function formatOvers(legalBalls) {
  assertNonNegativeSafeInteger(legalBalls, "legalBalls");
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
}

/**
 * Compute run rate rounded to two decimal places, or null when no legal ball has been bowled.
 * @param {number} runs
 * @param {number} legalBalls
 * @returns {string | null}
 */
export function formatRunRate(runs, legalBalls) {
  assertNonNegativeSafeInteger(runs, "runs");
  assertNonNegativeSafeInteger(legalBalls, "legalBalls");
  if (legalBalls === 0) {
    return null;
  }
  return ((runs * 6) / legalBalls).toFixed(2);
}

/**
 * Derive one-based over number and ball position within the over from prior legal balls.
 * Legal deliveries increment ballInOver to 1..6; wides and no-balls stay at 0..5.
 * @param {number} priorLegalBalls
 * @param {"legal" | "wide" | "no_ball"} deliveryKind
 * @returns {{ overNo: number, ballInOver: number }}
 */
export function deriveOverPosition(priorLegalBalls, deliveryKind) {
  assertNonNegativeSafeInteger(priorLegalBalls, "priorLegalBalls");
  if (!DELIVERY_KINDS.has(deliveryKind)) {
    throw new TypeError(`Unsupported deliveryKind: ${deliveryKind}`);
  }
  const overNo = Math.floor(priorLegalBalls / 6) + 1;
  const ballInOver =
    deliveryKind === "legal" ? (priorLegalBalls % 6) + 1 : priorLegalBalls % 6;
  return { overNo, ballInOver };
}

function getTeamLabel(inning) {
  if (typeof inning.battingTeam === "string" && inning.battingTeam.trim().length > 0) {
    return inning.battingTeam.trim();
  }
  if (inning.battingSide === "side_a" || inning.battingSide === "side_b") {
    return inning.battingSide;
  }
  return "Batting side";
}

function isValidInningsTotals(inning) {
  return (
    inning !== null &&
    typeof inning === "object" &&
    Number.isSafeInteger(inning.runs) &&
    inning.runs >= 0 &&
    Number.isSafeInteger(inning.wickets) &&
    inning.wickets >= 0 &&
    inning.wickets <= 10
  );
}

/**
 * Derive a match result strictly from persisted innings projections.
 * @param {Array<{ inningsNo: number, status: string, runs: number, wickets: number, battingTeam?: string, battingSide?: string }>} innings
 * @returns {{ status: "completed" | "tied" | "in_progress" | "unavailable", winnerTeam: string | null, margin: number | null, marginUnit: "runs" | "wickets" | null, summary: string }}
 */
export function computeMatchResult(innings) {
  const unavailable = {
    status: "unavailable",
    winnerTeam: null,
    margin: null,
    marginUnit: null,
    summary: "Result unavailable",
  };
  if (!Array.isArray(innings) || innings.length < 2) {
    return unavailable;
  }

  const first = innings.find((inning) => inning?.inningsNo === 1);
  const second = innings.find((inning) => inning?.inningsNo === 2);
  if (!isValidInningsTotals(first) || !isValidInningsTotals(second)) {
    return unavailable;
  }

  if (first.status !== "completed" || second.status !== "completed") {
    return {
      status: "in_progress",
      winnerTeam: null,
      margin: null,
      marginUnit: null,
      summary: "Match in progress",
    };
  }

  const firstTeam = getTeamLabel(first);
  const secondTeam = getTeamLabel(second);

  if (second.runs > first.runs) {
    const wicketsRemaining = 10 - second.wickets;
    return {
      status: "completed",
      winnerTeam: secondTeam,
      margin: wicketsRemaining,
      marginUnit: "wickets",
      summary: `${secondTeam} won by ${wicketsRemaining} wicket${wicketsRemaining === 1 ? "" : "s"}`,
    };
  }

  if (first.runs > second.runs) {
    const runMargin = first.runs - second.runs;
    return {
      status: "completed",
      winnerTeam: firstTeam,
      margin: runMargin,
      marginUnit: "runs",
      summary: `${firstTeam} won by ${runMargin} run${runMargin === 1 ? "" : "s"}`,
    };
  }

  return {
    status: "tied",
    winnerTeam: null,
    margin: 0,
    marginUnit: null,
    summary: "Match tied",
  };
}

/**
 * Compute a concise badge descriptor for a single persisted delivery.
 *
 * Precedence:
 * 1. Wickets (`wickets > 0`) — always preserves wicket indicator alongside any extra/run marker.
 * 2. Illegal deliveries (`wide`, `no_ball`) — never displayed as a normal legal delivery or boundary.
 * 3. Legal boundaries (`batterRuns === 4` or `6`).
 * 4. Legal deliveries with extras (`extraRuns > 0`).
 * 5. Regular legal runs (`batterRuns > 0`).
 * 6. Dot ball (`legal`, 0 batter runs, 0 extras, 0 wickets).
 *
 * @param {{ deliveryKind: "legal" | "wide" | "no_ball", batterRuns: number, extraRuns: number, wickets: number }} ball
 * @returns {{ label: string, tone: "wicket" | "boundary" | "extra" | "run" | "dot", ariaLabel: string }}
 */
export function deliveryBadge(ball) {
  if (!ball || typeof ball !== "object" || Array.isArray(ball)) {
    throw new TypeError("ball must be an object");
  }
  const { deliveryKind, batterRuns, extraRuns, wickets } = ball;
  if (!DELIVERY_KINDS.has(deliveryKind)) {
    throw new TypeError(`Unsupported deliveryKind: ${deliveryKind}`);
  }
  assertNonNegativeSafeInteger(batterRuns, "batterRuns");
  assertNonNegativeSafeInteger(extraRuns, "extraRuns");
  assertNonNegativeSafeInteger(wickets, "wickets");

  const totalRuns = batterRuns + extraRuns;
  const extraTag =
    deliveryKind === "wide"
      ? "WD"
      : deliveryKind === "no_ball"
        ? "NB"
        : null;
  const wicketWord = wickets === 1 ? "wicket" : `${wickets} wickets`;

  if (wickets > 0) {
    if (extraTag) {
      const label =
        batterRuns > 0 ? `${extraTag}+${batterRuns}+W` : `${extraTag}+W`;
      return {
        label,
        tone: "wicket",
        ariaLabel: `${deliveryKind.replace("_", " ")}, ${totalRuns} run${totalRuns === 1 ? "" : "s"}, ${wicketWord}`,
      };
    }
    if (extraRuns > 0) {
      const label = batterRuns > 0 ? `${totalRuns}+W` : `${extraRuns}E+W`;
      return {
        label,
        tone: "wicket",
        ariaLabel: `${totalRuns} run${totalRuns === 1 ? "" : "s"} including extras, ${wicketWord}`,
      };
    }
    return {
      label: batterRuns > 0 ? `${batterRuns}+W` : "W",
      tone: "wicket",
      ariaLabel:
        batterRuns > 0
          ? `${batterRuns} run${batterRuns === 1 ? "" : "s"}, ${wicketWord}`
          : `Wicket`,
    };
  }

  if (deliveryKind === "wide") {
    const label = extraRuns > 1 || batterRuns > 0 ? `${totalRuns}WD` : "WD";
    return {
      label,
      tone: "extra",
      ariaLabel: `Wide, ${totalRuns} run${totalRuns === 1 ? "" : "s"}`,
    };
  }

  if (deliveryKind === "no_ball") {
    let label = "NB";
    if (batterRuns > 0) {
      label = `NB+${batterRuns}`;
    } else if (extraRuns > 1) {
      label = `${extraRuns}NB`;
    }
    return {
      label,
      tone: "extra",
      ariaLabel:
        batterRuns > 0
          ? `No ball, ${batterRuns} batter run${batterRuns === 1 ? "" : "s"}, ${totalRuns} total runs`
          : `No ball, ${totalRuns} run${totalRuns === 1 ? "" : "s"}`,
    };
  }

  if (batterRuns === 4 || batterRuns === 6) {
    return {
      label: extraRuns > 0 ? `${batterRuns}+${extraRuns}E` : String(batterRuns),
      tone: "boundary",
      ariaLabel:
        extraRuns > 0
          ? `${batterRuns} runs plus ${extraRuns} extra${extraRuns === 1 ? "" : "s"}`
          : batterRuns === 4
            ? "Four runs"
            : "Six runs",
    };
  }

  if (extraRuns > 0) {
    return {
      label: batterRuns > 0 ? String(totalRuns) : `${extraRuns}E`,
      tone: "extra",
      ariaLabel:
        batterRuns > 0
          ? `${totalRuns} runs including ${extraRuns} extra${extraRuns === 1 ? "" : "s"}`
          : `${extraRuns} extra run${extraRuns === 1 ? "" : "s"}`,
    };
  }

  if (batterRuns > 0) {
    return {
      label: String(batterRuns),
      tone: "run",
      ariaLabel: `${batterRuns} run${batterRuns === 1 ? "" : "s"}`,
    };
  }

  return {
    label: "•",
    tone: "dot",
    ariaLabel: "Dot ball",
  };
}
