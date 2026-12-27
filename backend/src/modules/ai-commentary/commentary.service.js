import prisma from "../../config/database.js";
import {
  createGeminiError,
  extractCandidateJson,
  requestGeminiJson,
} from "../../shared/gemini.client.js";

export const DEFAULT_COMMENTARY_BATCH_SIZE = 6;
export const DEFAULT_BATCH_MAX_OUTPUT_TOKENS = 1_024;

const DEMO_FEED_ID = "demo";
const DEFAULT_COMMENTARY_TIMEOUT_MS = 12_000;
const MAX_COMMENTARY_LENGTH = 300;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 100;
const MAX_SAFE_SEQUENCE = BigInt(Number.MAX_SAFE_INTEGER);
const NON_NEGATIVE_INT_PATTERN = /^(0|[1-9]\d*)$/;
const POSITIVE_INT_PATTERN = /^[1-9]\d*$/;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SINGLE_SYSTEM_INSTRUCTION = [
  "You are a concise cricket ball-by-ball commentator.",
  "Write exactly one short, natural sentence describing ONLY the single delivery in the JSON input.",
  "Use only the delivery kind, batter runs, extra runs, total runs, wickets, and directly supplied team or player names.",
  "Do NOT invent or assume match score, overs, target, previous balls, dismissal mode (such as caught, bowled, LBW, or run out), bye vs leg-bye breakdown, fielder names, venue, or future events.",
  "Return JSON matching the required schema: {\"commentary\": \"...\"}.",
].join(" ");
const SINGLE_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    commentary: { type: "STRING" },
  },
  required: ["commentary"],
};

const BATCH_SYSTEM_INSTRUCTION = [
  "You are a concise cricket ball-by-ball commentator.",
  "For each delivery in the input JSON array, write one independent, natural sentence (max 20 words) describing ONLY that delivery.",
  "Use only each delivery's supplied fields (deliverySeq, inningsNo, over, deliveryKind, batterRuns, extraRuns, totalRuns, wickets, team and player names).",
  "Never include field names, JSON keys, or leading deliverySeq numbers in the commentary text.",
  "Do NOT invent or assume match score, target, dismissal mode (caught/bowled/LBW/run out), bowler wicket credit, bye vs leg-bye breakdown, fielder names, other players, venue, or future events.",
  "Return JSON matching the schema with exactly one entry per input deliverySeq, preserving each exact deliverySeq.",
].join(" ");
const BATCH_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    commentaries: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          deliverySeq: { type: "INTEGER" },
          commentary: { type: "STRING" },
        },
        required: ["deliverySeq", "commentary"],
      },
    },
  },
  required: ["commentaries"],
};

function createHttpError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

function resolveTeams(match, innings) {
  if (!match || !innings) {
    return { battingTeam: null, bowlingTeam: null };
  }
  if (innings.battingSide === "side_a") {
    return { battingTeam: match.sideAName, bowlingTeam: match.sideBName };
  }
  if (innings.battingSide === "side_b") {
    return { battingTeam: match.sideBName, bowlingTeam: match.sideAName };
  }
  return { battingTeam: null, bowlingTeam: null };
}

export function buildBallCommentaryFacts(ballRow, context = null) {
  const { battingTeam, bowlingTeam } = resolveTeams(
    ballRow.match,
    ballRow.owningInnings,
  );
  const facts = {
    deliveryKind: ballRow.deliveryKind,
    batterRuns: ballRow.batterRuns,
    extraRuns: ballRow.extraRuns,
    totalRuns: ballRow.batterRuns + ballRow.extraRuns,
    wickets: ballRow.wickets,
    ...(battingTeam ? { battingTeam } : {}),
    ...(bowlingTeam ? { bowlingTeam } : {}),
    ...(ballRow.strikerPlayer?.displayName
      ? { striker: ballRow.strikerPlayer.displayName }
      : {}),
    ...(ballRow.nonStrikerPlayer?.displayName
      ? { nonStriker: ballRow.nonStrikerPlayer.displayName }
      : {}),
    ...(ballRow.bowlerPlayer?.displayName
      ? { bowler: ballRow.bowlerPlayer.displayName }
      : {}),
  };

  if (context?.includeBatchFields) {
    const seq =
      typeof ballRow.matchSeq === "bigint"
        ? Number(ballRow.matchSeq)
        : ballRow.matchSeq;
    return {
      deliverySeq: seq,
      ...(Number.isInteger(ballRow.owningInnings?.inningsNo)
        ? { inningsNo: ballRow.owningInnings.inningsNo }
        : {}),
      ...(typeof context.over === "string" && context.over.length > 0
        ? { over: context.over }
        : {}),
      ...facts,
    };
  }

  return facts;
}

const SCHEMA_LEAK_PATTERN =
  /\b(?:deliverySeq|matchSeq|commentarySeq|inningsNo|deliveryKind|batterRuns|extraRuns|totalRuns|battingTeam|bowlingTeam|nonStriker)\b|\b(?:striker|bowler|commentary|wickets|overs?)\s*[:=]/i;
const LEADING_SEQ_PREFIX_PATTERN =
  /^(?:\d+\s*[,:-]\s*|#\d+\b|(?:ball|delivery|seq|sequence)\s*#?\d+\s*[:,-]?\s*)/i;
const REPEATED_TOKEN_PATTERN = /\b([a-z0-9_]{4,})(?:[_\s]+\1){2,}\b/i;
const SNAKE_CASE_ARTIFACT_PATTERN = /[a-z]+_[a-z]+_[a-z]+/i;
const BYE_CLAIM_PATTERN = /\b(leg[-\s]?byes?|byes?)\b/i;
const DISMISSAL_MODE_PATTERN =
  /\b(caught|lbw|stumped|run[-\s]?out|hit\s+wicket|clean\s+bowled|bowled\s+out|bowled\s+by|is\s+bowled|was\s+bowled|bowled\s+(?:him|her|them)|trapped\s+in\s+front|edged\s+behind|nicked\s+behind|knocks?\s+over\s+(?:the\s+)?stumps?|shatters?\s+(?:the\s+)?stumps?|timber|hol(?:e|ing)\s+out|c\s*&\s*b)\b/i;
const WICKET_EVENT_PATTERN =
  /\b(wickets?|dismiss(?:ed|al|es)?|is\s+out|are\s+out|given\s+out|walk(?:s|ing)?\s+off|departs?|loses?\s+(?:his|her|their)\s+wicket)\b|\bout\s*!/i;
const BOWLER_WICKET_CREDIT_PATTERN =
  /\b(?:takes?|took|taken|claims?|claimed|gets?|got|picks?\s+up|picked\s+up|grab(?:s|bed)?|captures?|captured|bags?|bagged|snags?|earns?|earned)\s+(?:a|the|\d+)\s+wickets?\b|\bwickets?\s+(?:to|for)\b|\b(?:dismisses|dismissed\s+by|removes?|removed\s+by|strikes?\s+to\s+remove|sends?\s+\w+\s+packing)\b|\bstrikes?\s*!/i;
const WIDE_CLAIM_PATTERN =
  /\b(wide\s+ball|bowls?\s+a\s+wide|delivered\s+a\s+wide|called\s+wide|is\s+a\s+wide)\b/i;
const NO_BALL_CLAIM_PATTERN = /\bno[-\s]ball\b/i;
const DOT_BALL_CLAIM_PATTERN = /\bdot\s+ball\b/i;
const ZERO_RUN_CLAIM_PATTERN =
  /\b(no\s+runs?|zero\s+runs?|0\s+runs?|scoreless|nothing\s+scored|without\s+scoring|no\s+score)\b/i;
const SIX_CLAIM_PATTERN =
  /\b(for\s+(?:a\s+)?(?:six|6)|hits?\s+(?:it\s+|a\s+)?(?:six|6)|smashes?\s+(?:it\s+|a\s+)?(?:six|6)|six\s+runs?|6\s+runs?|maximum|a\s+six)\b/i;
const FOUR_CLAIM_PATTERN =
  /\b(for\s+(?:a\s+)?(?:four|4)|hits?\s+(?:it\s+|a\s+)?(?:four|4)|smashes?\s+(?:it\s+|a\s+)?(?:four|4)|four\s+runs?|4\s+runs?|boundary|a\s+four)\b/i;
const FIVE_CLAIM_PATTERN = /\b(for\s+(?:a\s+)?(?:five|5)|five\s+runs?|5\s+runs?)\b/i;
const THREE_CLAIM_PATTERN =
  /\b(for\s+(?:a\s+)?(?:three|3)|three\s+runs?|3\s+runs?|a\s+triple|hits?\s+a\s+triple)\b/i;
const TWO_CLAIM_PATTERN =
  /\b(for\s+(?:a\s+)?(?:two|2)|two\s+runs?|2\s+runs?|a\s+double|a\s+couple\s+of\s+runs?)\b/i;
const ONE_CLAIM_PATTERN =
  /\b(for\s+(?:a\s+)?(?:one|1)|one\s+run|1\s+run|a\s+single|takes?\s+a\s+single|picks?\s+up\s+a\s+single)\b/i;

const BATTING_ACTION_VERBS =
  "(?:hits?|scores?|takes?|picks?\\s+up|flicks?|drives?|smashes?|pushes?|pulls?|cuts?|strikes?|earns?|adds?|gets?|nudges?|lofts?|sweeps?|tucks?|works?)";
const BOWLING_ACTION_VERBS =
  "(?:bowls?|delivers?|sends?\\s+down|concedes?|gives?\\s+up|offers?|pitches?)";
const RUN_NOUN_PATTERN =
  "(?:run|runs|single|double|triple|four|six|boundary|maximum|it|one|two|three|five|0|1|2|3|4|5|6|zero|no)";

function getNameParts(fullName) {
  const cleaned = cleanDisplayName(fullName);
  if (!cleaned) {
    return [];
  }
  return cleaned.split(/\s+/).filter(Boolean);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function validatePlayerRolesAndNames(line, ballFacts, knownPlayerNames = []) {
  const striker = cleanDisplayName(ballFacts.striker);
  const nonStriker = cleanDisplayName(ballFacts.nonStriker);
  const bowler = cleanDisplayName(ballFacts.bowler);
  const battingTeam = cleanDisplayName(ballFacts.battingTeam);
  const bowlingTeam = cleanDisplayName(ballFacts.bowlingTeam);

  const strikerLower = striker?.toLowerCase() ?? null;
  const nonStrikerLower = nonStriker?.toLowerCase() ?? null;
  const bowlerLower = bowler?.toLowerCase() ?? null;

  // 1. Reject any known roster player other than the delivery's participants.
  const allowedRosterFullNames = new Set(
    [strikerLower, nonStrikerLower, bowlerLower].filter(Boolean),
  );
  const allowedSurnames = new Set();
  for (const name of [striker, bowler]) {
    const parts = getNameParts(name);
    if (parts.length > 0) {
      allowedSurnames.add(parts[parts.length - 1].toLowerCase());
    }
  }

  for (const rawName of knownPlayerNames) {
    const candidate = cleanDisplayName(rawName);
    if (!candidate || allowedRosterFullNames.has(candidate.toLowerCase())) {
      continue;
    }
    if (new RegExp(`\\b${escapeRegExp(candidate)}\\b`, "i").test(line)) {
      return { valid: false, reason: "wrong_player_attribution" };
    }
  }

  // 2. Reject role swaps between striker and bowler.
  if (striker && bowler && strikerLower !== bowlerLower) {
    const sEsc = escapeRegExp(striker);
    const bEsc = escapeRegExp(bowler);

    if (
      new RegExp(`\\b${sEsc}\\s+to\\s+${bEsc}\\b`, "i").test(line) ||
      new RegExp(`\\b${sEsc}\\s+${BOWLING_ACTION_VERBS}\\b`, "i").test(line) ||
      new RegExp(`\\b(?:off|against)\\s+(?:the\\s+bowling\\s+of\\s+)?${sEsc}\\b`, "i").test(line)
    ) {
      return { valid: false, reason: "player_role_swap" };
    }

    if (
      new RegExp(`\\b${bEsc}\\s+${BATTING_ACTION_VERBS}\\s+(?:\\w+\\s+){0,2}${RUN_NOUN_PATTERN}\\b`, "i").test(line) ||
      new RegExp(`\\b(?:scored|taken|hit|earned|added|struck)\\s+by\\s+${bEsc}\\b`, "i").test(line) ||
      new RegExp(`\\bfor\\s+${bEsc}\\b`, "i").test(line) ||
      new RegExp(`\\b${bEsc}'s\\s+(?:first|second|third|fourth|run|runs|four|six|boundary|single|double|triple)\\b`, "i").test(line)
    ) {
      return { valid: false, reason: "player_role_swap" };
    }
  }

  // 3. Reject non-striker credited with striker's runs or batting/bowling action,
  // or mentioned without the striker present.
  if (
    nonStriker &&
    nonStrikerLower !== strikerLower &&
    nonStrikerLower !== bowlerLower
  ) {
    const nEsc = escapeRegExp(nonStriker);
    if (new RegExp(`\\b${nEsc}\\b`, "i").test(line)) {
      const strikerPresent =
        striker && new RegExp(`\\b${escapeRegExp(striker)}\\b`, "i").test(line);
      const nonStrikerActing =
        new RegExp(`\\b${nEsc}\\s+(?:${BATTING_ACTION_VERBS}|${BOWLING_ACTION_VERBS})\\b`, "i").test(line) ||
        new RegExp(`\\b(?:off|against|for|by)\\s+(?:the\\s+bowling\\s+of\\s+)?${nEsc}\\b`, "i").test(line) ||
        new RegExp(`\\b${nEsc}'s\\s+(?:run|runs|four|six|boundary|single|double|triple)\\b`, "i").test(line);
      if (!strikerPresent || nonStrikerActing) {
        return { valid: false, reason: "non_striker_attribution" };
      }
    }
  }

  // 4. Reject ambiguous partial-name / surname-only references to striker or
  // bowler, and reject other roster surnames.
  for (const participant of [striker, bowler]) {
    const parts = getNameParts(participant);
    if (parts.length < 2) {
      continue;
    }
    const fullRegex = new RegExp(`\\b${escapeRegExp(participant)}\\b`, "i");
    const surname = parts[parts.length - 1];
    if (surname.length >= 4) {
      const lineWithoutFull = line.replace(fullRegex, " ");
      if (new RegExp(`\\b${escapeRegExp(surname)}\\b`, "i").test(lineWithoutFull)) {
        return { valid: false, reason: "partial_player_reference" };
      }
    }
  }

  for (const rawName of knownPlayerNames) {
    const parts = getNameParts(rawName);
    if (parts.length < 2) {
      continue;
    }
    const surname = parts[parts.length - 1];
    if (surname.length < 4 || allowedSurnames.has(surname.toLowerCase())) {
      continue;
    }
    if (new RegExp(`\\b${escapeRegExp(surname)}\\b`, "i").test(line)) {
      return { valid: false, reason: "wrong_player_attribution" };
    }
  }

  // 5. Reject invented or misspelled proper names (capitalized tokens that do
  // not match the exact supplied delivery participant or team names).
  const allowedCapTokens = new Set();
  for (const name of [striker, nonStriker, bowler, battingTeam, bowlingTeam]) {
    for (const part of getNameParts(name)) {
      allowedCapTokens.add(part);
    }
  }

  // Check capitalized words that either appear mid-sentence (not immediately
  // following sentence-ending punctuation or colon) or start the sentence with
  // a possessive/surname pattern (e.g. "Smithers's third run...", "Mitchel Marsh").
  const capWordRegex = /\b([A-Z][a-z]{2,})(?:'s)?\b/g;
  let match;
  while ((match = capWordRegex.exec(line)) !== null) {
    const word = match[1];
    const start = match.index;
    if (allowedCapTokens.has(word)) {
      continue;
    }
    const before = line.slice(0, start);
    const atSentenceStart =
      start === 0 || /(?:[.!?:]\s+)$/.test(before);
    const after = line.slice(match.index + match[0].length);
    const isPossessive = match[0].endsWith("'s");
    const followedByAllowedNamePart = /^\s+[A-Z][a-z]{2,}\b/.test(after);
    if (!atSentenceStart || isPossessive || followedByAllowedNamePart) {
      return { valid: false, reason: "unrecognized_or_misspelled_name" };
    }
  }

  return { valid: true };
}

function cleanDisplayName(value) {
  if (typeof value !== "string") {
    return null;
  }
  const normalized = value.replace(/\s+/g, " ").trim();
  return normalized.length > 0 ? normalized : null;
}

function formatRunCount(count, label) {
  return `${count} ${label}${count === 1 ? "" : "s"}`;
}

/**
 * Generate a safe, concise, deterministic commentary line strictly from
 * persisted single-delivery facts. Never invents player names, scores,
 * dismissal methods, bye/leg-bye breakdowns, or bowler wicket credit.
 */
export function buildDeterministicBallCommentary(ballFacts = {}) {
  const deliveryKind = ballFacts.deliveryKind ?? "legal";
  const batterRuns = Number.isInteger(ballFacts.batterRuns)
    ? Math.max(0, ballFacts.batterRuns)
    : 0;
  const extraRuns = Number.isInteger(ballFacts.extraRuns)
    ? Math.max(0, ballFacts.extraRuns)
    : 0;
  const wickets = Number.isInteger(ballFacts.wickets)
    ? Math.max(0, ballFacts.wickets)
    : 0;

  const striker = cleanDisplayName(ballFacts.striker);
  const bowler = cleanDisplayName(ballFacts.bowler);

  const prefix =
    bowler && striker
      ? `${bowler} to ${striker}: `
      : striker
        ? `${striker}: `
        : bowler
          ? `${bowler}: `
          : "";

  let body;
  if (deliveryKind === "wide") {
    if (batterRuns > 0 && extraRuns > 0) {
      body = `Wide ball, ${formatRunCount(batterRuns, "batter run")} and ${formatRunCount(extraRuns, "extra run")}.`;
    } else if (extraRuns > 0) {
      body = `Wide ball, ${formatRunCount(extraRuns, "extra run")}.`;
    } else if (batterRuns > 0) {
      body = `Wide ball, ${formatRunCount(batterRuns, "batter run")}.`;
    } else {
      body = "Wide ball.";
    }
  } else if (deliveryKind === "no_ball") {
    if (batterRuns > 0 && extraRuns > 0) {
      body = `No-ball, ${formatRunCount(batterRuns, "batter run")} and ${formatRunCount(extraRuns, "extra run")}.`;
    } else if (batterRuns > 0) {
      body = `No-ball, ${formatRunCount(batterRuns, "batter run")}.`;
    } else if (extraRuns > 0) {
      body = `No-ball, ${formatRunCount(extraRuns, "extra run")}.`;
    } else {
      body = "No-ball.";
    }
  } else if (batterRuns === 4 && extraRuns === 0) {
    body = "Boundary, four runs.";
  } else if (batterRuns === 6 && extraRuns === 0) {
    body = "Six runs.";
  } else if (batterRuns === 0 && extraRuns === 0) {
    body = wickets > 0 ? "no run." : "Dot ball, no run.";
  } else if (batterRuns === 0 && extraRuns > 0) {
    body = `${formatRunCount(extraRuns, "extra run")} scored.`;
  } else if (batterRuns > 0 && extraRuns > 0) {
    body = `${formatRunCount(batterRuns, "batter run")} and ${formatRunCount(extraRuns, "extra run")}.`;
  } else {
    body = `${formatRunCount(batterRuns, "run")} scored.`;
  }

  let line;
  if (wickets > 0) {
    const wicketText =
      wickets === 1
        ? "Wicket falls"
        : `${wickets} wickets fall`;
    if (deliveryKind === "legal" && batterRuns === 0 && extraRuns === 0) {
      line = `${prefix}${wicketText}, no run.`;
    } else {
      line = `${prefix}${body} ${wicketText} on this delivery.`;
    }
  } else {
    line = `${prefix}${body}`;
  }

  if (line.length > MAX_COMMENTARY_LENGTH) {
    return `${line.slice(0, MAX_COMMENTARY_LENGTH - 3).trimEnd()}...`;
  }
  return line;
}

/**
 * Perform conservative, deterministic factual and formatting checks on a
 * single normalized AI commentary line. Returns `{ valid: true }` or
 * `{ valid: false, reason }`.
 */
export function validateCommentaryLineFacts(
  line,
  ballFacts = {},
  options = {},
) {
  if (typeof line !== "string" || line.length === 0) {
    return { valid: false, reason: "empty_line" };
  }
  if (SCHEMA_LEAK_PATTERN.test(line)) {
    return { valid: false, reason: "schema_field_leak" };
  }
  if (LEADING_SEQ_PREFIX_PATTERN.test(line)) {
    return { valid: false, reason: "leading_sequence_leak" };
  }
  if (
    REPEATED_TOKEN_PATTERN.test(line) ||
    SNAKE_CASE_ARTIFACT_PATTERN.test(line)
  ) {
    return { valid: false, reason: "malformed_repetition" };
  }
  if (BYE_CLAIM_PATTERN.test(line)) {
    return { valid: false, reason: "unsupported_bye_claim" };
  }
  if (DISMISSAL_MODE_PATTERN.test(line)) {
    return { valid: false, reason: "unsupported_dismissal_mode" };
  }

  const wickets = Number.isInteger(ballFacts.wickets) ? ballFacts.wickets : 0;
  const deliveryKind = ballFacts.deliveryKind ?? "legal";
  const batterRuns = Number.isInteger(ballFacts.batterRuns)
    ? ballFacts.batterRuns
    : 0;
  const extraRuns = Number.isInteger(ballFacts.extraRuns)
    ? ballFacts.extraRuns
    : 0;
  const totalRuns = Number.isInteger(ballFacts.totalRuns)
    ? ballFacts.totalRuns
    : batterRuns + extraRuns;

  if (wickets === 0 && WICKET_EVENT_PATTERN.test(line)) {
    return { valid: false, reason: "unsupported_wicket_claim" };
  }
  if (wickets > 0 && BOWLER_WICKET_CREDIT_PATTERN.test(line)) {
    return { valid: false, reason: "unsupported_bowler_wicket_credit" };
  }
  if (deliveryKind !== "wide" && WIDE_CLAIM_PATTERN.test(line)) {
    return { valid: false, reason: "contradictory_wide_claim" };
  }
  if (deliveryKind !== "no_ball" && NO_BALL_CLAIM_PATTERN.test(line)) {
    return { valid: false, reason: "contradictory_no_ball_claim" };
  }
  if (
    (deliveryKind !== "legal" || totalRuns > 0) &&
    DOT_BALL_CLAIM_PATTERN.test(line)
  ) {
    return { valid: false, reason: "contradictory_dot_ball_claim" };
  }
  if (totalRuns > 0 && ZERO_RUN_CLAIM_PATTERN.test(line)) {
    return { valid: false, reason: "contradictory_zero_run_claim" };
  }
  if (batterRuns !== 6 && totalRuns !== 6 && SIX_CLAIM_PATTERN.test(line)) {
    return { valid: false, reason: "contradictory_six_claim" };
  }
  if (
    batterRuns !== 4 &&
    totalRuns !== 4 &&
    extraRuns !== 4 &&
    FOUR_CLAIM_PATTERN.test(line)
  ) {
    return { valid: false, reason: "contradictory_four_claim" };
  }
  if (
    batterRuns !== 5 &&
    totalRuns !== 5 &&
    extraRuns !== 5 &&
    FIVE_CLAIM_PATTERN.test(line)
  ) {
    return { valid: false, reason: "contradictory_run_count_claim" };
  }
  if (
    batterRuns !== 3 &&
    totalRuns !== 3 &&
    extraRuns !== 3 &&
    THREE_CLAIM_PATTERN.test(line)
  ) {
    return { valid: false, reason: "contradictory_run_count_claim" };
  }
  if (
    batterRuns !== 2 &&
    totalRuns !== 2 &&
    extraRuns !== 2 &&
    TWO_CLAIM_PATTERN.test(line)
  ) {
    return { valid: false, reason: "contradictory_run_count_claim" };
  }
  if (
    batterRuns !== 1 &&
    totalRuns !== 1 &&
    extraRuns !== 1 &&
    ONE_CLAIM_PATTERN.test(line)
  ) {
    return { valid: false, reason: "contradictory_run_count_claim" };
  }

  return validatePlayerRolesAndNames(
    line,
    ballFacts,
    Array.isArray(options.knownPlayerNames) ? options.knownPlayerNames : [],
  );
}

function normalizeCommentaryLine(value) {
  if (typeof value !== "string") {
    throw createGeminiError("Invalid commentary output", {
      code: "GEMINI_INVALID_OUTPUT",
      transient: true,
    });
  }
  const line = value.replace(/\s+/g, " ").trim();
  if (line.length === 0 || line.length > MAX_COMMENTARY_LENGTH) {
    throw createGeminiError("Invalid commentary output", {
      code: "GEMINI_INVALID_OUTPUT",
      transient: true,
    });
  }
  return line;
}

export async function generateBallCommentary(ballFacts, options = {}) {
  const timeoutMs =
    options.timeoutMs !== undefined
      ? options.timeoutMs
      : process.env.GEMINI_COMMENTARY_TIMEOUT_MS;

  const result = await requestGeminiJson({
    systemInstruction: SINGLE_SYSTEM_INSTRUCTION,
    userText: `Generate one-line commentary strictly for this single delivery:\n${JSON.stringify(ballFacts)}`,
    responseSchema: SINGLE_RESPONSE_SCHEMA,
    temperature: 0.4,
    apiKey: options.apiKey,
    model: options.model,
    timeoutMs,
    defaultTimeoutMs: DEFAULT_COMMENTARY_TIMEOUT_MS,
    fetchImpl: options.fetchImpl,
  });

  if (result.safetyBlocked) {
    throw createGeminiError("Commentary blocked by provider safety filter", {
      code: "GEMINI_SAFETY_BLOCKED",
      transient: false,
    });
  }

  const parsed = extractCandidateJson(result.payload);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw createGeminiError("Invalid commentary output", {
      code: "GEMINI_INVALID_OUTPUT",
      transient: true,
    });
  }

  return normalizeCommentaryLine(parsed.commentary);
}

/**
 * Validate a batch commentary payload strictly against the submitted delivery
 * sequences: exact count, no missing entries, no duplicates, no unexpected
 * sequences, and every commentary normalized to a non-empty bounded string.
 * Out-of-order entries are accepted because results map by deliverySeq.
 */
export function validateBatchCommentaryOutput(parsed, expectedDeliverySeqs) {
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    !Array.isArray(parsed.commentaries)
  ) {
    throw createGeminiError("Invalid batch commentary output", {
      code: "GEMINI_INVALID_OUTPUT",
      transient: true,
    });
  }

  const expectedSet = new Set(expectedDeliverySeqs);
  if (parsed.commentaries.length !== expectedSet.size) {
    throw createGeminiError("Batch commentary count mismatch", {
      code: "GEMINI_INVALID_OUTPUT",
      transient: true,
    });
  }

  const bySeq = new Map();
  for (const entry of parsed.commentaries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw createGeminiError("Invalid batch commentary entry", {
        code: "GEMINI_INVALID_OUTPUT",
        transient: true,
      });
    }
    const seq = entry.deliverySeq;
    if (!Number.isSafeInteger(seq) || seq < 1 || !expectedSet.has(seq)) {
      throw createGeminiError("Unexpected deliverySeq in batch commentary", {
        code: "GEMINI_INVALID_OUTPUT",
        transient: true,
      });
    }
    if (bySeq.has(seq)) {
      throw createGeminiError("Duplicate deliverySeq in batch commentary", {
        code: "GEMINI_INVALID_OUTPUT",
        transient: true,
      });
    }
    bySeq.set(seq, normalizeCommentaryLine(entry.commentary));
  }

  if (bySeq.size !== expectedSet.size) {
    throw createGeminiError("Missing deliverySeq in batch commentary", {
      code: "GEMINI_INVALID_OUTPUT",
      transient: true,
    });
  }

  return bySeq;
}

/**
 * Validate a structurally valid batch commentary payload line-by-line against
 * persisted delivery facts. Valid AI lines are kept; individual invalid or
 * unsupported lines are replaced with deterministic commentary rather than
 * discarding good lines from the same batch.
 *
 * Throws a transient GEMINI_INVALID_OUTPUT error if structural validation
 * fails (missing/duplicate/extra sequences) OR if zero lines pass checks.
 */
export function resolveBatchCommentaryLines(
  rawResult,
  factsList,
  options = {},
) {
  let entries;
  if (rawResult instanceof Map) {
    entries = [...rawResult.entries()].map(([deliverySeq, commentary]) => ({
      deliverySeq,
      commentary,
    }));
  } else if (Array.isArray(rawResult)) {
    entries = rawResult;
  } else if (
    rawResult &&
    typeof rawResult === "object" &&
    Array.isArray(rawResult.commentaries)
  ) {
    entries = rawResult.commentaries;
  } else {
    throw createGeminiError("Invalid batch commentary output", {
      code: "GEMINI_INVALID_OUTPUT",
      transient: true,
    });
  }

  const factsBySeq = new Map(
    factsList.map((facts) => [facts.deliverySeq, facts]),
  );
  if (entries.length !== factsBySeq.size) {
    throw createGeminiError("Batch commentary count mismatch", {
      code: "GEMINI_INVALID_OUTPUT",
      transient: true,
    });
  }

  const seenSeqs = new Set();
  const lines = new Map();
  const replacementReasons = [];
  let aiCount = 0;
  let fallbackCount = 0;

  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw createGeminiError("Invalid batch commentary entry", {
        code: "GEMINI_INVALID_OUTPUT",
        transient: true,
      });
    }
    const seq = entry.deliverySeq;
    if (!Number.isSafeInteger(seq) || seq < 1 || !factsBySeq.has(seq)) {
      throw createGeminiError("Unexpected deliverySeq in batch commentary", {
        code: "GEMINI_INVALID_OUTPUT",
        transient: true,
      });
    }
    if (seenSeqs.has(seq)) {
      throw createGeminiError("Duplicate deliverySeq in batch commentary", {
        code: "GEMINI_INVALID_OUTPUT",
        transient: true,
      });
    }
    seenSeqs.add(seq);

    const facts = factsBySeq.get(seq);
    let normalized = null;
    let invalidReason = null;
    try {
      normalized = normalizeCommentaryLine(entry.commentary);
    } catch {
      invalidReason = "invalid_line_format";
    }

    if (normalized !== null) {
      const check = validateCommentaryLineFacts(normalized, facts, options);
      if (check.valid) {
        lines.set(seq, normalized);
        aiCount += 1;
        continue;
      }
      invalidReason = check.reason;
    }

    lines.set(seq, buildDeterministicBallCommentary(facts));
    fallbackCount += 1;
    replacementReasons.push({ deliverySeq: seq, reason: invalidReason });
  }

  if (seenSeqs.size !== factsBySeq.size) {
    throw createGeminiError("Missing deliverySeq in batch commentary", {
      code: "GEMINI_INVALID_OUTPUT",
      transient: true,
    });
  }

  if (aiCount === 0) {
    throw createGeminiError("All batch commentary lines failed validation", {
      code: "GEMINI_INVALID_OUTPUT",
      transient: true,
    });
  }

  return {
    lines,
    aiCount,
    fallbackCount,
    source: fallbackCount === 0 ? "ai" : "mixed",
    replacementReasons,
  };
}

export async function generateBatchBallCommentary(deliveriesFacts, options = {}) {
  if (!Array.isArray(deliveriesFacts) || deliveriesFacts.length === 0) {
    throw createGeminiError("Batch commentary requires at least one delivery", {
      code: "GEMINI_INVALID_INPUT",
      transient: false,
    });
  }

  const expectedSeqs = deliveriesFacts.map((item) => item?.deliverySeq);
  if (
    expectedSeqs.some((seq) => !Number.isSafeInteger(seq) || seq < 1) ||
    new Set(expectedSeqs).size !== expectedSeqs.length
  ) {
    throw createGeminiError("Invalid deliverySeq list for batch commentary", {
      code: "GEMINI_INVALID_INPUT",
      transient: false,
    });
  }

  const timeoutMs =
    options.timeoutMs !== undefined
      ? options.timeoutMs
      : process.env.GEMINI_COMMENTARY_TIMEOUT_MS;
  const maxOutputTokens =
    options.maxOutputTokens !== undefined
      ? options.maxOutputTokens
      : process.env.GEMINI_COMMENTARY_MAX_OUTPUT_TOKENS ??
        DEFAULT_BATCH_MAX_OUTPUT_TOKENS;

  const result = await requestGeminiJson({
    systemInstruction: BATCH_SYSTEM_INSTRUCTION,
    userText: `Generate one commentary line for each of these ${deliveriesFacts.length} deliveries:\n${JSON.stringify(deliveriesFacts)}`,
    responseSchema: BATCH_RESPONSE_SCHEMA,
    temperature: 0.3,
    maxOutputTokens,
    apiKey: options.apiKey,
    model: options.model,
    timeoutMs,
    defaultTimeoutMs: DEFAULT_COMMENTARY_TIMEOUT_MS,
    fetchImpl: options.fetchImpl,
  });

  if (result.safetyBlocked) {
    throw createGeminiError("Commentary batch blocked by provider safety filter", {
      code: "GEMINI_SAFETY_BLOCKED",
      transient: false,
    });
  }

  const parsed = extractCandidateJson(result.payload);
  if (options.allowLineFallback === true) {
    return resolveBatchCommentaryLines(parsed, deliveriesFacts, {
      knownPlayerNames: options.knownPlayerNames,
    });
  }
  return validateBatchCommentaryOutput(parsed, expectedSeqs);
}

function parseChannelId(matchId) {
  if (matchId === DEMO_FEED_ID) {
    return { demo: true, id: DEMO_FEED_ID };
  }
  if (typeof matchId !== "string" || !UUID_PATTERN.test(matchId)) {
    throw createHttpError("matchId must be demo or a valid match UUID", 400);
  }
  return { demo: false, id: matchId.toLowerCase() };
}

function parseSince(rawSince) {
  if (rawSince === undefined || rawSince === null || rawSince === "") {
    return 0n;
  }
  if (typeof rawSince === "number") {
    if (!Number.isSafeInteger(rawSince) || rawSince < 0) {
      throw createHttpError("since must be a non-negative safe integer", 400);
    }
    return BigInt(rawSince);
  }
  if (
    typeof rawSince === "string" &&
    NON_NEGATIVE_INT_PATTERN.test(rawSince.trim())
  ) {
    const value = BigInt(rawSince.trim());
    if (value > MAX_SAFE_SEQUENCE) {
      throw createHttpError("since must be a non-negative safe integer", 400);
    }
    return value;
  }
  throw createHttpError("since must be a non-negative safe integer", 400);
}

function parseLimit(rawLimit) {
  if (rawLimit === undefined || rawLimit === null || rawLimit === "") {
    return DEFAULT_LIST_LIMIT;
  }
  let limit;
  if (typeof rawLimit === "number") {
    limit = rawLimit;
  } else if (
    typeof rawLimit === "string" &&
    POSITIVE_INT_PATTERN.test(rawLimit.trim())
  ) {
    limit = Number(rawLimit.trim());
  } else {
    throw createHttpError(
      `limit must be an integer from 1 through ${MAX_LIST_LIMIT}`,
      400,
    );
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIST_LIMIT) {
    throw createHttpError(
      `limit must be an integer from 1 through ${MAX_LIST_LIMIT}`,
      400,
    );
  }
  return limit;
}

function toSafeSequenceNumber(value, name) {
  if (
    typeof value !== "bigint" ||
    value < 0n ||
    value > MAX_SAFE_SEQUENCE
  ) {
    throw createHttpError(`${name} is outside the safe integer range`, 500);
  }
  return Number(value);
}

export async function getMatchCommentary(matchId, options = {}, deps = {}) {
  const channel = parseChannelId(matchId);
  const since = parseSince(options.since);
  const limit = parseLimit(options.limit);
  const client = deps.client ?? prisma;

  if (channel.demo) {
    const feed = await client.demoFeedState.findUnique({
      where: { id: DEMO_FEED_ID },
      select: { id: true },
    });
    if (!feed) {
      throw createHttpError("Demo feed is unavailable", 404);
    }
  } else {
    const match = await client.cricketMatch.findUnique({
      where: { id: channel.id },
      select: { id: true },
    });
    if (!match) {
      throw createHttpError("Match not found", 404);
    }
  }

  const rows = await client.ball.findMany({
    where: {
      ...(channel.demo
        ? { demoFeedId: DEMO_FEED_ID }
        : { matchId: channel.id }),
      commentaryStatus: "completed",
      commentarySeq: { gt: since },
    },
    orderBy: { commentarySeq: "asc" },
    take: limit,
    select: {
      id: true,
      matchId: true,
      matchSeq: true,
      demoFeedSeq: true,
      commentarySeq: true,
      commentary: true,
      deliveredAt: true,
    },
  });

  return rows.map((row) => ({
    ballId: row.id,
    matchId: row.matchId,
    ballSeq: toSafeSequenceNumber(
      channel.demo ? row.demoFeedSeq : row.matchSeq,
      "Ball sequence",
    ),
    commentarySeq: toSafeSequenceNumber(
      row.commentarySeq,
      "Commentary sequence",
    ),
    commentary: row.commentary,
    deliveredAt: row.deliveredAt,
  }));
}
