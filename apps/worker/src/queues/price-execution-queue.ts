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

/**
 * Creates a BullMQ-compatible `ioredis` connection (`maxRetriesPerRequest: null`).
 */
export function createWorkerRedisConnection(redisUrl: string): Redis {
  return new Redis(redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    lazyConnect: false,
  });
}

export class BullMqPriceExecutionQueue implements PriceExecutionQueuePort {
  private readonly redis: Redis;
  private readonly queue: Queue<WorkerOutboxJobPayload>;

  constructor(options: { readonly redisUrl: string; readonly queuePrefix?: string }) {
    this.redis = createWorkerRedisConnection(options.redisUrl);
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

  public async enqueuePriceExecutionEvent(payload: PriceExecutionOutboxPayload): Promise<void> {
    const validated = priceExecutionOutboxPayloadSchema.parse(payload);
    await this.queue.add(PRICE_EXECUTION_JOB_NAME, validated, {
      jobId: validated.eventId,
      attempts: 1,
    });
  }

  public async enqueueDemoResetEvent(payload: DemoResetOutboxPayload): Promise<void> {
    const validated = demoResetOutboxPayloadSchema.parse(payload);
    await this.queue.add(DEMO_RESET_JOB_NAME, validated, {
      jobId: validated.eventId,
      attempts: 1,
    });
  }

  public async hasActiveOrWaitingJob(eventId: string): Promise<boolean> {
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
    try {
      const pong = await this.redis.ping();
      return pong === "PONG";
    } catch {
      return false;
    }
  }

  public async getQueueCounts(): Promise<QueueJobCountsSnapshot | null> {
    try {
      const counts = await this.queue.getJobCounts("waiting", "active", "failed");
      return {
        waiting: counts.waiting ?? 0,
        active: counts.active ?? 0,
        failed: counts.failed ?? 0,
      };
    } catch {
      return null;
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
