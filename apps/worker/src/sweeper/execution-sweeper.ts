import {
  demoResetOutboxPayloadSchema,
  LOST_QUEUE_JOB_THRESHOLD_MS,
  OUTBOX_CLAIM_LEASE_MS,
  priceExecutionOutboxPayloadSchema,
  WORKER_SWEEPER_INTERVAL_MS,
  type DemoResetWorkerPersistencePort,
  type WorkerExecutionPersistencePort,
} from "@carilaba/domain";

import { logWorkerEvent } from "../logger.ts";
import type { PriceExecutionQueuePort } from "../queues/price-execution-queue.ts";

export interface ExecutionSweeperOptions {
  readonly repo: WorkerExecutionPersistencePort;
  readonly demoResetRepo?: DemoResetWorkerPersistencePort;
  readonly queue: PriceExecutionQueuePort;
  readonly sweepIntervalMs?: number;
  readonly claimLeaseMs?: number;
  readonly lostJobThresholdMs?: number;
  readonly batchSize?: number;
  readonly now?: () => Date;
  readonly onTick?: (timestamp: Date) => void;
}

export interface ExecutionSweepSummary {
  readonly expiredQueuedCount: number;
  readonly expiredRetryableFailedCount: number;
  readonly expiredLeaseUnknownCount: number;
  readonly releasedOutboxClaimsCount: number;
  readonly recoveredLostJobsCount: number;
  readonly failedExpiredDemoResetsCount?: number;
  readonly recoveredDemoResetLeasesCount?: number;
  readonly recoveredLostDemoResetJobsCount?: number;
}

/**
 * Periodic Lease, Deadline & Outbox Recovery Sweeper (`T-CORE-11-INFRA`, `APPROVAL_EXECUTION_SPEC.md §6.8`).
 *
 * Guarantees:
 * - Expires `QUEUED` executions past `executeBy` with 0 external writes (`R09`).
 * - Transitions expired-lease `EXECUTING` executions safely to `UNKNOWN` (`UNKNOWN_RECONCILING`)
 *   instead of blind write retry (`§8.1`).
 * - Releases stale `outbox.claim_token` leases (`R02` publisher crash recovery).
 * - Re-enqueues `QUEUED` executions whose Redis/BullMQ job disappeared after `PUBLISHED` ACK (`R06`).
 */
export class ExecutionSweeper {
  private readonly repo: WorkerExecutionPersistencePort;
  private readonly demoResetRepo?: DemoResetWorkerPersistencePort;
  private readonly queue: PriceExecutionQueuePort;
  private readonly sweepIntervalMs: number;
  private readonly claimLeaseMs: number;
  private readonly lostJobThresholdMs: number;
  private readonly batchSize: number;
  private readonly now: () => Date;
  private readonly onTick?: (timestamp: Date) => void;

  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private inFlightCycle: Promise<ExecutionSweepSummary> | null = null;

  constructor(options: ExecutionSweeperOptions) {
    this.repo = options.repo;
    this.demoResetRepo = options.demoResetRepo;
    this.queue = options.queue;
    this.sweepIntervalMs = options.sweepIntervalMs ?? WORKER_SWEEPER_INTERVAL_MS;
    this.claimLeaseMs = options.claimLeaseMs ?? OUTBOX_CLAIM_LEASE_MS;
    this.lostJobThresholdMs = options.lostJobThresholdMs ?? LOST_QUEUE_JOB_THRESHOLD_MS;
    this.batchSize = options.batchSize ?? 50;
    this.now = options.now ?? (() => new Date());
    this.onTick = options.onTick;
  }

  public start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.scheduleNextCycle();
  }

  public async stop(): Promise<void> {
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.inFlightCycle) {
      await this.inFlightCycle.catch(() => undefined);
    }
  }

  private scheduleNextCycle(): void {
    if (!this.running) {
      return;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      this.inFlightCycle = this.runSweepCycle()
        .catch((error: unknown) => {
          logWorkerEvent({
            level: "error",
            event: "execution_sweeper_cycle_error",
            errorCode: "SWEEPER_ERROR",
            message: error instanceof Error ? error.message : String(error),
          });
          return {
            expiredQueuedCount: 0,
            expiredRetryableFailedCount: 0,
            expiredLeaseUnknownCount: 0,
            releasedOutboxClaimsCount: 0,
            recoveredLostJobsCount: 0,
          };
        })
        .finally(() => {
          this.inFlightCycle = null;
          this.scheduleNextCycle();
        });
    }, this.sweepIntervalMs);
    this.timer.unref?.();
  }

  public async runSweepCycle(): Promise<ExecutionSweepSummary> {
    const tickTime = this.now();
    this.onTick?.(tickTime);

    const expiredQueuedCount = await this.repo.expirePastDeadlineQueuedExecutions(
      tickTime,
      this.batchSize,
    );

    const expiredRetryableFailedCount = await this.repo.expirePastDeadlineRetryableFailedExecutions(
      tickTime,
      this.batchSize,
    );

    const expiredLeaseUnknownCount = await this.repo.transitionExpiredExecutionLeasesToUnknown(
      tickTime,
      this.batchSize,
    );

    const releasedOutboxClaimsCount = await this.repo.releaseStaleOutboxClaims(
      tickTime,
      this.claimLeaseMs,
    );

    const publishedBefore = new Date(tickTime.getTime() - this.lostJobThresholdMs);
    const lostCandidates = await this.repo.listQueuedExecutionsWithPublishedOutboxOlderThan(
      tickTime,
      publishedBefore,
      this.batchSize,
    );

    let recoveredLostJobsCount = 0;
    for (const candidate of lostCandidates) {
      try {
        const existsInQueue = await this.queue.hasActiveOrWaitingJob(candidate.eventId);
        if (existsInQueue) {
          continue;
        }

        const payload = priceExecutionOutboxPayloadSchema.parse({
          eventId: candidate.eventId,
          executionId: candidate.executionId,
          ...(candidate.correlationId ? { correlationId: candidate.correlationId } : {}),
        });
        await this.queue.enqueuePriceExecutionEvent(payload);
        recoveredLostJobsCount += 1;

        logWorkerEvent({
          level: "warn",
          event: "sweeper_recovered_lost_queue_job",
          ...(candidate.correlationId ? { correlationId: candidate.correlationId } : {}),
          workspaceId: candidate.workspaceId,
          executionId: candidate.executionId,
          eventId: candidate.eventId,
        });
      } catch (error) {
        logWorkerEvent({
          level: "warn",
          event: "sweeper_lost_job_recovery_failed",
          workspaceId: candidate.workspaceId,
          executionId: candidate.executionId,
          eventId: candidate.eventId,
          errorCode: "QUEUE_PUBLISH_FAILED",
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }

    let failedExpiredDemoResetsCount = 0;
    let recoveredDemoResetLeasesCount = 0;
    let recoveredLostDemoResetJobsCount = 0;

    if (this.demoResetRepo) {
      failedExpiredDemoResetsCount = await this.demoResetRepo.failExpiredDemoResets(
        tickTime,
        this.batchSize,
      );

      const recoveredLeases = await this.demoResetRepo.recoverExpiredDemoResetLeases(
        tickTime,
        this.batchSize,
      );
      recoveredDemoResetLeasesCount = recoveredLeases.length;
      for (const recovered of recoveredLeases) {
        logWorkerEvent({
          level: "warn",
          event: "sweeper_recovered_demo_reset_lease",
          workspaceId: recovered.workspaceId,
          eventId: recovered.eventId,
          metadata: {
            demoResetId: recovered.demoResetId,
            resetId: recovered.resetId,
          },
        });
      }

      const lostResetCandidates =
        await this.demoResetRepo.listResettingWithPublishedOutboxOlderThan(
          tickTime,
          publishedBefore,
          this.batchSize,
        );
      for (const candidate of lostResetCandidates) {
        try {
          const existsInQueue = await this.queue.hasActiveOrWaitingJob(candidate.eventId);
          if (existsInQueue) {
            continue;
          }
          const payload = demoResetOutboxPayloadSchema.parse({
            eventId: candidate.eventId,
            demoResetId: candidate.demoResetId,
            resetId: candidate.resetId,
          });
          await this.queue.enqueueDemoResetEvent(payload);
          recoveredLostDemoResetJobsCount += 1;
          logWorkerEvent({
            level: "warn",
            event: "sweeper_recovered_lost_demo_reset_job",
            workspaceId: candidate.workspaceId,
            eventId: candidate.eventId,
            metadata: { demoResetId: candidate.demoResetId, resetId: candidate.resetId },
          });
        } catch (error) {
          logWorkerEvent({
            level: "warn",
            event: "sweeper_lost_demo_reset_recovery_failed",
            workspaceId: candidate.workspaceId,
            eventId: candidate.eventId,
            errorCode: "QUEUE_PUBLISH_FAILED",
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }

    if (
      expiredQueuedCount > 0 ||
      expiredRetryableFailedCount > 0 ||
      expiredLeaseUnknownCount > 0 ||
      releasedOutboxClaimsCount > 0 ||
      recoveredLostJobsCount > 0 ||
      failedExpiredDemoResetsCount > 0 ||
      recoveredDemoResetLeasesCount > 0 ||
      recoveredLostDemoResetJobsCount > 0
    ) {
      logWorkerEvent({
        event: "execution_sweeper_cycle_completed",
        metadata: {
          expiredQueuedCount,
          expiredRetryableFailedCount,
          expiredLeaseUnknownCount,
          releasedOutboxClaimsCount,
          recoveredLostJobsCount,
          ...(this.demoResetRepo
            ? {
                failedExpiredDemoResetsCount,
                recoveredDemoResetLeasesCount,
                recoveredLostDemoResetJobsCount,
              }
            : {}),
        },
      });
    }

    if (this.demoResetRepo) {
      return {
        expiredQueuedCount,
        expiredRetryableFailedCount,
        expiredLeaseUnknownCount,
        releasedOutboxClaimsCount,
        recoveredLostJobsCount,
        failedExpiredDemoResetsCount,
        recoveredDemoResetLeasesCount,
        recoveredLostDemoResetJobsCount,
      };
    }

    return {
      expiredQueuedCount,
      expiredRetryableFailedCount,
      expiredLeaseUnknownCount,
      releasedOutboxClaimsCount,
      recoveredLostJobsCount,
    };
  }
}
