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

function assertInnings(innings) {
  if (innings !== 1 && innings !== 2) {
    throw new TypeError("innings must be 1 or 2");
  }
  return innings;
}

function assertOverNo(overNo) {
  if (!Number.isInteger(overNo) || overNo < 1 || overNo > 20) {
    throw new TypeError("overNo must be an integer from 1 through 20");
  }
  return overNo;
}

export async function fetchMyPrediction({
  apiBaseUrl,
  matchId,
  innings,
  overNo,
  token,
  signal,
}) {
  const data = await apiRequest(
    `/api/matches/${assertMatchId(matchId)}/predictions/me`,
    {
      query: {
        innings: assertInnings(innings),
        overNo: assertOverNo(overNo),
      },
      token: assertToken(token),
      signal,
      baseUrl: apiBaseUrl,
    },
  );
  return data?.prediction ?? null;
}

export async function submitPrediction({
  apiBaseUrl,
  matchId,
  token,
  innings,
  over,
  bucket,
  signal,
}) {
  const data = await apiRequest(
    `/api/matches/${assertMatchId(matchId)}/predictions`,
    {
      method: "POST",
      body: { innings, over, bucket },
      token: assertToken(token),
      signal,
      baseUrl: apiBaseUrl,
    },
  );
  return data?.prediction;
}

export async function fetchLeaderboard({
  apiBaseUrl,
  matchId,
  token,
  signal,
}) {
  const data = await apiRequest(
    `/api/matches/${assertMatchId(matchId)}/leaderboard`,
    {
      token: assertToken(token),
      signal,
      baseUrl: apiBaseUrl,
    },
  );
  return data?.leaderboard ?? [];
}
