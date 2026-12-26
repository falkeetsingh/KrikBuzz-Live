function buildMatchUrl(apiBaseUrl, matchId, suffix) {
  if (typeof apiBaseUrl !== "string" || apiBaseUrl.length === 0) {
    throw new TypeError("apiBaseUrl is required");
  }
  if (typeof matchId !== "string" || matchId.length === 0) {
    throw new TypeError("matchId is required");
  }

  return `${apiBaseUrl.replace(/\/+$/, "")}/api/matches/${encodeURIComponent(matchId)}${suffix}`;
}

async function requestJson(url, token, options = {}) {
  if (typeof token !== "string" || token.length === 0) {
    throw new TypeError("token is required");
  }

  const response = await fetch(url, {
    ...options,
    headers: {
      ...options.headers,
      Authorization: `Bearer ${token}`,
    },
  });
  const body = await response.json();
  if (!response.ok) {
    throw new Error(body.message || "Prediction request failed");
  }
  return body;
}

export async function submitPrediction({
  apiBaseUrl,
  matchId,
  token,
  innings,
  over,
  bucket,
}) {
  const body = await requestJson(
    buildMatchUrl(apiBaseUrl, matchId, "/predictions"),
    token,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ innings, over, bucket }),
    },
  );
  return body.prediction;
}

export async function fetchLeaderboard({ apiBaseUrl, matchId, token }) {
  const body = await requestJson(
    buildMatchUrl(apiBaseUrl, matchId, "/leaderboard"),
    token,
  );
  return body.leaderboard;
}
