import {
  DEMO_RESET_JOB_NAME,
  demoResetOutboxPayloadSchema,
  PRICE_EXECUTION_JOB_NAME,
  PRICE_EXECUTION_QUEUE_NAME,
  priceExecutionOutboxPayloadSchema,
  type DemoResetOutboxPayload,
  type PriceExecutionOutboxPayload,
} from "@carilaba/domain";
import { Queue } from "bullmq";
import { Redis } from "ioredis";

export type WorkerOutboxJobPayload = PriceExecutionOutboxPayload | DemoResetOutboxPayload;

export interface QueueJobCountsSnapshot {
  readonly waiting: number;
  readonly active: number;
  readonly failed: number;
}

/**
 * Minimal queue port decouples OutboxPublisher & ExecutionSweeper from BullMQ/Redis
 * for fast deterministic unit testing while using real BullMQ + Redis 7 in runtime.
 */
export interface PriceExecutionQueuePort {
  enqueuePriceExecutionEvent(payload: PriceExecutionOutboxPayload): Promise<void>;
  enqueueDemoResetEvent(payload: DemoResetOutboxPayload): Promise<void>;
  hasActiveOrWaitingJob(eventId: string): Promise<boolean>;
  pingRedis(): Promise<boolean>;
  getQueueCounts?(): Promise<QueueJobCountsSnapshot | null>;
  close(): Promise<void>;
}

const PRODUCER_REDIS_TIMEOUT_MS = 2_000;

/**
 * Creates a BullMQ-compatible `ioredis` connection for the blocking `Worker` consumer
 * (`maxRetriesPerRequest: null` is required exclusively by BullMQ Worker).
 */
export function createWorkerRedisConnection(redisUrl: string): Redis {
  return new Redis(redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    lazyConnect: false,
  });
}

/**
 * Creates a fail-fast `ioredis` connection for BullMQ `Queue` producer & health probes (`PHE-B01`).
 * `enableOfflineQueue: false` guarantees `queue.add` and `redis.ping` NEVER buffer indefinitely
 * in memory during a Redis outage, preserving `R01` outbox backoff, responsive `/health/ready`,
 * and non-deadlocking shutdown.
 */
export function createProducerRedisConnection(redisUrl: string): Redis {
  const client = new Redis(redisUrl, {
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    enableReadyCheck: true,
    lazyConnect: false,
    connectTimeout: PRODUCER_REDIS_TIMEOUT_MS,
    commandTimeout: PRODUCER_REDIS_TIMEOUT_MS,
  });
  // Attach listener so transient Redis outages reject commands cleanly instead of unhandled error crashes.
  client.on("error", () => undefined);
  return client;
}

export class BullMqPriceExecutionQueue implements PriceExecutionQueuePort {
  private readonly redis: Redis;
  private readonly queue: Queue<WorkerOutboxJobPayload>;
  private readonly probeTimeoutMs: number;

  constructor(options: {
    readonly redisUrl: string;
    readonly queuePrefix?: string;
    readonly probeTimeoutMs?: number;
  }) {
    this.probeTimeoutMs = options.probeTimeoutMs ?? PRODUCER_REDIS_TIMEOUT_MS;
    this.redis = createProducerRedisConnection(options.redisUrl);
    this.queue = new Queue<WorkerOutboxJobPayload>(PRICE_EXECUTION_QUEUE_NAME, {
      connection: this.redis,
      prefix: options.queuePrefix ?? "carilaba",
      defaultJobOptions: {
        attempts: 1,
        removeOnComplete: 1_000,
        removeOnFail: 5_000,
      },
    });
  }

  public get rawQueue(): Queue<WorkerOutboxJobPayload> {
    return this.queue;
  }

  private async ensureProducerReady(): Promise<void> {
    if (this.redis.status === "ready") {
      return;
    }
    if (
      this.redis.status !== "connecting" &&
      this.redis.status !== "connect" &&
      this.redis.status !== "wait"
    ) {
      throw new Error(`Redis producer connection is not ready (status=${this.redis.status})`);
    }

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        this.redis.off("ready", onReady);
        this.redis.off("error", onError);
        this.redis.off("end", onEnd);
      };
      const onReady = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onError = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      const onEnd = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error("Redis producer connection closed before ready"));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error("Redis producer readiness timed out"));
      }, this.probeTimeoutMs);
      timer.unref?.();

      this.redis.once("ready", onReady);
      this.redis.once("error", onError);
      this.redis.once("end", onEnd);
    });
  }

  /**
   * Clears retained terminal (`completed` / `failed`) BullMQ jobs with the same `jobId` before
   * re-enqueueing so sweeper lost-job recovery (`R06`) is never silently dropped (`PHE-B02`).
   * Never removes `waiting`, `active`, `delayed`, or `prioritized` jobs.
   */
  private async clearTerminalJobIfPresent(jobId: string): Promise<void> {
    const existing = await this.queue.getJob(jobId);
    if (!existing) {
      return;
    }
    const state = await existing.getState();
    if (state === "failed" || state === "completed") {
      try {
        await existing.remove();
      } catch (error) {
        // Ignore benign race if another sweeper already removed the terminal job
        const stillExists = await this.queue.getJob(jobId);
        if (stillExists) {
          throw error;
        }
      }
    }
  }

  public async enqueuePriceExecutionEvent(payload: PriceExecutionOutboxPayload): Promise<void> {
    const validated = priceExecutionOutboxPayloadSchema.parse(payload);
    await this.ensureProducerReady();
    await this.clearTerminalJobIfPresent(validated.eventId);
    await this.queue.add(PRICE_EXECUTION_JOB_NAME, validated, {
      jobId: validated.eventId,
      attempts: 1,
    });
  }

  public async enqueueDemoResetEvent(payload: DemoResetOutboxPayload): Promise<void> {
    const validated = demoResetOutboxPayloadSchema.parse(payload);
    await this.ensureProducerReady();
    await this.clearTerminalJobIfPresent(validated.eventId);
    await this.queue.add(DEMO_RESET_JOB_NAME, validated, {
      jobId: validated.eventId,
      attempts: 1,
    });
  }

  public async hasActiveOrWaitingJob(eventId: string): Promise<boolean> {
    await this.ensureProducerReady();
    const job = await this.queue.getJob(eventId);
    if (!job) {
      return false;
    }
    const state = await job.getState();
    return (
      state === "waiting" || state === "active" || state === "delayed" || state === "prioritized"
    );
  }

  public async pingRedis(): Promise<boolean> {
    let timer: NodeJS.Timeout | null = null;
    try {
      const pingPromise = (async () => {
        await this.ensureProducerReady();
        const pong = await this.redis.ping();
        return pong === "PONG";
      })().catch(() => false);
      const timeoutPromise = new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), this.probeTimeoutMs);
        timer.unref?.();
      });
      return await Promise.race([pingPromise, timeoutPromise]);
    } catch {
      return false;
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  public async getQueueCounts(): Promise<QueueJobCountsSnapshot | null> {
    let timer: NodeJS.Timeout | null = null;
    try {
      const countsPromise = (async () => {
        await this.ensureProducerReady();
        const counts = await this.queue.getJobCounts("waiting", "active", "failed");
        return {
          waiting: counts.waiting ?? 0,
          active: counts.active ?? 0,
          failed: counts.failed ?? 0,
        };
      })().catch(() => null);
      const timeoutPromise = new Promise<QueueJobCountsSnapshot | null>((resolve) => {
        timer = setTimeout(() => resolve(null), this.probeTimeoutMs);
        timer.unref?.();
      });
      return await Promise.race([countsPromise, timeoutPromise]);
    } catch {
      return null;
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  public async obliterateForTests(): Promise<void> {
    await this.queue.obliterate({ force: true });
  }

  public async close(): Promise<void> {
    await this.queue.close();
    await this.redis.quit().catch(() => {
      this.redis.disconnect();
    });
  }
}
