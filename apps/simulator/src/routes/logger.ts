const LOG_LEVEL_WEIGHT: Readonly<Record<SimulatorLogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  fatal: 50,
};

const SENSITIVE_KEY_PATTERN =
  /pass(word)?|token|secret|cookie|authorization|csrf|credential|api[-_]?key|x[-_]?goog[-_]?api[-_]?key|hash|email/i;
const SAFE_NUMERIC_TOKEN_METRIC_KEY_PATTERN =
  /^(?:input|output|prompt|candidate|thoughts?|total|billable|estimated|cumulative|max)[_-]?tokens?$/i;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const GEMINI_API_KEY_PATTERN = /\bAIza[0-9A-Za-z_-]{20,}\b/g;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const SESSION_COOKIE_PATTERN = /\bcarilaba_session=[^;\s"'&]+/gi;
const GOOG_API_HEADER_PATTERN = /\bx-goog-api-key\s*[:=]\s*[^\s,"'&;]+/gi;
const CSRF_HEADER_PATTERN = /\bx-csrf-token\s*[:=]\s*[^\s,"'&;]+/gi;
const CONN_URI_PATTERN = /\b(postgres(?:ql)?|redis|rediss|mysql|mongodb(?:\+srv)?):\/\/[^\s"']+/gi;
const SCRYPT_HASH_PATTERN = /\bscrypt\$\d+\$\d+\$\d+\$[0-9a-f]+\$[0-9a-f]+/gi;
const QUERY_SECRET_PATTERN =
  /([?&](?:key|api[_-]?key|token|access[_-]?token|refresh[_-]?token|secret|password|csrf)=)[^&\s"']+/gi;
const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

export type SimulatorLogLevel = "debug" | "info" | "warn" | "error" | "fatal";

function parseSimulatorLogLevel(raw?: string): SimulatorLogLevel {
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

export function scrubSimulatorSensitiveText(input: string): string {
  return input
    .replace(BEARER_PATTERN, "Bearer [REDACTED]")
    .replace(GEMINI_API_KEY_PATTERN, "[REDACTED_API_KEY]")
    .replace(JWT_PATTERN, "[REDACTED_JWT]")
    .replace(SESSION_COOKIE_PATTERN, "carilaba_session=[REDACTED]")
    .replace(GOOG_API_HEADER_PATTERN, "x-goog-api-key=[REDACTED]")
    .replace(CSRF_HEADER_PATTERN, "x-csrf-token=[REDACTED]")
    .replace(CONN_URI_PATTERN, "$1://[REDACTED]")
    .replace(SCRYPT_HASH_PATTERN, "[REDACTED_HASH]")
    .replace(QUERY_SECRET_PATTERN, "$1[REDACTED]")
    .replace(EMAIL_PATTERN, "[REDACTED_EMAIL]");
}

function sanitize(value: unknown, depth = 0): unknown {
  if (depth > 4) {
    return "[TRUNCATED]";
  }
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === "string") {
    return scrubSimulatorSensitiveText(value);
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
      message: scrubSimulatorSensitiveText(value.message),
    };
    if (value.cause !== undefined) {
      out.cause = sanitize(value.cause, depth + 1);
    }
    return out;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitize(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (typeof v === "number" && SAFE_NUMERIC_TOKEN_METRIC_KEY_PATTERN.test(k)) {
        out[k] = v;
      } else {
        out[k] = SENSITIVE_KEY_PATTERN.test(k) ? "[REDACTED]" : sanitize(v, depth + 1);
      }
    }
    return out;
  }
  return "[UNSERIALIZABLE]";
}

export interface SimulatorLogEvent {
  readonly level: SimulatorLogLevel;
  readonly event: string;
  readonly correlationId: string;
  readonly provider?: string;
  readonly workspaceId?: string;
  readonly statusCode?: number;
  readonly errorCode?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export type SimulatorLogObserver = (serializedJson: string, event: SimulatorLogEvent) => void;

export function serializeSimulatorLog(event: SimulatorLogEvent): string {
  return JSON.stringify(
    sanitize({
      ts: new Date().toISOString(),
      service: "carilaba-simulator",
      ...event,
    }),
  );
}

export function emitSimulatorLog(
  event: SimulatorLogEvent,
  observer?: SimulatorLogObserver | null,
): void {
  const line = serializeSimulatorLog(event);

  if (observer) {
    observer(line, event);
  }

  if (process.env.NODE_ENV === "test") {
    return;
  }

  const configuredLevel = parseSimulatorLogLevel(process.env.LOG_LEVEL);
  if (LOG_LEVEL_WEIGHT[event.level] < LOG_LEVEL_WEIGHT[configuredLevel]) {
    return;
  }

  if (event.level === "error" || event.level === "fatal") {
    console.error(line);
  } else if (event.level === "warn") {
    console.warn(line);
  } else {
    console.info(line);
  }
}
