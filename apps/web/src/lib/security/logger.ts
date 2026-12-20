const SENSITIVE_KEY_PATTERN =
  /pass(word)?|token|secret|cookie|authorization|csrf|credential|api[-_]?key|hash|email/i;

const BEARER_VALUE_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const CONNECTION_URI_PATTERN =
  /\b(postgres(?:ql)?|redis|rediss|mysql|mongodb(?:\+srv)?):\/\/[^\s"']+/gi;
const SCRYPT_HASH_PATTERN = /\bscrypt\$\d+\$\d+\$\d+\$[0-9a-f]+\$[0-9a-f]+/gi;

function scrubSensitiveString(input: string): string {
  return input
    .replace(BEARER_VALUE_PATTERN, "Bearer [REDACTED]")
    .replace(CONNECTION_URI_PATTERN, "$1://[REDACTED]")
    .replace(SCRYPT_HASH_PATTERN, "[REDACTED_HASH]");
}

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (depth > 4) {
    return "[TRUNCATED]";
  }

  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value === "string") {
    return scrubSensitiveString(value);
  }

  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeValue(item, depth + 1));
  }

  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = sanitizeValue(entry, depth + 1);
      }
    }
    return out;
  }

  return "[UNSERIALIZABLE]";
}

export interface SecurityLogEvent {
  readonly event: string;
  readonly requestId: string;
  readonly level?: "info" | "warn" | "error";
  readonly userId?: string;
  readonly workspaceId?: string;
  readonly sessionId?: string;
  readonly errorCode?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export type SecurityLogObserver = (serializedJson: string, payload: SecurityLogEvent) => void;

let securityLogObserver: SecurityLogObserver | null = null;

/**
 * Registers an optional in-process observer for structured security telemetry
 * (used by automated security tests to verify emitted events without stdout noise).
 */
export function setSecurityLogObserver(observer: SecurityLogObserver | null): void {
  securityLogObserver = observer;
}

export function serializeSecurityLog(payload: SecurityLogEvent): string {
  const safeRecord = sanitizeValue({
    ts: new Date().toISOString(),
    level: payload.level ?? "info",
    event: payload.event,
    requestId: payload.requestId,
    ...(payload.userId ? { userId: payload.userId } : {}),
    ...(payload.workspaceId ? { workspaceId: payload.workspaceId } : {}),
    ...(payload.sessionId ? { sessionId: payload.sessionId } : {}),
    ...(payload.errorCode ? { errorCode: payload.errorCode } : {}),
    ...(payload.metadata ? { metadata: payload.metadata } : {}),
  });

  return JSON.stringify(safeRecord);
}

export function logSecurityEvent(payload: SecurityLogEvent): void {
  const line = serializeSecurityLog(payload);
  if (securityLogObserver) {
    securityLogObserver(line, payload);
  }

  if (process.env.NODE_ENV === "test") {
    return;
  }

  if (payload.level === "error") {
    console.error(line);
  } else if (payload.level === "warn") {
    console.warn(line);
  } else {
    console.info(line);
  }
}
