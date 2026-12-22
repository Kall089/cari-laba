import { redactSensitiveText } from "@carilaba/integrations";

export type WorkerLogLevel = "info" | "warn" | "error";

export interface WorkerLogEntry {
  readonly level?: WorkerLogLevel;
  readonly event: string;
  readonly correlationId?: string;
  readonly workspaceId?: string;
  readonly executionId?: string;
  readonly eventId?: string;
  readonly errorCode?: string;
  readonly message?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (depth > 4) {
    return "[TRUNCATED]";
  }
  if (typeof value === "string") {
    return redactSensitiveText(value);
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeValue(item, depth + 1));
  }
  if (value !== null && typeof value === "object") {
    const clean: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      const lowered = key.toLowerCase();
      if (
        lowered.includes("token") ||
        lowered.includes("secret") ||
        lowered.includes("password") ||
        lowered.includes("authorization") ||
        lowered.includes("cookie") ||
        lowered.includes("apikey") ||
        lowered.includes("api_key")
      ) {
        clean[key] = "[REDACTED]";
      } else {
        clean[key] = sanitizeValue(nested, depth + 1);
      }
    }
    return clean;
  }
  return value;
}

export function logWorkerEvent(entry: WorkerLogEntry): void {
  const level = entry.level ?? "info";
  const record = {
    ts: new Date().toISOString(),
    service: "carilaba-worker",
    level,
    event: entry.event,
    ...(entry.correlationId ? { correlationId: entry.correlationId } : {}),
    ...(entry.workspaceId ? { workspaceId: entry.workspaceId } : {}),
    ...(entry.executionId ? { executionId: entry.executionId } : {}),
    ...(entry.eventId ? { eventId: entry.eventId } : {}),
    ...(entry.errorCode ? { errorCode: entry.errorCode } : {}),
    ...(entry.message ? { message: redactSensitiveText(entry.message) } : {}),
    ...(entry.metadata ? { metadata: sanitizeValue(entry.metadata) } : {}),
  };

  const line = JSON.stringify(record);
  if (level === "error" || level === "warn") {
    console.error(line);
  } else {
    console.log(line);
  }
}
