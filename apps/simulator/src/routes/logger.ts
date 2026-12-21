const SENSITIVE_KEY_PATTERN =
  /pass(word)?|token|secret|cookie|authorization|credential|api[-_]?key/i;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const CONN_URI_PATTERN = /\bpostgres(?:ql)?:\/\/[^\s"']+/gi;

function scrubString(input: string): string {
  return input
    .replace(BEARER_PATTERN, "Bearer [REDACTED]")
    .replace(CONN_URI_PATTERN, "postgresql://[REDACTED]");
}

function sanitize(value: unknown, depth = 0): unknown {
  if (depth > 4) {
    return "[TRUNCATED]";
  }
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === "string") {
    return scrubString(value);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitize(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEY_PATTERN.test(k) ? "[REDACTED]" : sanitize(v, depth + 1);
    }
    return out;
  }
  return "[UNSERIALIZABLE]";
}

export interface SimulatorLogEvent {
  readonly level: "info" | "warn" | "error";
  readonly event: string;
  readonly correlationId: string;
  readonly provider?: string;
  readonly workspaceId?: string;
  readonly statusCode?: number;
  readonly errorCode?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export type SimulatorLogObserver = (serializedJson: string, event: SimulatorLogEvent) => void;

export function emitSimulatorLog(
  event: SimulatorLogEvent,
  observer?: SimulatorLogObserver | null,
): void {
  const line = JSON.stringify(
    sanitize({
      ts: new Date().toISOString(),
      service: "carilaba-simulator",
      ...event,
    }),
  );

  if (observer) {
    observer(line, event);
  }

  if (process.env.NODE_ENV === "test") {
    return;
  }

  if (event.level === "error") {
    console.error(line);
  } else if (event.level === "warn") {
    console.warn(line);
  } else {
    console.info(line);
  }
}
