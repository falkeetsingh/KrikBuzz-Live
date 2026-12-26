import { API_BASE_URL } from "../config/env.js";

let unauthorizedHandler = null;

export function setUnauthorizedHandler(handler) {
  const registered = typeof handler === "function" ? handler : null;
  unauthorizedHandler = registered;
  return () => {
    if (registered !== null && unauthorizedHandler === registered) {
      unauthorizedHandler = null;
    }
  };
}

function buildApiUrl(path, query, baseUrl = API_BASE_URL) {
  const normalizedBase =
    typeof baseUrl === "string" && baseUrl.trim().length > 0
      ? baseUrl.trim().replace(/\/+$/, "")
      : API_BASE_URL;
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const url = `${normalizedBase}${normalizedPath}`;
  if (!query) {
    return url;
  }
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== "") {
      params.set(key, String(value));
    }
  }
  const search = params.toString();
  return search.length > 0 ? `${url}?${search}` : url;
}

async function parseJsonSafely(response) {
  const text = await response.text();
  if (text.length === 0) {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function createApiError(message, status) {
  const error = new Error(message);
  if (typeof status === "number") {
    error.status = status;
  }
  return error;
}

export async function apiRequest(
  path,
  { method = "GET", body, token, query, signal, headers, baseUrl } = {},
) {
  const requestHeaders = { ...headers };
  const normalizedToken =
    typeof token === "string" && token.trim().length > 0 ? token.trim() : null;
  if (normalizedToken) {
    requestHeaders.Authorization = `Bearer ${normalizedToken}`;
  }
  const hasBody = body !== undefined;
  if (hasBody && !requestHeaders["Content-Type"]) {
    requestHeaders["Content-Type"] = "application/json";
  }

  const response = await fetch(buildApiUrl(path, query, baseUrl), {
    method,
    headers: requestHeaders,
    body: hasBody ? JSON.stringify(body) : undefined,
    signal,
  });

  const data = await parseJsonSafely(response);
  if (!response.ok) {
    if (response.status === 401 && normalizedToken) {
      unauthorizedHandler?.(response.status, normalizedToken);
    }
    const message =
      (typeof data?.message === "string" && data.message.trim().length > 0
        ? data.message
        : null) || `Request failed (${response.status})`;
    throw createApiError(message, response.status);
  }

  return data;
}
