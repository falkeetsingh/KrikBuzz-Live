export const DEFAULT_GEMINI_MODEL = "gemma-4-26b-a4b-it";
const MODEL_NAME_PATTERN = /^[A-Za-z0-9._-]+$/;
const POSITIVE_INTEGER_PATTERN = /^[1-9]\d*$/;
const GEMINI_API_BASE_URL =
  "https://generativelanguage.googleapis.com/v1beta/models";
const SAFETY_BLOCK_REASONS = new Set([
  "SAFETY",
  "PROHIBITED_CONTENT",
  "BLOCKLIST",
  "SPII",
]);

export function createGeminiError(
  message,
  {
    statusCode = 503,
    code = "GEMINI_ERROR",
    transient = false,
    exposeMessage = true,
  } = {},
) {
  return Object.assign(new Error(message), {
    statusCode,
    code,
    transient,
    exposeMessage,
  });
}

export function hasGeminiApiKey(rawApiKey = process.env.GEMINI_API_KEY) {
  return typeof rawApiKey === "string" && rawApiKey.trim().length > 0;
}

export function parseTimeoutMs(rawTimeout, defaultTimeoutMs) {
  if (rawTimeout === undefined || rawTimeout === "") {
    return defaultTimeoutMs;
  }

  if (typeof rawTimeout === "number") {
    if (!Number.isSafeInteger(rawTimeout) || rawTimeout < 1) {
      throw createGeminiError("AI service unavailable", {
        code: "GEMINI_INVALID_CONFIG",
        transient: false,
      });
    }
    return rawTimeout;
  }

  if (
    typeof rawTimeout === "string" &&
    POSITIVE_INTEGER_PATTERN.test(rawTimeout.trim())
  ) {
    const parsed = Number(rawTimeout.trim());
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      throw createGeminiError("AI service unavailable", {
        code: "GEMINI_INVALID_CONFIG",
        transient: false,
      });
    }
    return parsed;
  }

  throw createGeminiError("AI service unavailable", {
    code: "GEMINI_INVALID_CONFIG",
    transient: false,
  });
}

function readConfiguration({
  apiKey: providedApiKey,
  model: providedModel,
  timeoutMs: providedTimeout,
  defaultTimeoutMs = 8_000,
}) {
  const rawApiKey =
    providedApiKey !== undefined ? providedApiKey : process.env.GEMINI_API_KEY;
  if (!hasGeminiApiKey(rawApiKey)) {
    throw createGeminiError("AI service unavailable", {
      code: "GEMINI_NOT_CONFIGURED",
      transient: false,
    });
  }
  const apiKey = rawApiKey.trim();

  const rawModel =
    providedModel !== undefined ? providedModel : process.env.GEMINI_MODEL;
  const model =
    rawModel === undefined || rawModel === ""
      ? DEFAULT_GEMINI_MODEL
      : typeof rawModel === "string"
        ? rawModel.trim()
        : "";
  if (!MODEL_NAME_PATTERN.test(model)) {
    throw createGeminiError("AI service unavailable", {
      code: "GEMINI_INVALID_CONFIG",
      transient: false,
    });
  }

  const timeoutMs = parseTimeoutMs(providedTimeout, defaultTimeoutMs);
  return { apiKey, model, timeoutMs };
}

export function isSafetyBlocked(payload) {
  const blockReason = payload?.promptFeedback?.blockReason;
  if (
    typeof blockReason === "string" &&
    blockReason.length > 0 &&
    blockReason !== "BLOCK_REASON_UNSPECIFIED"
  ) {
    return true;
  }

  const candidates = payload?.candidates;
  if (Array.isArray(candidates) && candidates.length > 0) {
    const finishReason = candidates[0]?.finishReason;
    if (
      typeof finishReason === "string" &&
      SAFETY_BLOCK_REASONS.has(finishReason)
    ) {
      return true;
    }
  }

  return false;
}

export function extractCandidateJson(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw createGeminiError("AI service unavailable", {
      code: "GEMINI_INVALID_RESPONSE",
      transient: true,
    });
  }

  const candidate = Array.isArray(payload.candidates)
    ? payload.candidates[0]
    : null;
  const parts = candidate?.content?.parts;
  if (!Array.isArray(parts) || parts.length === 0) {
    throw createGeminiError("AI service unavailable", {
      code: "GEMINI_INVALID_RESPONSE",
      transient: true,
    });
  }

  const rawText = parts
    .filter((part) => part?.thought !== true)
    .map((part) => (typeof part?.text === "string" ? part.text : null))
    .filter((value) => value !== null)
    .join("");
  if (rawText.trim().length === 0) {
    throw createGeminiError("AI service unavailable", {
      code: "GEMINI_INVALID_RESPONSE",
      transient: true,
    });
  }

  try {
    return JSON.parse(rawText);
  } catch {
    throw createGeminiError("AI service unavailable", {
      code: "GEMINI_INVALID_RESPONSE",
      transient: true,
    });
  }
}

export async function requestGeminiJson({
  systemInstruction,
  userText,
  responseSchema,
  temperature = 0,
  maxOutputTokens,
  apiKey,
  model,
  timeoutMs,
  defaultTimeoutMs = 8_000,
  fetchImpl = globalThis.fetch,
}) {
  const config = readConfiguration({
    apiKey,
    model,
    timeoutMs,
    defaultTimeoutMs,
  });
  let validatedMaxOutputTokens;
  if (maxOutputTokens !== undefined && maxOutputTokens !== "") {
    const parsedMax =
      typeof maxOutputTokens === "string" &&
      POSITIVE_INTEGER_PATTERN.test(maxOutputTokens.trim())
        ? Number(maxOutputTokens.trim())
        : maxOutputTokens;
    if (!Number.isSafeInteger(parsedMax) || parsedMax < 1) {
      throw createGeminiError("AI service unavailable", {
        code: "GEMINI_INVALID_CONFIG",
        transient: false,
      });
    }
    validatedMaxOutputTokens = parsedMax;
  }
  if (typeof fetchImpl !== "function") {
    throw createGeminiError("AI service unavailable", {
      code: "GEMINI_FETCH_UNAVAILABLE",
      transient: false,
    });
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), config.timeoutMs);
  timeout.unref?.();

  let payload;
  try {
    const response = await fetchImpl(
      `${GEMINI_API_BASE_URL}/${encodeURIComponent(config.model)}:generateContent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": config.apiKey,
        },
        body: JSON.stringify({
          ...(systemInstruction
            ? { systemInstruction: { parts: [{ text: systemInstruction }] } }
            : {}),
          contents: [
            {
              role: "user",
              parts: [{ text: userText }],
            },
          ],
          generationConfig: {
            temperature,
            responseMimeType: "application/json",
            ...(responseSchema ? { responseSchema } : {}),
            ...(validatedMaxOutputTokens !== undefined
              ? { maxOutputTokens: validatedMaxOutputTokens }
              : {}),
          },
        }),
        signal: controller.signal,
      },
    );

    if (!response) {
      throw createGeminiError("AI service unavailable", {
        code: "GEMINI_REQUEST_FAILED",
        transient: true,
      });
    }

    if (!response.ok) {
      const transient = response.status === 429 || response.status >= 500;
      throw createGeminiError("AI service unavailable", {
        code: transient ? "GEMINI_TRANSIENT_HTTP" : "GEMINI_PROVIDER_ERROR",
        transient,
      });
    }

    payload = await response.json();
  } catch (error) {
    if (error?.statusCode === 503 && error?.exposeMessage === true) {
      throw error;
    }
    throw createGeminiError("AI service unavailable", {
      code: "GEMINI_REQUEST_FAILED",
      transient: true,
    });
  } finally {
    clearTimeout(timeout);
  }

  return {
    payload,
    safetyBlocked: isSafetyBlocked(payload),
  };
}
