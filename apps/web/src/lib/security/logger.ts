import {
  parseLogLevel,
  redactUnknownValue,
  shouldEmitLogLevel,
  type LogLevel,
} from "@carilaba/domain";

export interface SecurityLogEvent {
  readonly event: string;
  readonly requestId: string;
  readonly level?: LogLevel;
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
  const safeRecord = redactUnknownValue({
    ts: new Date().toISOString(),
    service: "carilaba-web",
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
  const level: LogLevel = payload.level ?? "info";
  const line = serializeSecurityLog(payload);
  if (securityLogObserver) {
    securityLogObserver(line, payload);
  }

  if (process.env.NODE_ENV === "test") {
    return;
  }

  const configuredLevel = parseLogLevel(process.env.LOG_LEVEL);
  if (!shouldEmitLogLevel(configuredLevel, level)) {
    return;
  }

  if (level === "error" || level === "fatal") {
    console.error(line);
  } else if (level === "warn") {
    console.warn(line);
  } else {
    console.info(line);
  }
}
