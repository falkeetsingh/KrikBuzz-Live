import { randomUUID } from "node:crypto";

export function assertLocalTestDatabase() {
  let databaseUrl;

  try {
    databaseUrl = new URL(process.env.DATABASE_URL);
  } catch {
    throw new Error("Authentication integration tests require a local database URL.");
  }

  const localHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
  const databaseName = decodeURIComponent(databaseUrl.pathname.slice(1));
  const hostOverrideParameters = new Set(["host", "hostaddr", "service"]);
  const hasHostOverrideParameter = [...databaseUrl.searchParams.keys()].some(
    (parameter) => hostOverrideParameters.has(parameter.toLowerCase()),
  );

  if (
    !["postgres:", "postgresql:"].includes(databaseUrl.protocol) ||
    !localHosts.has(databaseUrl.hostname) ||
    databaseName !== "krikbuzz_live" ||
    hasHostOverrideParameter
  ) {
    throw new Error(
      "Authentication integration tests are restricted to local krikbuzz_live.",
    );
  }
}

export function uniqueTestEmail(label) {
  const safeLabel = label.toLowerCase().replace(/[^a-z0-9-]/g, "-");
  return `krikbuzz-test-${safeLabel}-${randomUUID()}@example.test`;
}

export function restoreEnvironmentVariable(name, value) {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}
