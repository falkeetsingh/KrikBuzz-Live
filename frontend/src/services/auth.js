import { apiRequest } from "./api.js";

export async function signup({ name, email, password, signal }) {
  // Never transmit a client-supplied role; the backend always assigns "fan".
  return apiRequest("/api/auth/signup", {
    method: "POST",
    body: { name, email, password },
    signal,
  });
}

export async function login({ email, password, signal }) {
  return apiRequest("/api/auth/login", {
    method: "POST",
    body: { email, password },
    signal,
  });
}
