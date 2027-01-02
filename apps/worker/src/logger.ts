import {
  parseLogLevel,
  redactUnknownValue,
  scrubSensitiveText,
  shouldEmitLogLevel,
  type LogLevel,
} from "@carilaba/domain";

export type WorkerLogLevel = LogLevel;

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

export type WorkerLogObserver = (serializedJson: string, entry: WorkerLogEntry) => void;

let workerLogObserver: WorkerLogObserver | null = null;

export function setWorkerLogObserver(observer: WorkerLogObserver | null): void {
  workerLogObserver = observer;
}

export function serializeWorkerLog(entry: WorkerLogEntry): string {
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
    ...(entry.message ? { message: scrubSensitiveText(entry.message) } : {}),
    ...(entry.metadata ? { metadata: redactUnknownValue(entry.metadata) } : {}),
  };

  return JSON.stringify(record);
}

export function logWorkerEvent(entry: WorkerLogEntry): void {
  const level = entry.level ?? "info";
  const configuredLevel = parseLogLevel(process.env.LOG_LEVEL);
  const line = serializeWorkerLog(entry);

  if (workerLogObserver) {
    workerLogObserver(line, entry);
  }

  if (!shouldEmitLogLevel(configuredLevel, level)) {
    return;
  }

  if (level === "error" || level === "fatal" || level === "warn") {
    console.error(line);
  } else {
    console.log(line);
  }
}
