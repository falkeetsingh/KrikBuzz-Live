import { apiRequest } from "./api.js";

function assertMatchId(matchId) {
  if (typeof matchId !== "string" || matchId.trim().length === 0) {
    throw new TypeError("matchId is required");
  }
  return encodeURIComponent(matchId.trim());
}

function assertToken(token) {
  if (typeof token !== "string" || token.trim().length === 0) {
    throw new TypeError("token is required");
  }
  return token;
}

export async function sendChatMessage({
  apiBaseUrl,
  matchId,
  token,
  text,
  signal,
}) {
  const data = await apiRequest(
    `/api/matches/${assertMatchId(matchId)}/chat`,
    {
      method: "POST",
      body: { text },
      token: assertToken(token),
      signal,
      baseUrl: apiBaseUrl,
    },
  );
  return data?.message;
}

export async function fetchChatMessages({
  apiBaseUrl,
  matchId,
  token,
  limit,
  signal,
}) {
  const data = await apiRequest(
    `/api/matches/${assertMatchId(matchId)}/chat`,
    {
      query: limit !== undefined ? { limit } : undefined,
      token: assertToken(token),
      signal,
      baseUrl: apiBaseUrl,
    },
  );
  return data?.messages ?? [];
}
