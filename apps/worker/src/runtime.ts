import { getPrismaClient, PrismaWorkerExecutionRepository, type PrismaClient } from "@carilaba/db";
import { PRICE_EXECUTION_QUEUE_NAME, type PriceExecutionOutboxPayload } from "@carilaba/domain";
import {
  loadSimulatorClientConfig,
  SimulatorHttpClient,
  SimulatorMarketplaceAdapter,
  type MarketplaceAdapter,
} from "@carilaba/integrations";
import { Worker } from "bullmq";
import type { Redis } from "ioredis";

import { loadWorkerConfig, type WorkerRuntimeConfig } from "./config.ts";
import { WorkerHealthMonitor, type WorkerHealthSnapshot } from "./health/worker-health.ts";
import { logWorkerEvent } from "./logger.ts";
import { PriceExecutionProcessor } from "./processors/price-execution-processor.ts";
import { OutboxPublisher } from "./publisher/outbox-publisher.ts";
import {
  BullMqPriceExecutionQueue,
  createWorkerRedisConnection,
} from "./queues/price-execution-queue.ts";
import { UnknownExecutionReconciler } from "./reconciler/unknown-execution-reconciler.ts";
import { ExecutionSweeper } from "./sweeper/execution-sweeper.ts";

export interface CreateWorkerRuntimeOptions {
  readonly config?: WorkerRuntimeConfig;
  readonly prisma?: PrismaClient;
  readonly adapter?: MarketplaceAdapter;
  readonly now?: () => Date;
  readonly autoStartLoops?: boolean;
}

export interface PriceExecutionWorkerRuntime {
  readonly config: WorkerRuntimeConfig;
  readonly queue: BullMqPriceExecutionQueue;
  readonly bullWorker: Worker<PriceExecutionOutboxPayload>;
  readonly publisher: OutboxPublisher;
  readonly sweeper: ExecutionSweeper;
  readonly reconciler: UnknownExecutionReconciler;
  readonly processor: PriceExecutionProcessor;
  readonly health: WorkerHealthMonitor;
  start(): Promise<void>;
  getHealthStatus(): Promise<WorkerHealthSnapshot>;
  stop(): Promise<void>;
}

/**
 * Composes the persistent CORE-11 Price Execution Worker process (`T-CORE-11-INFRA` + `T-CORE-11-EXEC`):
 * - BullMQ Queue + Worker (`price-execution`, `attempts=1`, `maxStalledCount=0`, `lockDuration=60s`, `concurrency=2`)
 * - Transactional OutboxPublisher (`~1s`)
 * - Lease/Deadline/Lost-Job ExecutionSweeper (`~60s`)
 * - 7-Step PriceExecutionProcessor
 * - Readiness & Heartbeat HealthMonitor + graceful shutdown
 */
export function createPriceExecutionWorkerRuntime(
  options: CreateWorkerRuntimeOptions = {},
): PriceExecutionWorkerRuntime {
  const config = options.config ?? loadWorkerConfig();
  const ownsPrisma = !options.prisma;
  const prisma = options.prisma ?? getPrismaClient();
  const now = options.now ?? (() => new Date());

  let adapter: MarketplaceAdapter;
  if (options.adapter) {
    adapter = options.adapter;
  } else {
    const simConfig = loadSimulatorClientConfig();
    if (!simConfig) {
      throw new Error(
        "Konfigurasi Simulator A/B (SIMULATOR_A_BASE_URL, SIMULATOR_B_BASE_URL, SIMULATOR_SERVICE_TOKEN) wajib disetel untuk menjalankan worker.",
      );
    }
    adapter = new SimulatorMarketplaceAdapter(new SimulatorHttpClient(simConfig));
  }

  const repo = new PrismaWorkerExecutionRepository(prisma);
  const queue = new BullMqPriceExecutionQueue({
    redisUrl: config.redisUrl,
    queuePrefix: config.queuePrefix,
  });

  const health = new WorkerHealthMonitor({ repo, queue, now });
  const processor = new PriceExecutionProcessor({
    repo,
    adapter,
    leaseDurationMs: config.lockDurationMs,
    now,
  });

  const publisher = new OutboxPublisher({
    repo,
    queue,
    pollIntervalMs: config.outboxPollIntervalMs,
    batchSize: config.outboxBatchSize,
    claimLeaseMs: config.outboxClaimLeaseMs,
    now,
    onTick: (ts) => health.recordPublisherTick(ts),
  });

  const sweeper = new ExecutionSweeper({
    repo,
    queue,
    sweepIntervalMs: config.sweeperIntervalMs,
    claimLeaseMs: config.outboxClaimLeaseMs,
    lostJobThresholdMs: config.lostJobThresholdMs,
    now,
    onTick: (ts) => health.recordSweeperTick(ts),
  });

  const reconciler = new UnknownExecutionReconciler({
    repo,
    adapter,
    ...(config.unknownReconcileIntervalMs !== undefined
      ? { pollIntervalMs: config.unknownReconcileIntervalMs }
      : {}),
    ...(config.unknownReconcileBatchSize !== undefined
      ? { batchSize: config.unknownReconcileBatchSize }
      : {}),
    ...(config.unknownReconcileLeaseMs !== undefined
      ? { leaseDurationMs: config.unknownReconcileLeaseMs }
      : {}),
    now,
    onTick: (ts) => health.recordReconcilerTick(ts),
  });

  const workerRedis: Redis = createWorkerRedisConnection(config.redisUrl);
  const bullWorker = new Worker<PriceExecutionOutboxPayload>(
    PRICE_EXECUTION_QUEUE_NAME,
    async (job) => {
      await processor.processJobData(job.data);
    },
    {
      connection: workerRedis,
      prefix: config.queuePrefix,
      concurrency: config.concurrency,
      lockDuration: config.lockDurationMs,
      maxStalledCount: 0,
      autorun: false,
    },
  );

  bullWorker.on("failed", (job, err) => {
    logWorkerEvent({
      level: "error",
      event: "bullmq_job_failed",
      executionId: job?.data?.executionId,
      eventId: job?.data?.eventId,
      errorCode: "WORKER_JOB_FAILED",
      message: err.message,
    });
  });

  bullWorker.on("error", (err) => {
    logWorkerEvent({
      level: "error",
      event: "bullmq_worker_error",
      errorCode: "WORKER_RUNTIME_ERROR",
      message: err.message,
    });
  });

  let started = false;
  let stopped = false;

  return {
    config,
    queue,
    bullWorker,
    publisher,
    sweeper,
    reconciler,
    processor,
    health,

    async start(): Promise<void> {
      if (started) {
        return;
      }
      started = true;
      await bullWorker.waitUntilReady();
      void bullWorker.run();

      if (options.autoStartLoops !== false) {
        publisher.start();
        sweeper.start();
        reconciler.start();
      }

      if (config.healthPort !== null) {
        await health.startHttpServer(config.healthHost, config.healthPort);
      }

      health.setState("READY");
      logWorkerEvent({
        event: "worker_runtime_started",
        metadata: {
          queue: PRICE_EXECUTION_QUEUE_NAME,
          concurrency: config.concurrency,
          lockDurationMs: config.lockDurationMs,
          outboxPollIntervalMs: config.outboxPollIntervalMs,
          sweeperIntervalMs: config.sweeperIntervalMs,
        },
      });
    },

    async getHealthStatus(): Promise<WorkerHealthSnapshot> {
      return health.checkHealth();
    },

    async stop(): Promise<void> {
      if (stopped) {
        return;
      }
      stopped = true;
      health.setState("STOPPING");

      await publisher.stop();
      await sweeper.stop();
      await reconciler.stop();
      await health.stopHttpServer();
      await bullWorker.close();
      await workerRedis.quit().catch(() => {
        workerRedis.disconnect();
      });
      await queue.close();
      if (ownsPrisma) {
        await prisma.$disconnect();
      }

      health.setState("STOPPED");
      logWorkerEvent({ event: "worker_runtime_stopped" });
    },
  };
}
