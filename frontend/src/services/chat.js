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

  let body;
  try {
    body = await response.json();
  } catch {
    body = null;
  }

  if (!response.ok) {
    const error = new Error(body?.message || "Chat request failed");
    error.status = response.status;
    throw error;
  }

  return body;
}

export async function sendChatMessage({
  apiBaseUrl,
  matchId,
  token,
  text,
}) {
  const body = await requestJson(
    buildMatchUrl(apiBaseUrl, matchId, "/chat"),
    token,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    },
  );
  return body.message;
}

export async function fetchChatMessages({
  apiBaseUrl,
  matchId,
  token,
  limit,
}) {
  const suffix =
    limit === undefined
      ? "/chat"
      : `/chat?${new URLSearchParams({ limit: String(limit) }).toString()}`;
  const body = await requestJson(
    buildMatchUrl(apiBaseUrl, matchId, suffix),
    token,
  );
  return body.messages;
}
