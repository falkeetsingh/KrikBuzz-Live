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

export async function fetchMatchCommentary({
  apiBaseUrl,
  matchId,
  token,
  since,
  limit,
  signal,
}) {
  const data = await apiRequest(
    `/api/matches/${assertMatchId(matchId)}/commentary`,
    {
      query: { since, limit },
      token: assertToken(token),
      signal,
      baseUrl: apiBaseUrl,
    },
  );
  return data?.commentary ?? [];
}

export async function askMatch({
  apiBaseUrl,
  matchId,
  token,
  question,
  signal,
}) {
  const data = await apiRequest(
    `/api/matches/${assertMatchId(matchId)}/ask`,
    {
      method: "POST",
      body: { question },
      token: assertToken(token),
      signal,
      baseUrl: apiBaseUrl,
    },
  );
  return data?.answer;
}
