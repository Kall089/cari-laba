import {
  getPrismaClient,
  PrismaDemoResetRepository,
  PrismaWorkerExecutionRepository,
  type PrismaClient,
} from "@carilaba/db";
import {
  DEMO_RESET_JOB_NAME,
  PRICE_EXECUTION_JOB_NAME,
  PRICE_EXECUTION_QUEUE_NAME,
  type DemoResetSimulatorPort,
} from "@carilaba/domain";
import {
  loadSimulatorClientConfig,
  SimulatorDemoResetAdapter,
  SimulatorHttpClient,
  SimulatorMarketplaceAdapter,
  type MarketplaceAdapter,
  type SimulatorControlAdapter,
} from "@carilaba/integrations";
import { Worker } from "bullmq";
import type { Redis } from "ioredis";

import { loadWorkerConfig, type WorkerRuntimeConfig } from "./config.ts";
import { WorkerHealthMonitor, type WorkerHealthSnapshot } from "./health/worker-health.ts";
import { logWorkerEvent } from "./logger.ts";
import { DemoResetProcessor } from "./processors/demo-reset-processor.ts";
import { PriceExecutionProcessor } from "./processors/price-execution-processor.ts";
import { OutboxPublisher } from "./publisher/outbox-publisher.ts";
import {
  BullMqPriceExecutionQueue,
  createWorkerRedisConnection,
  type WorkerOutboxJobPayload,
} from "./queues/price-execution-queue.ts";
import { UnknownExecutionReconciler } from "./reconciler/unknown-execution-reconciler.ts";
import { ExecutionSweeper } from "./sweeper/execution-sweeper.ts";

export interface CreateWorkerRuntimeOptions {
  readonly config?: WorkerRuntimeConfig;
  readonly prisma?: PrismaClient;
  readonly adapter?: MarketplaceAdapter;
  readonly demoResetSimulator?: DemoResetSimulatorPort;
  readonly now?: () => Date;
  readonly autoStartLoops?: boolean;
}

export interface PriceExecutionWorkerRuntime {
  readonly config: WorkerRuntimeConfig;
  readonly queue: BullMqPriceExecutionQueue;
  readonly bullWorker: Worker<WorkerOutboxJobPayload>;
  readonly publisher: OutboxPublisher;
  readonly sweeper: ExecutionSweeper;
  readonly reconciler: UnknownExecutionReconciler;
  readonly processor: PriceExecutionProcessor;
  readonly demoResetProcessor: DemoResetProcessor;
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
  let defaultControlAdapter: SimulatorControlAdapter | null = null;
  if (options.adapter) {
    adapter = options.adapter;
    if ("resetWorkspace" in options.adapter && "verifyResetReadBack" in options.adapter) {
      defaultControlAdapter = options.adapter as unknown as SimulatorControlAdapter;
    }
  } else {
    const simConfig = loadSimulatorClientConfig();
    if (!simConfig) {
      throw new Error(
        "Konfigurasi Simulator A/B (SIMULATOR_A_BASE_URL, SIMULATOR_B_BASE_URL, SIMULATOR_SERVICE_TOKEN) wajib disetel untuk menjalankan worker.",
      );
    }
    const simAdapter = new SimulatorMarketplaceAdapter(
      new SimulatorHttpClient(simConfig, {
        telemetryObserver: (entry) => {
          logWorkerEvent({
            level: "warn",
            event: "simulator_http_telemetry",
            message: entry,
          });
        },
      }),
    );
    adapter = simAdapter;
    defaultControlAdapter = simAdapter;
  }

  let demoResetSimulator: DemoResetSimulatorPort;
  if (options.demoResetSimulator) {
    demoResetSimulator = options.demoResetSimulator;
  } else if (defaultControlAdapter) {
    demoResetSimulator = new SimulatorDemoResetAdapter(defaultControlAdapter);
  } else {
    throw new Error(
      "demoResetSimulator wajib disetel bila adapter kustom tidak mengimplementasikan SimulatorControlAdapter.",
    );
  }

  const repo = new PrismaWorkerExecutionRepository(prisma);
  const demoResetRepo = new PrismaDemoResetRepository(prisma);
  const queue = new BullMqPriceExecutionQueue({
    redisUrl: config.redisUrl,
    queuePrefix: config.queuePrefix,
  });

  const health = new WorkerHealthMonitor({
    repo,
    queue,
    now,
    publisherStaleAfterMs: Math.max(30_000, config.outboxPollIntervalMs * 10),
    sweeperStaleAfterMs: Math.max(180_000, config.sweeperIntervalMs * 3),
    reconcilerStaleAfterMs: Math.max(30_000, (config.unknownReconcileIntervalMs ?? 5_000) * 6),
    trackLoopHeartbeats: options.autoStartLoops !== false,
  });
  const processor = new PriceExecutionProcessor({
    repo,
    adapter,
    leaseDurationMs: config.lockDurationMs,
    now,
  });
  const demoResetProcessor = new DemoResetProcessor({
    repo: demoResetRepo,
    simulator: demoResetSimulator,
    leaseDurationMs: config.lockDurationMs,
    now,
  });

  const publisher = new OutboxPublisher({
    repo,
    demoResetRepo,
    queue,
    pollIntervalMs: config.outboxPollIntervalMs,
    batchSize: config.outboxBatchSize,
    claimLeaseMs: config.outboxClaimLeaseMs,
    now,
    onTick: (ts) => health.recordPublisherTick(ts),
  });

  const sweeper = new ExecutionSweeper({
    repo,
    demoResetRepo,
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
  const bullWorker = new Worker<WorkerOutboxJobPayload>(
    PRICE_EXECUTION_QUEUE_NAME,
    async (job) => {
      if (job.name === DEMO_RESET_JOB_NAME) {
        await demoResetProcessor.processJobData(job.data);
      } else if (job.name === PRICE_EXECUTION_JOB_NAME) {
        await processor.processJobData(job.data);
      } else {
        logWorkerEvent({
          level: "warn",
          event: "worker_unknown_job_name",
          errorCode: "VALIDATION_ERROR",
          metadata: { jobName: job.name },
        });
      }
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
    const jobData = job?.data as Record<string, unknown> | undefined;
    logWorkerEvent({
      level: "error",
      event: "bullmq_job_failed",
      correlationId: typeof jobData?.correlationId === "string" ? jobData.correlationId : undefined,
      executionId: typeof jobData?.executionId === "string" ? jobData.executionId : undefined,
      eventId: typeof jobData?.eventId === "string" ? jobData.eventId : undefined,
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
    demoResetProcessor,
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
