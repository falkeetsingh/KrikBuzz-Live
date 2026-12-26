import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { setUnauthorizedHandler } from "../services/api.js";
import { login as loginRequest, signup as signupRequest } from "../services/auth.js";
import { AuthContext } from "./auth-context.js";

const AUTH_STORAGE_KEY = "krikbuzz-live:auth";
const MAX_TIMEOUT_MS = 2_147_483_647;
const EMPTY_SESSION = { token: null, user: null, expiresAt: null };

function getLocalStorage() {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function clearStoredSession() {
  const storage = getLocalStorage();
  if (!storage) {
    return;
  }
  try {
    storage.removeItem(AUTH_STORAGE_KEY);
  } catch {
    // Ignore storage removal errors (e.g. restricted browsing mode).
  }
}

function persistSession(token, user) {
  const storage = getLocalStorage();
  if (!storage) {
    return;
  }
  try {
    storage.setItem(AUTH_STORAGE_KEY, JSON.stringify({ token, user }));
  } catch {
    // Ignore storage quota/availability errors.
  }
}

function decodeJwtExpiry(token) {
  if (typeof token !== "string") {
    return { valid: false, expiresAt: null };
  }
  const segments = token.split(".");
  if (segments.length !== 3 || segments.some((part) => part.length === 0)) {
    return { valid: false, expiresAt: null };
  }

  try {
    const base64 = segments[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");
    const payload = JSON.parse(atob(padded));
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return { valid: false, expiresAt: null };
    }
    if (typeof payload.sub !== "string" || payload.sub.length === 0) {
      return { valid: false, expiresAt: null };
    }
    if (payload.exp !== undefined) {
      if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
        return { valid: false, expiresAt: null };
      }
      return { valid: true, expiresAt: payload.exp * 1_000 };
    }
    return { valid: true, expiresAt: null };
  } catch {
    return { valid: false, expiresAt: null };
  }
}

function isValidUserShape(user) {
  return (
    user !== null &&
    typeof user === "object" &&
    !Array.isArray(user) &&
    typeof user.id === "string" &&
    user.id.length > 0 &&
    typeof user.name === "string" &&
    user.name.length > 0 &&
    typeof user.email === "string" &&
    user.email.length > 0
  );
}

function readInitialSession() {
  const storage = getLocalStorage();
  if (!storage) {
    return EMPTY_SESSION;
  }

  let raw;
  try {
    raw = storage.getItem(AUTH_STORAGE_KEY);
  } catch {
    return EMPTY_SESSION;
  }
  if (!raw) {
    return EMPTY_SESSION;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    clearStoredSession();
    return EMPTY_SESSION;
  }

  const token = parsed?.token;
  const user = parsed?.user;
  const { valid, expiresAt } = decodeJwtExpiry(token);

  if (!valid || !isValidUserShape(user)) {
    clearStoredSession();
    return EMPTY_SESSION;
  }
  if (expiresAt !== null && expiresAt <= Date.now()) {
    clearStoredSession();
    return EMPTY_SESSION;
  }

  return { token, user, expiresAt };
}

function sanitizeSessionPayload(response) {
  const token = response?.token;
  const user = response?.user;
  const { valid, expiresAt } = decodeJwtExpiry(token);

  if (!valid || !isValidUserShape(user)) {
    throw new Error("Received an invalid authentication response");
  }
  if (expiresAt !== null && expiresAt <= Date.now()) {
    throw new Error("Received an expired authentication token");
  }

  return {
    token,
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      // Display-only role from server response; backend remains authoritative.
      role: user.role === "admin" ? "admin" : "fan",
    },
    expiresAt,
  };
}

export function AuthProvider({ children }) {
  const [session, setSession] = useState(readInitialSession);
  const [isLoading] = useState(false);
  const sessionVersionRef = useRef(0);
  const activeTokenRef = useRef(session.token);

  useEffect(() => {
    activeTokenRef.current = session.token;
  }, [session.token]);

  const logout = useCallback(() => {
    sessionVersionRef.current += 1;
    activeTokenRef.current = null;
    clearStoredSession();
    setSession(EMPTY_SESSION);
  }, []);

  const handleUnauthorized = useCallback(
    (errorOrStatus, failedToken) => {
      const status =
        typeof errorOrStatus === "number"
          ? errorOrStatus
          : errorOrStatus?.status;
      if (status !== 401) {
        // Explicitly never clear session for 403 or other non-401 errors.
        return false;
      }
      const normalizedFailedToken =
        typeof failedToken === "string" && failedToken.trim().length > 0
          ? failedToken.trim()
          : null;
      if (
        normalizedFailedToken === null ||
        activeTokenRef.current === null ||
        normalizedFailedToken !== activeTokenRef.current
      ) {
        // Ignore delayed 401 responses from older/replaced sessions.
        return false;
      }
      logout();
      return true;
    },
    [logout],
  );

  useEffect(() => {
    return setUnauthorizedHandler(handleUnauthorized);
  }, [handleUnauthorized]);

  const login = useCallback(async ({ email, password, signal }) => {
    const requestVersion = sessionVersionRef.current;
    const response = await loginRequest({ email, password, signal });
    if (requestVersion !== sessionVersionRef.current) {
      return null;
    }
    const nextSession = sanitizeSessionPayload(response);
    sessionVersionRef.current += 1;
    activeTokenRef.current = nextSession.token;
    persistSession(nextSession.token, nextSession.user);
    setSession(nextSession);
    return nextSession.user;
  }, []);

  const signup = useCallback(async ({ name, email, password, signal }) => {
    const requestVersion = sessionVersionRef.current;
    const response = await signupRequest({ name, email, password, signal });
    if (requestVersion !== sessionVersionRef.current) {
      return null;
    }
    const nextSession = sanitizeSessionPayload(response);
    sessionVersionRef.current += 1;
    activeTokenRef.current = nextSession.token;
    persistSession(nextSession.token, nextSession.user);
    setSession(nextSession);
    return nextSession.user;
  }, []);

  useEffect(() => {
    if (!session.token || session.expiresAt === null) {
      return undefined;
    }
    let timerId = null;
    let cancelled = false;

    const schedule = () => {
      if (cancelled) {
        return;
      }
      const remaining = session.expiresAt - Date.now();
      if (remaining <= 0) {
        logout();
        return;
      }
      const delay = Math.min(remaining, MAX_TIMEOUT_MS);
      timerId = window.setTimeout(() => {
        timerId = null;
        schedule();
      }, delay);
    };

    schedule();
    return () => {
      cancelled = true;
      if (timerId !== null) {
        window.clearTimeout(timerId);
      }
    };
  }, [session.token, session.expiresAt, logout]);

  const value = useMemo(
    () => ({
      user: session.user,
      token: session.token,
      isAuthenticated: Boolean(session.token && session.user),
      isLoading,
      login,
      signup,
      logout,
      handleUnauthorized,
    }),
    [session.user, session.token, isLoading, login, signup, logout, handleUnauthorized],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
