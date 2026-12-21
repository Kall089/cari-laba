import { assertRealMarketplaceWriteDisabled } from "../providers/provider-routing";

export interface SimulatorClientConfig {
  readonly simulatorABaseUrl: string;
  readonly simulatorBBaseUrl: string;
  readonly serviceToken: string;
  readonly readTimeoutMs: number;
  readonly writeTimeoutMs: number;
  readonly resetTimeoutMs: number;
}

const DEFAULT_READ_TIMEOUT_MS = 10_000;
const DEFAULT_WRITE_TIMEOUT_MS = 10_000;
const DEFAULT_RESET_TIMEOUT_MS = 15_000;

function parseHttpBaseUrl(raw: string, envName: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${envName} must be a valid HTTP(S) URL.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${envName} protocol must be http: or https:.`);
  }
  return trimmed;
}

function parseTimeoutMs(raw: string | undefined, fallback: number, envName: string): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  if (!/^\d+$/.test(raw.trim())) {
    throw new Error(`${envName} must be a positive integer in milliseconds.`);
  }
  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(value) || value < 10 || value > 120_000) {
    throw new Error(`${envName} must be between 10 and 120000 ms.`);
  }
  return value;
}

/**
 * Loads server-side Simulator HTTP client configuration from environment variables.
 * Returns `null` if simulator URLs or service token are not configured, allowing
 * callers (such as apps/web composition root) to fail closed with 503 PROVIDER_UNAVAILABLE
 * instead of crashing unrelated routes or returning fake success.
 */
export function loadSimulatorClientConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): SimulatorClientConfig | null {
  assertRealMarketplaceWriteDisabled(env);

  const rawA = env.SIMULATOR_A_BASE_URL?.trim() ?? "";
  const rawB = env.SIMULATOR_B_BASE_URL?.trim() ?? "";
  const token = env.SIMULATOR_SERVICE_TOKEN?.trim() ?? "";

  if (!rawA || !rawB || !token) {
    return null;
  }

  // Reject unconfigured placeholder token so runtime fails closed instead of sending placeholder credentials
  if (token.toLowerCase().startsWith("replace-with-") || token.length < 16) {
    return null;
  }

  return {
    simulatorABaseUrl: parseHttpBaseUrl(rawA, "SIMULATOR_A_BASE_URL"),
    simulatorBBaseUrl: parseHttpBaseUrl(rawB, "SIMULATOR_B_BASE_URL"),
    serviceToken: token,
    readTimeoutMs: parseTimeoutMs(
      env.SIMULATOR_READ_TIMEOUT_MS,
      DEFAULT_READ_TIMEOUT_MS,
      "SIMULATOR_READ_TIMEOUT_MS",
    ),
    writeTimeoutMs: parseTimeoutMs(
      env.SIMULATOR_WRITE_TIMEOUT_MS,
      DEFAULT_WRITE_TIMEOUT_MS,
      "SIMULATOR_WRITE_TIMEOUT_MS",
    ),
    resetTimeoutMs: parseTimeoutMs(
      env.SIMULATOR_RESET_TIMEOUT_MS,
      DEFAULT_RESET_TIMEOUT_MS,
      "SIMULATOR_RESET_TIMEOUT_MS",
    ),
  };
}
