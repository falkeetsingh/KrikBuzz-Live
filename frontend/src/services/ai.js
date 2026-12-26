import axios from "axios";

function buildMatchUrl(apiBaseUrl, matchId, suffix) {
  if (typeof apiBaseUrl !== "string" || apiBaseUrl.length === 0) {
    throw new TypeError("apiBaseUrl is required");
  }
  if (typeof matchId !== "string" || matchId.length === 0) {
    throw new TypeError("matchId is required");
  }

  return `${apiBaseUrl.replace(/\/+$/, "")}/api/matches/${encodeURIComponent(matchId)}${suffix}`;
}

function createAuthHeaders(token) {
  if (typeof token !== "string" || token.length === 0) {
    throw new TypeError("token is required");
  }
  return { Authorization: `Bearer ${token}` };
}

function rethrowWithStatus(error, fallbackMessage) {
  const status = error?.response?.status;
  const message = error?.response?.data?.message || fallbackMessage;
  const wrapped = new Error(message);
  if (typeof status === "number") {
    wrapped.status = status;
  }
  throw wrapped;
}

export async function fetchMatchCommentary({
  apiBaseUrl,
  matchId,
  token,
  since,
  limit,
}) {
  const params = {};
  if (since !== undefined) {
    params.since = since;
  }
  if (limit !== undefined) {
    params.limit = limit;
  }

  try {
    const response = await axios.get(
      buildMatchUrl(apiBaseUrl, matchId, "/commentary"),
      {
        headers: createAuthHeaders(token),
        params,
      },
    );
    return response.data.commentary;
  } catch (error) {
    rethrowWithStatus(error, "Failed to fetch match commentary");
  }
}

export async function askMatch({ apiBaseUrl, matchId, token, question }) {
  try {
    const response = await axios.post(
      buildMatchUrl(apiBaseUrl, matchId, "/ask"),
      { question },
      {
        headers: {
          ...createAuthHeaders(token),
          "Content-Type": "application/json",
        },
      },
    );
    return response.data.answer;
  } catch (error) {
    rethrowWithStatus(error, "Failed to ask match assistant");
  }
}
