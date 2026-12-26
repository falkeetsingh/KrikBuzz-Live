export const PREDICTION_BUCKETS = Object.freeze(["0-5", "6-10", "11+"]);

const BUCKET_INDEX = new Map(
  PREDICTION_BUCKETS.map((bucket, index) => [bucket, index]),
);
const DELIVERY_KINDS = new Set(["legal", "wide", "no_ball"]);

export function bucketForRuns(runs) {
  if (!Number.isSafeInteger(runs) || runs < 0) {
    throw new TypeError("runs must be a non-negative safe integer");
  }

  if (runs <= 5) {
    return "0-5";
  }
  if (runs <= 10) {
    return "6-10";
  }
  return "11+";
}

export function scorePrediction(predictedBucket, actualRuns) {
  const predictedIndex = BUCKET_INDEX.get(predictedBucket);
  if (predictedIndex === undefined) {
    throw new TypeError("predictedBucket is unsupported");
  }

  const actualIndex = BUCKET_INDEX.get(bucketForRuns(actualRuns));
  const distance = Math.abs(predictedIndex - actualIndex);
  if (distance === 0) {
    return 10;
  }
  return distance === 1 ? 3 : 0;
}

export function overNumberForLegalBalls(priorLegalBalls) {
  if (!Number.isSafeInteger(priorLegalBalls) || priorLegalBalls < 0) {
    throw new TypeError("priorLegalBalls must be a non-negative safe integer");
  }

  return Math.floor(priorLegalBalls / 6) + 1;
}

export function inspectOverHistory(deliveries) {
  let legalBalls = 0;
  let lastStartedOver = 0;

  for (const delivery of deliveries) {
    const overNo = overNumberForLegalBalls(legalBalls);
    lastStartedOver = Math.max(lastStartedOver, overNo);

    if (delivery.deliveryKind === "legal") {
      legalBalls += 1;
    } else if (!DELIVERY_KINDS.has(delivery.deliveryKind)) {
      throw new TypeError("deliveryKind is unsupported");
    }
  }

  return {
    legalBalls,
    lastStartedOver,
    nextUnstartedOver: lastStartedOver + 1,
  };
}

export function runsForOver(deliveries, targetOverNo) {
  if (!Number.isInteger(targetOverNo) || targetOverNo < 1) {
    throw new TypeError("targetOverNo must be a positive integer");
  }

  let legalBalls = 0;
  let runs = 0;
  for (const delivery of deliveries) {
    const overNo = overNumberForLegalBalls(legalBalls);
    if (overNo === targetOverNo) {
      runs += delivery.batterRuns + delivery.extraRuns;
    }

    if (delivery.deliveryKind === "legal") {
      legalBalls += 1;
    } else if (!DELIVERY_KINDS.has(delivery.deliveryKind)) {
      throw new TypeError("deliveryKind is unsupported");
    }
  }

  return runs;
}
