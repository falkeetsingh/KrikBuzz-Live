export function getFrontendOrigins() {
  const configured = process.env.FRONTEND_ORIGINS;
  if (!configured) {
    if (process.env.NODE_ENV === "production") {
      throw new Error("FRONTEND_ORIGINS is required in production");
    }
    return ["http://localhost:5173"];
  }

  const origins = configured
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  if (origins.length === 0) {
    throw new Error("FRONTEND_ORIGINS must contain at least one origin");
  }

  for (const origin of origins) {
    let parsed;
    try {
      parsed = new URL(origin);
    } catch {
      throw new Error(`FRONTEND_ORIGINS contains an invalid origin: ${origin}`);
    }
    if (parsed.origin !== origin || !["http:", "https:"].includes(parsed.protocol)) {
      throw new Error(`FRONTEND_ORIGINS contains an invalid origin: ${origin}`);
    }
  }

  return [...new Set(origins)];
}

export function isAllowedFrontendOrigin(origin) {
  return origin === undefined || getFrontendOrigins().includes(origin);
}
