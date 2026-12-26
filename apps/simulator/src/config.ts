const PLACEHOLDER_TOKEN_PREFIXES = ["replace-with-", "changeme", "todo", "example"];
const LOCAL_ENVIRONMENTS = new Set(["development", "test"]);

export interface SimulatorRuntimeConfig {
  readonly nodeEnv: string;
  readonly host: string;
  readonly port: number;
  readonly serviceToken: string;
  readonly databaseUrl: string | null;
  readonly timeoutAfterWriteDelayMs: number;
  readonly rateLimitRetryAfterSeconds: number;
}

function parseStrictPositiveInt(
  raw: string | undefined,
  fallback: number,
  name: string,
  min: number,
  max: number,
): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  }
  return parsed;
}

function validateServiceToken(raw: string | undefined, nodeEnv: string): string {
  const token = raw?.trim() ?? "";
  if (token.length === 0) {
    throw new Error("SIMULATOR_SERVICE_TOKEN must be configured (fail-closed).");
  }

  const isLocal = LOCAL_ENVIRONMENTS.has(nodeEnv);
  const lower = token.toLowerCase();
  const isPlaceholder = PLACEHOLDER_TOKEN_PREFIXES.some((prefix) => lower.startsWith(prefix));

  if (!isLocal && (token.length < 24 || isPlaceholder)) {
    throw new Error(
      `SIMULATOR_SERVICE_TOKEN is weak or placeholder for NODE_ENV="${nodeEnv}" (minimum 24 chars required).`,
    );
  }

  if (token.length < 16) {
    throw new Error("SIMULATOR_SERVICE_TOKEN must be at least 16 characters.");
  }

  return token;
}

function validateDatabaseUrl(raw: string | undefined, nodeEnv: string): string | null {
  const value = raw?.trim() ?? "";
  if (value.length === 0) {
    if (!LOCAL_ENVIRONMENTS.has(nodeEnv)) {
      throw new Error(
        `SIMULATOR_DATABASE_URL must be configured for NODE_ENV="${nodeEnv}" (fail-closed).`,
      );
    }
    return null;
  }

  if (!/^postgres(?:ql)?:\/\//i.test(value)) {
    throw new Error("SIMULATOR_DATABASE_URL must be a valid PostgreSQL connection URL.");
  }

  return value;
}

export function assertSimulatorRealWriteDisabled(
  env: Readonly<Record<string, string | undefined>>,
): void {
  const raw = env.REAL_WRITE_ENABLED?.trim().toLowerCase();
  if (raw !== undefined && raw !== "" && raw !== "false" && raw !== "0") {
    throw new Error(
      "REAL_WRITE_ENABLED must remain false in CariLaba MVP Inti (simulator startup fail-closed).",
    );
  }
}

/**
 * Loads and validates simulator runtime configuration (ADR-005, DG-4.1, DG-4.2, PHF-OBS-06).
 * Never reads CariLaba's application DATABASE_URL to preserve hard database isolation.
 */
export function loadSimulatorConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): SimulatorRuntimeConfig {
  assertSimulatorRealWriteDisabled(env);
  const nodeEnv = env.NODE_ENV?.trim() || "development";
  const host = env.SIMULATOR_HOST?.trim() || "127.0.0.1";
  const port = parseStrictPositiveInt(env.SIMULATOR_PORT, 4010, "SIMULATOR_PORT", 0, 65535);
  const serviceToken = validateServiceToken(env.SIMULATOR_SERVICE_TOKEN, nodeEnv);
  const databaseUrl = validateDatabaseUrl(env.SIMULATOR_DATABASE_URL, nodeEnv);
  const timeoutAfterWriteDelayMs = parseStrictPositiveInt(
    env.SIMULATOR_TIMEOUT_DELAY_MS,
    12_000,
    "SIMULATOR_TIMEOUT_DELAY_MS",
    10,
    60_000,
  );
  const rateLimitRetryAfterSeconds = parseStrictPositiveInt(
    env.SIMULATOR_RATE_LIMIT_RETRY_AFTER_SEC,
    5,
    "SIMULATOR_RATE_LIMIT_RETRY_AFTER_SEC",
    1,
    3_600,
  );

  return {
    nodeEnv,
    host,
    port,
    serviceToken,
    databaseUrl,
    timeoutAfterWriteDelayMs,
    rateLimitRetryAfterSeconds,
  };
}
