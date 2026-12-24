//the scoring engine
//takes the current innings score and a delivery and returns the updated innings score

const DELIVERY_KINDS = new Set(["legal", "wide", "no_ball"]);

function assertObject(value, name) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError(`${name} must be an object`);
  }
}

function assertNonNegativeInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${name} must be a non-negative integer`);
  }
}

export function calculateInningsScore(currentInnings, delivery) {
  assertObject(currentInnings, "currentInnings");
  assertObject(delivery, "delivery");

  assertNonNegativeInteger(currentInnings.runs, "currentInnings.runs");
  assertNonNegativeInteger(currentInnings.wickets, "currentInnings.wickets");
  assertNonNegativeInteger(
    currentInnings.legalBalls,
    "currentInnings.legalBalls",
  );
  assertNonNegativeInteger(delivery.batterRuns, "delivery.batterRuns");
  assertNonNegativeInteger(delivery.extraRuns, "delivery.extraRuns");
  assertNonNegativeInteger(delivery.wickets, "delivery.wickets");

  if (!DELIVERY_KINDS.has(delivery.deliveryKind)) {
    throw new TypeError("delivery.deliveryKind is unsupported");
  }

  const runs = currentInnings.runs + delivery.batterRuns + delivery.extraRuns;
  const wickets = currentInnings.wickets + delivery.wickets;
  const legalBalls =
    currentInnings.legalBalls + (delivery.deliveryKind === "legal" ? 1 : 0);

  return {
    runs,
    wickets,
    legalBalls,
    overs: `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`,
    runRate: legalBalls === 0 ? null : (runs * 6) / legalBalls,
  };
}
