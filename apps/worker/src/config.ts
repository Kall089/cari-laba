import {
  LOST_QUEUE_JOB_THRESHOLD_MS,
  OUTBOX_CLAIM_LEASE_MS,
  OUTBOX_PUBLISHER_BATCH_SIZE,
  OUTBOX_PUBLISHER_POLL_MS,
  UNKNOWN_RECONCILE_LEASE_MS,
  UNKNOWN_RECONCILE_POLL_MS,
  WORKER_DEFAULT_CONCURRENCY,
  WORKER_LEASE_DURATION_MS,
  WORKER_SWEEPER_INTERVAL_MS,
} from "@carilaba/domain";
import { assertRealMarketplaceWriteDisabled } from "@carilaba/integrations";
import { z } from "zod";

const positiveIntFromEnv = (fallback: number, min: number, max: number) =>
  z.preprocess((raw) => {
    if (raw === undefined || raw === null || raw === "") {
      return fallback;
    }
    const parsed = Number.parseInt(String(raw).trim(), 10);
    return Number.isSafeInteger(parsed) ? parsed : raw;
  }, z.number().int().min(min).max(max));

const workerConfigSchema = z
  .object({
    redisUrl: z.string().url("REDIS_URL harus berupa URL Redis yang valid."),
    queuePrefix: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(/^[a-zA-Z0-9:_-]+$/, "WORKER_QUEUE_PREFIX mengandung karakter tidak valid."),
    concurrency: z.number().int().min(1).max(32),
    lockDurationMs: z.number().int().min(5_000).max(300_000),
    outboxPollIntervalMs: z.number().int().min(100).max(60_000),
    outboxBatchSize: z.number().int().min(1).max(100),
    outboxClaimLeaseMs: z.number().int().min(5_000).max(300_000),
    sweeperIntervalMs: z.number().int().min(1_000).max(300_000),
    lostJobThresholdMs: z.number().int().min(1_000).max(300_000),
    unknownReconcileIntervalMs: z.number().int().min(200).max(60_000).optional(),
    unknownReconcileBatchSize: z.number().int().min(1).max(100).optional(),
    unknownReconcileLeaseMs: z.number().int().min(2_000).max(120_000).optional(),
    healthPort: z.number().int().min(1).max(65_535).nullable(),
    healthHost: z.string().trim().min(1).max(120),
  })
  .strict();

export type WorkerRuntimeConfig = z.infer<typeof workerConfigSchema>;

function isLocalhostHostname(hostname: string): boolean {
  const lowered = hostname.toLowerCase();
  return (
    lowered === "localhost" ||
    lowered === "127.0.0.1" ||
    lowered === "::1" ||
    lowered === "[::1]" ||
    lowered === "0.0.0.0" ||
    lowered.endsWith(".localhost")
  );
}

function resolveWorkerRedisUrl(env: Readonly<Record<string, string | undefined>>): string {
  const nodeEnv = env.NODE_ENV?.trim();
  const isLocalDevOrTest = nodeEnv === "development" || nodeEnv === "test";
  const rawRedisUrl = env.REDIS_URL?.trim();

  const candidate =
    rawRedisUrl && rawRedisUrl.length > 0
      ? rawRedisUrl
      : isLocalDevOrTest
        ? "redis://127.0.0.1:6379"
        : "";
  if (!candidate) {
    throw new Error("REDIS_URL wajib diatur di luar environment development/test.");
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error("REDIS_URL harus berupa URL Redis yang valid.");
  }

  if (parsed.protocol !== "redis:" && parsed.protocol !== "rediss:") {
    throw new Error("REDIS_URL wajib menggunakan protokol redis:// atau rediss://.");
  }

  if (!isLocalDevOrTest) {
    if (isLocalhostHostname(parsed.hostname)) {
      throw new Error("REDIS_URL tidak boleh mengarah ke localhost di luar development/test.");
    }
    const isPrivateRailwayHost = parsed.hostname.toLowerCase().endsWith(".railway.internal");
    if (parsed.protocol !== "rediss:" && !isPrivateRailwayHost) {
      throw new Error(
        "REDIS_URL di luar development/test wajib menggunakan TLS (rediss://) atau jaringan privat Railway.",
      );
    }
  }

  return candidate;
}

export function loadWorkerConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): WorkerRuntimeConfig {
  assertRealMarketplaceWriteDisabled(env);

  const rawHealthPort = env.WORKER_HEALTH_PORT?.trim();
  const parsedHealthPort =
    rawHealthPort && rawHealthPort.length > 0 ? Number.parseInt(rawHealthPort, 10) : null;

  return workerConfigSchema.parse({
    redisUrl: resolveWorkerRedisUrl(env),
    queuePrefix: env.WORKER_QUEUE_PREFIX?.trim() || "carilaba",
    concurrency: positiveIntFromEnv(WORKER_DEFAULT_CONCURRENCY, 1, 32).parse(
      env.WORKER_CONCURRENCY,
    ),
    lockDurationMs: positiveIntFromEnv(WORKER_LEASE_DURATION_MS, 5_000, 300_000).parse(
      env.WORKER_LOCK_DURATION_MS,
    ),
    outboxPollIntervalMs: positiveIntFromEnv(OUTBOX_PUBLISHER_POLL_MS, 100, 60_000).parse(
      env.OUTBOX_POLL_INTERVAL_MS,
    ),
    outboxBatchSize: positiveIntFromEnv(OUTBOX_PUBLISHER_BATCH_SIZE, 1, 100).parse(
      env.OUTBOX_BATCH_SIZE,
    ),
    outboxClaimLeaseMs: positiveIntFromEnv(OUTBOX_CLAIM_LEASE_MS, 5_000, 300_000).parse(
      env.OUTBOX_CLAIM_LEASE_MS,
    ),
    sweeperIntervalMs: positiveIntFromEnv(WORKER_SWEEPER_INTERVAL_MS, 1_000, 300_000).parse(
      env.SWEEPER_INTERVAL_MS,
    ),
    lostJobThresholdMs: positiveIntFromEnv(LOST_QUEUE_JOB_THRESHOLD_MS, 1_000, 300_000).parse(
      env.LOST_QUEUE_JOB_THRESHOLD_MS,
    ),
    unknownReconcileIntervalMs: positiveIntFromEnv(UNKNOWN_RECONCILE_POLL_MS, 200, 60_000).parse(
      env.UNKNOWN_RECONCILE_INTERVAL_MS,
    ),
    unknownReconcileBatchSize: positiveIntFromEnv(20, 1, 100).parse(
      env.UNKNOWN_RECONCILE_BATCH_SIZE,
    ),
    unknownReconcileLeaseMs: positiveIntFromEnv(UNKNOWN_RECONCILE_LEASE_MS, 2_000, 120_000).parse(
      env.UNKNOWN_RECONCILE_LEASE_MS,
    ),
    healthPort: parsedHealthPort,
    healthHost: env.WORKER_HEALTH_HOST?.trim() || "127.0.0.1",
  });
}
