import { apiRequest } from "./api.js";

export async function fetchMatches({ limit, signal, token } = {}) {
  return apiRequest("/api/matches", {
    query: limit !== undefined ? { limit } : undefined,
    token,
    signal,
  });
}
