import {
  computeOutboxBackoffMs,
  demoResetOutboxPayloadSchema,
  OUTBOX_CLAIM_LEASE_MS,
  OUTBOX_PUBLISHER_BATCH_SIZE,
  OUTBOX_PUBLISHER_POLL_MS,
  priceExecutionOutboxPayloadSchema,
  type DemoResetWorkerPersistencePort,
  type WorkerExecutionPersistencePort,
} from "@carilaba/domain";

import { logWorkerEvent } from "../logger.ts";
import type { PriceExecutionQueuePort } from "../queues/price-execution-queue.ts";

export interface OutboxPublisherOptions {
  readonly repo: WorkerExecutionPersistencePort;
  readonly demoResetRepo?: DemoResetWorkerPersistencePort;
  readonly queue: PriceExecutionQueuePort;
  readonly pollIntervalMs?: number;
  readonly batchSize?: number;
  readonly claimLeaseMs?: number;
  readonly now?: () => Date;
  readonly onTick?: (timestamp: Date) => void;
}

export interface OutboxPublishBatchSummary {
  readonly claimed: number;
  readonly published: number;
  readonly skippedNonQueued: number;
  readonly failed: number;
}

/**
 * Transactional Outbox Publisher (`T-CORE-11-INFRA`, `APPROVAL_EXECUTION_SPEC.md §6.4`).
 *
 * Guarantees:
 * - Claims pending due rows via PostgreSQL `FOR UPDATE SKIP LOCKED` + `claim_token`.
 * - Enqueues minimal `{ eventId, executionId }` payload with stable `jobId = eventId`.
 * - Marks `outbox.status = PUBLISHED` ONLY AFTER BullMQ enqueue ACK resolves.
 * - On Redis/queue outage (`R01`), retains `PENDING` with bounded exponential backoff so
 *   queued approvals automatically deliver once Redis recovers.
 */
export class OutboxPublisher {
  private readonly repo: WorkerExecutionPersistencePort;
  private readonly demoResetRepo?: DemoResetWorkerPersistencePort;
  private readonly queue: PriceExecutionQueuePort;
  private readonly pollIntervalMs: number;
  private readonly batchSize: number;
  private readonly claimLeaseMs: number;
  private readonly now: () => Date;
  private readonly onTick?: (timestamp: Date) => void;

  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private inFlightTick: Promise<OutboxPublishBatchSummary> | null = null;

  constructor(options: OutboxPublisherOptions) {
    this.repo = options.repo;
    this.demoResetRepo = options.demoResetRepo;
    this.queue = options.queue;
    this.pollIntervalMs = options.pollIntervalMs ?? OUTBOX_PUBLISHER_POLL_MS;
    this.batchSize = options.batchSize ?? OUTBOX_PUBLISHER_BATCH_SIZE;
    this.claimLeaseMs = options.claimLeaseMs ?? OUTBOX_CLAIM_LEASE_MS;
    this.now = options.now ?? (() => new Date());
    this.onTick = options.onTick;
  }

  public start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.scheduleNextTick();
  }

  public async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inFlightTick) {
      await this.inFlightTick.catch(() => undefined);
    }
  }

  private scheduleNextTick(): void {
    if (!this.running) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      this.inFlightTick = this.publishDueBatch()
        .catch((error: unknown) => {
          logWorkerEvent({
            level: "error",
            event: "outbox_publisher_tick_error",
            errorCode: "OUTBOX_PUBLISHER_ERROR",
            message: error instanceof Error ? error.message : String(error),
          });
          return { claimed: 0, published: 0, skippedNonQueued: 0, failed: 0 };
        })
        .finally(() => {
          this.inFlightTick = null;
          this.scheduleNextTick();
        });
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  public async publishDueBatch(): Promise<OutboxPublishBatchSummary> {
    const tickTime = this.now();
    this.onTick?.(tickTime);

    const claimedRows = await this.repo.claimDueOutboxBatch(
      this.batchSize,
      tickTime,
      this.claimLeaseMs,
    );

    let published = 0;
    let skippedNonQueued = 0;
    let failed = 0;

    for (const row of claimedRows) {
      // Skip enqueueing if execution is already non-QUEUED or from an older reset epoch
      if (row.executionStatus !== "QUEUED" || row.executionResetEpoch !== row.workspaceResetEpoch) {
        await this.repo.markOutboxPublished(
          row.workspaceId,
          row.eventId,
          row.claimToken,
          this.now(),
        );
        skippedNonQueued += 1;
        continue;
      }

      try {
        const payload = priceExecutionOutboxPayloadSchema.parse({
          eventId: row.eventId,
          executionId: row.executionId,
          ...(row.correlationId ? { correlationId: row.correlationId } : {}),
        });

        await this.queue.enqueuePriceExecutionEvent(payload);

        const marked = await this.repo.markOutboxPublished(
          row.workspaceId,
          row.eventId,
          row.claimToken,
          this.now(),
        );

        if (marked) {
          published += 1;
          logWorkerEvent({
            event: "outbox_event_published",
            ...(row.correlationId ? { correlationId: row.correlationId } : {}),
            workspaceId: row.workspaceId,
            executionId: row.executionId,
            eventId: row.eventId,
          });
        }
      } catch (error) {
        failed += 1;
        const nextDelayMs = computeOutboxBackoffMs(row.attempts + 1);
        const nextAttemptAt = new Date(this.now().getTime() + nextDelayMs);

        await this.repo.markOutboxPublishFailure(
          row.workspaceId,
          row.eventId,
          row.claimToken,
          "QUEUE_PUBLISH_FAILED",
          nextAttemptAt,
        );

        logWorkerEvent({
          level: "warn",
          event: "outbox_event_publish_failed",
          ...(row.correlationId ? { correlationId: row.correlationId } : {}),
          workspaceId: row.workspaceId,
          executionId: row.executionId,
          eventId: row.eventId,
          errorCode: "QUEUE_PUBLISH_FAILED",
          message: error instanceof Error ? error.message : String(error),
          metadata: {
            attempts: row.attempts + 1,
            nextAttemptAt: nextAttemptAt.toISOString(),
          },
        });
      }
    }

    let claimedTotal = claimedRows.length;

    if (this.demoResetRepo) {
      const resetRows = await this.demoResetRepo.claimDueDemoResetOutboxBatch(
        this.batchSize,
        tickTime,
        this.claimLeaseMs,
      );
      claimedTotal += resetRows.length;

      for (const resetRow of resetRows) {
        if (resetRow.demoResetStatus !== "RESETTING") {
          await this.demoResetRepo.markDemoResetOutboxPublished(
            resetRow.workspaceId,
            resetRow.eventId,
            resetRow.claimToken,
            this.now(),
          );
          skippedNonQueued += 1;
          continue;
        }

        try {
          const payload = demoResetOutboxPayloadSchema.parse({
            eventId: resetRow.eventId,
            demoResetId: resetRow.demoResetId,
            resetId: resetRow.resetId,
          });

          await this.queue.enqueueDemoResetEvent(payload);

          const marked = await this.demoResetRepo.markDemoResetOutboxPublished(
            resetRow.workspaceId,
            resetRow.eventId,
            resetRow.claimToken,
            this.now(),
          );

          if (marked) {
            published += 1;
            logWorkerEvent({
              event: "demo_reset_outbox_published",
              workspaceId: resetRow.workspaceId,
              eventId: resetRow.eventId,
              metadata: {
                demoResetId: resetRow.demoResetId,
                resetId: resetRow.resetId,
              },
            });
          }
        } catch (error) {
          failed += 1;
          const nextDelayMs = computeOutboxBackoffMs(resetRow.attempts + 1);
          const nextAttemptAt = new Date(this.now().getTime() + nextDelayMs);

          await this.demoResetRepo.markDemoResetOutboxPublishFailure(
            resetRow.workspaceId,
            resetRow.eventId,
            resetRow.claimToken,
            "QUEUE_PUBLISH_FAILED",
            nextAttemptAt,
          );

          logWorkerEvent({
            level: "warn",
            event: "demo_reset_outbox_publish_failed",
            workspaceId: resetRow.workspaceId,
            eventId: resetRow.eventId,
            errorCode: "QUEUE_PUBLISH_FAILED",
            message: error instanceof Error ? error.message : String(error),
            metadata: {
              demoResetId: resetRow.demoResetId,
              attempts: resetRow.attempts + 1,
              nextAttemptAt: nextAttemptAt.toISOString(),
            },
          });
        }
      }
    }

    return {
      claimed: claimedTotal,
      published,
      skippedNonQueued,
      failed,
    };
  }
}
