/**
 * Canonical zero-dependency structured log redaction and LOG_LEVEL gating (`CORE-15`, `ADR-015`).
 *
 * Shared across `apps/web`, `apps/worker`, and `packages/integrations` (`NFR-SEC-004`, `SEC-LOG-01`).
 */

export const LOG_LEVELS = ["debug", "info", "warn", "error", "fatal"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

const LOG_LEVEL_WEIGHT: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  fatal: 50,
};

export const SENSITIVE_KEY_PATTERN =
  /pass(word)?|token|secret|cookie|authorization|csrf|credential|api[-_]?key|x[-_]?goog[-_]?api[-_]?key|hash|email/i;

/**
 * Non-secret numeric LLM token-usage counters (e.g., `inputTokens`, `outputTokens`,
 * `thoughtsTokens`, `totalTokens`) that MUST remain visible in structured telemetry logs
 * (`PHF-OBS-01`, `MVP_CORE_MAXIMIZATION.md §12.6`) while all auth/session/CSRF/service/bare
 * `token` keys remain strictly redacted.
 */
const SAFE_NUMERIC_TOKEN_METRIC_KEY_PATTERN =
  /^(?:input|output|prompt|candidate|thoughts?|total|billable|estimated|cumulative|max)[_-]?tokens?$/i;

const BEARER_VALUE_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const GEMINI_API_KEY_PATTERN = /\bAIza[0-9A-Za-z_-]{20,}\b/g;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const SESSION_COOKIE_PATTERN = /\bcarilaba_session=[^;\s"'&]+/gi;
const GOOG_API_HEADER_PATTERN = /\bx-goog-api-key\s*[:=]\s*[^\s,"'&;]+/gi;
const CSRF_HEADER_PATTERN = /\bx-csrf-token\s*[:=]\s*[^\s,"'&;]+/gi;
const CONNECTION_URI_PATTERN =
  /\b(postgres(?:ql)?|redis|rediss|mysql|mongodb(?:\+srv)?):\/\/[^\s"']+/gi;
const SCRYPT_HASH_PATTERN = /\bscrypt\$\d+\$\d+\$\d+\$[0-9a-f]+\$[0-9a-f]+/gi;
const QUERY_SECRET_PATTERN =
  /([?&](?:key|api[_-]?key|token|access[_-]?token|refresh[_-]?token|secret|password|csrf)=)[^&\s"']+/gi;
const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

export function parseLogLevel(raw?: string): LogLevel {
  const normalized = raw?.trim().toLowerCase();
  if (
    normalized === "debug" ||
    normalized === "info" ||
    normalized === "warn" ||
    normalized === "error" ||
    normalized === "fatal"
  ) {
    return normalized;
  }
  return "info";
}

export function shouldEmitLogLevel(configuredLevel: LogLevel, messageLevel: LogLevel): boolean {
  return LOG_LEVEL_WEIGHT[messageLevel] >= LOG_LEVEL_WEIGHT[configuredLevel];
}

export function scrubSensitiveText(input: string, extraSecrets: readonly string[] = []): string {
  let result = input
    .replace(BEARER_VALUE_PATTERN, "Bearer [REDACTED]")
    .replace(GEMINI_API_KEY_PATTERN, "[REDACTED_API_KEY]")
    .replace(JWT_PATTERN, "[REDACTED_JWT]")
    .replace(SESSION_COOKIE_PATTERN, "carilaba_session=[REDACTED]")
    .replace(GOOG_API_HEADER_PATTERN, "x-goog-api-key=[REDACTED]")
    .replace(CSRF_HEADER_PATTERN, "x-csrf-token=[REDACTED]")
    .replace(CONNECTION_URI_PATTERN, "$1://[REDACTED]")
    .replace(SCRYPT_HASH_PATTERN, "[REDACTED_HASH]")
    .replace(QUERY_SECRET_PATTERN, "$1[REDACTED]")
    .replace(EMAIL_PATTERN, "[REDACTED_EMAIL]");

  for (const secret of extraSecrets) {
    if (secret && secret.length >= 4) {
      result = result.split(secret).join("[REDACTED]");
    }
  }

  return result;
}

export function redactUnknownValue(
  value: unknown,
  depth = 0,
  extraSecrets: readonly string[] = [],
): unknown {
  if (depth > 4) {
    return "[TRUNCATED]";
  }

  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value === "string") {
    return scrubSensitiveText(value, extraSecrets);
  }

  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }

  if (typeof value === "bigint") {
    return value.toString(10);
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (value instanceof Error) {
    const out: Record<string, unknown> = {
      name: value.name,
      message: scrubSensitiveText(value.message, extraSecrets),
    };
    if (value.cause !== undefined) {
      out.cause = redactUnknownValue(value.cause, depth + 1, extraSecrets);
    }
    return out;
  }

  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => redactUnknownValue(item, depth + 1, extraSecrets));
  }

  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (typeof entry === "number" && SAFE_NUMERIC_TOKEN_METRIC_KEY_PATTERN.test(key)) {
        out[key] = entry;
      } else if (SENSITIVE_KEY_PATTERN.test(key)) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = redactUnknownValue(entry, depth + 1, extraSecrets);
      }
    }
    return out;
  }

  return "[UNSERIALIZABLE]";
}
