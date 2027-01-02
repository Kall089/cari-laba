import { randomUUID } from "node:crypto";

import {
  classifyUnknownReconcileReadBack,
  evaluateUnknownReconciliationSchedule,
  formatIdrToString,
  parsePositiveIdrString,
  UNKNOWN_RECONCILE_LEASE_MS,
  UNKNOWN_RECONCILE_POLL_MS,
  verificationEvidenceSchema,
  type ClaimedUnknownExecutionContext,
  type IdrAmount,
  type VerificationEvidence,
  type WorkerExecutionPersistencePort,
} from "@carilaba/domain";
import {
  isIntegrationError,
  type IntegrationCallContext,
  type MarketplaceAdapter,
  type ObservedPrice,
} from "@carilaba/integrations";

import { logWorkerEvent } from "../logger.ts";

export interface UnknownExecutionReconcilerOptions {
  readonly repo: WorkerExecutionPersistencePort;
  readonly adapter: MarketplaceAdapter;
  readonly pollIntervalMs?: number;
  readonly batchSize?: number;
  readonly leaseDurationMs?: number;
  readonly now?: () => Date;
  readonly onTick?: (timestamp: Date) => void;
}

export interface UnknownReconcileCycleSummary {
  readonly scanned: number;
  readonly claimed: number;
  readonly waited: number;
  readonly verified: number;
  readonly failed: number;
  readonly stale: number;
  readonly unverifiedQuarantined: number;
  readonly keptUnknown: number;
}

function parseObservedPriceIdr(rawPrice: string | null): IdrAmount | null {
  if (rawPrice === null) {
    return null;
  }
  return parsePositiveIdrString(rawPrice, "observedPrice");
}

function toSafeNumberEpoch(epoch: bigint): number {
  const num = Number(epoch);
  if (!Number.isSafeInteger(num) || num < 0) {
    throw new Error("resetEpoch di luar rentang integer aman.");
  }
  return num;
}

/**
 * Bounded Read-Back Reconciler for `UNKNOWN` Executions (`CORE-12`, `ADR-013`, `R03`, `CF03`).
 *
 * Guarantees:
 * - Polls every `5s` (`UNKNOWN_RECONCILE_POLL_MS`) with bounded schedule `t = 0 / 20 / 40s`
 *   until `verifyBy = unknownAt + 60s`.
 * - Evaluates schedule BEFORE calling `adapter.getPrice`: past `verifyBy` transitions directly
 *   to `UNVERIFIED` quarantine with 0 extra provider GET calls.
 * - NEVER calls `adapter.updatePrice` (strictly read-only; zero blind write retries).
 * - On timeout ambiguity without explicit provider proof that prior write stopped, keeps `UNKNOWN`
 *   until `verifyBy` elapses, then quarantines ONLY that listing (`UNVERIFIED_QUARANTINE`).
 */
export class UnknownExecutionReconciler {
  private readonly repo: WorkerExecutionPersistencePort;
  private readonly adapter: MarketplaceAdapter;
  private readonly pollIntervalMs: number;
  private readonly batchSize: number;
  private readonly leaseDurationMs: number;
  private readonly now: () => Date;
  private readonly onTick?: (timestamp: Date) => void;

  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private inFlightCycle: Promise<UnknownReconcileCycleSummary> | null = null;

  constructor(options: UnknownExecutionReconcilerOptions) {
    this.repo = options.repo;
    this.adapter = options.adapter;
    this.pollIntervalMs = options.pollIntervalMs ?? UNKNOWN_RECONCILE_POLL_MS;
    this.batchSize = options.batchSize ?? 20;
    this.leaseDurationMs = options.leaseDurationMs ?? UNKNOWN_RECONCILE_LEASE_MS;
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
      this.inFlightCycle = this.runReconcileCycle()
        .catch((error: unknown) => {
          logWorkerEvent({
            level: "error",
            event: "unknown_reconciler_cycle_error",
            errorCode: "RECONCILER_ERROR",
            message: error instanceof Error ? error.message : String(error),
          });
          return {
            scanned: 0,
            claimed: 0,
            waited: 0,
            verified: 0,
            failed: 0,
            stale: 0,
            unverifiedQuarantined: 0,
            keptUnknown: 0,
          };
        })
        .finally(() => {
          this.inFlightCycle = null;
          this.scheduleNextCycle();
        });
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  public async runReconcileCycle(): Promise<UnknownReconcileCycleSummary> {
    const tickTime = this.now();
    this.onTick?.(tickTime);

    const candidates = await this.repo.listUnknownExecutionsForReconcile(tickTime, this.batchSize);

    let claimedCount = 0;
    let waited = 0;
    let verified = 0;
    let failed = 0;
    let stale = 0;
    let unverifiedQuarantined = 0;
    let keptUnknown = 0;

    for (const candidate of candidates) {
      const leaseToken = randomUUID();
      const claimTime = this.now();
      const ctx = await this.repo.claimUnknownExecutionForReconcile({
        workspaceId: candidate.workspaceId,
        executionId: candidate.executionId,
        leaseToken,
        leaseDurationMs: this.leaseDurationMs,
        now: claimTime,
      });

      if (!ctx) {
        continue;
      }
      claimedCount += 1;

      const outcome = await this.reconcileClaimed(ctx);
      if (outcome === "WAITED") {
        waited += 1;
      } else if (outcome === "VERIFIED") {
        verified += 1;
      } else if (outcome === "FAILED") {
        failed += 1;
      } else if (outcome === "STALE") {
        stale += 1;
      } else if (outcome === "UNVERIFIED") {
        unverifiedQuarantined += 1;
      } else if (outcome === "KEPT_UNKNOWN") {
        keptUnknown += 1;
      }
    }

    return {
      scanned: candidates.length,
      claimed: claimedCount,
      waited,
      verified,
      failed,
      stale,
      unverifiedQuarantined,
      keptUnknown,
    };
  }

  private async reconcileClaimed(
    ctx: ClaimedUnknownExecutionContext,
  ): Promise<
    "WAITED" | "VERIFIED" | "FAILED" | "STALE" | "UNVERIFIED" | "KEPT_UNKNOWN" | "SKIPPED"
  > {
    const correlationId = ctx.correlationId ?? randomUUID();
    const evalTime = this.now();

    // Workspace epoch changed since UNKNOWN was recorded -> quarantine or stop without touching active epoch
    if (ctx.workspaceResetEpoch !== ctx.resetEpoch) {
      const expired = await this.repo.applyUnknownReconciliationDecision({
        action: "EXPIRE_UNVERIFIED",
        workspaceId: ctx.workspaceId,
        executionId: ctx.executionId,
        leaseToken: ctx.leaseToken,
        expectedResetEpoch: ctx.resetEpoch,
        completedCheckOffsetSec: null,
        observedPrice: null,
        readBackAt: null,
        providerRequestId: null,
        verificationEvidence: null,
        reason: "workspace_reset_epoch_berubah_saat_rekonsiliasi",
        correlationId,
        now: evalTime,
      });
      return expired.applied ? "UNVERIFIED" : "SKIPPED";
    }

    const schedule = evaluateUnknownReconciliationSchedule({
      unknownAt: ctx.unknownAt,
      verifyBy: ctx.verifyBy,
      now: evalTime,
      completedCheckOffsetsSec: ctx.completedCheckOffsetsSec,
    });

    if (schedule.action === "EXPIRE_UNVERIFIED") {
      // Past verifyBy -> immediately quarantine with 0 extra provider GET calls
      const result = await this.repo.applyUnknownReconciliationDecision({
        action: "EXPIRE_UNVERIFIED",
        workspaceId: ctx.workspaceId,
        executionId: ctx.executionId,
        leaseToken: ctx.leaseToken,
        expectedResetEpoch: ctx.resetEpoch,
        completedCheckOffsetSec: null,
        observedPrice: null,
        readBackAt: null,
        providerRequestId: null,
        verificationEvidence: null,
        reason: "verify_by_deadline_exceeded_without_proof",
        correlationId,
        now: evalTime,
      });

      if (result.applied) {
        logWorkerEvent({
          level: "warn",
          event: "unknown_execution_unverified_quarantined",
          correlationId,
          workspaceId: ctx.workspaceId,
          executionId: ctx.executionId,
          errorCode: "VERIFICATION_TIMEOUT",
          metadata: {
            completedCheckOffsetsSec: ctx.completedCheckOffsetsSec,
          },
        });
        return "UNVERIFIED";
      }
      return "SKIPPED";
    }

    if (schedule.action === "WAIT") {
      await this.repo.applyUnknownReconciliationDecision({
        action: "KEEP_UNKNOWN",
        workspaceId: ctx.workspaceId,
        executionId: ctx.executionId,
        leaseToken: ctx.leaseToken,
        expectedResetEpoch: ctx.resetEpoch,
        completedCheckOffsetSec: null,
        observedPrice: null,
        readBackAt: null,
        providerRequestId: null,
        verificationEvidence: null,
        correlationId,
        now: evalTime,
      });
      return "WAITED";
    }

    // schedule.action === "CHECK_DUE" -> read-only getPrice (NEVER updatePrice!)
    const adapterCtx: IntegrationCallContext = {
      workspaceId: ctx.workspaceId,
      provider: ctx.provider,
      resetEpoch: toSafeNumberEpoch(ctx.resetEpoch),
      correlationId,
    };

    let observed: ObservedPrice;
    try {
      observed = await this.adapter.getPrice(adapterCtx, {
        externalListingId: ctx.externalListingId,
        externalVariantId: ctx.externalVariantId,
      });
    } catch (error) {
      const afterReadNow = this.now();
      const timedOut = afterReadNow.getTime() >= ctx.verifyBy.getTime();
      const safeErrorCode = isIntegrationError(error)
        ? error.normalized.code
        : "PROVIDER_UNAVAILABLE";

      if (timedOut) {
        const res = await this.repo.applyUnknownReconciliationDecision({
          action: "EXPIRE_UNVERIFIED",
          workspaceId: ctx.workspaceId,
          executionId: ctx.executionId,
          leaseToken: ctx.leaseToken,
          expectedResetEpoch: ctx.resetEpoch,
          completedCheckOffsetSec: schedule.dueOffsetSec,
          observedPrice: null,
          readBackAt: null,
          providerRequestId: null,
          verificationEvidence: null,
          reason: `read_back_failed_at_deadline_${safeErrorCode}`,
          correlationId,
          now: afterReadNow,
        });
        return res.applied ? "UNVERIFIED" : "SKIPPED";
      }

      const res = await this.repo.applyUnknownReconciliationDecision({
        action: "KEEP_UNKNOWN",
        workspaceId: ctx.workspaceId,
        executionId: ctx.executionId,
        leaseToken: ctx.leaseToken,
        expectedResetEpoch: ctx.resetEpoch,
        completedCheckOffsetSec: schedule.dueOffsetSec,
        observedPrice: null,
        readBackAt: null,
        providerRequestId: null,
        verificationEvidence: null,
        correlationId,
        now: afterReadNow,
      });
      logWorkerEvent({
        level: "warn",
        event: "unknown_reconcile_read_back_error",
        correlationId,
        workspaceId: ctx.workspaceId,
        executionId: ctx.executionId,
        errorCode: safeErrorCode,
        metadata: { dueOffsetSec: schedule.dueOffsetSec },
      });
      return res.applied ? "KEPT_UNKNOWN" : "SKIPPED";
    }

    const afterReadNow = this.now();
    const observedPriceIdr = parseObservedPriceIdr(observed.price);
    const decision = classifyUnknownReconcileReadBack({
      observedPrice: observedPriceIdr,
      expectedPrice: ctx.expectedPrice,
      targetPrice: ctx.targetPrice,
      observedResetEpoch: BigInt(observed.resetEpoch),
      expectedResetEpoch: ctx.resetEpoch,
      // Standard HTTP getPrice does NOT prove an in-flight ambiguous write has stopped (`CF03`)
      providerProvesPriorWriteStopped: false,
      now: afterReadNow,
      verifyBy: ctx.verifyBy,
    });

    const nextOffsets = Array.from(
      new Set([...ctx.completedCheckOffsetsSec, schedule.dueOffsetSec]),
    ).sort((a, b) => a - b);

    const evidence: VerificationEvidence = verificationEvidenceSchema.parse({
      source: "ADAPTER_GET_PRICE",
      listingId: ctx.listingId,
      connectionId: ctx.connectionId,
      observedPrice: observedPriceIdr !== null ? formatIdrToString(observedPriceIdr) : null,
      expectedPrice: formatIdrToString(ctx.expectedPrice),
      targetPrice: formatIdrToString(ctx.targetPrice),
      observedAt: observed.observedAt.toISOString(),
      providerRequestId: observed.providerRequestId,
      resetEpochObserved: observed.resetEpoch,
      comparisonResult:
        decision === "RESOLVE_VERIFIED"
          ? "MATCHED_TARGET"
          : decision === "RESOLVE_FAILED"
            ? "MATCHED_EXPECTED_EFFECT_STOPPED"
            : decision === "RESOLVE_STALE"
              ? "DRIFTED_STALE"
              : "AMBIGUOUS_UNKNOWN",
      reason: `reconcile_offset_${schedule.dueOffsetSec}s_${decision.toLowerCase()}`,
      verificationCheckOffsetsSec: nextOffsets,
    });

    if (decision === "RESOLVE_VERIFIED" && observedPriceIdr !== null) {
      const res = await this.repo.applyUnknownReconciliationDecision({
        action: "RESOLVE_VERIFIED",
        workspaceId: ctx.workspaceId,
        executionId: ctx.executionId,
        leaseToken: ctx.leaseToken,
        expectedResetEpoch: ctx.resetEpoch,
        observedPrice: observedPriceIdr,
        readBackAt: observed.observedAt,
        providerRequestId: observed.providerRequestId,
        verificationEvidence: evidence,
        correlationId,
        now: afterReadNow,
      });
      if (res.applied) {
        logWorkerEvent({
          event: "unknown_execution_reconciled_verified",
          correlationId,
          workspaceId: ctx.workspaceId,
          executionId: ctx.executionId,
          metadata: { dueOffsetSec: schedule.dueOffsetSec },
        });
        return "VERIFIED";
      }
      return "SKIPPED";
    }

    if (decision === "RESOLVE_FAILED") {
      const res = await this.repo.applyUnknownReconciliationDecision({
        action: "RESOLVE_FAILED",
        workspaceId: ctx.workspaceId,
        executionId: ctx.executionId,
        leaseToken: ctx.leaseToken,
        expectedResetEpoch: ctx.resetEpoch,
        observedPrice: observedPriceIdr,
        readBackAt: observed.observedAt,
        providerRequestId: observed.providerRequestId,
        errorCode: "PROVIDER_UNAVAILABLE",
        errorMessageSafe:
          "Rekonsiliasi memastikan perubahan harga sebelumnya gagal sebelum efek terjadi.",
        verificationEvidence: evidence,
        correlationId,
        now: afterReadNow,
      });
      return res.applied ? "FAILED" : "SKIPPED";
    }

    if (decision === "RESOLVE_STALE") {
      const res = await this.repo.applyUnknownReconciliationDecision({
        action: "RESOLVE_STALE",
        workspaceId: ctx.workspaceId,
        executionId: ctx.executionId,
        leaseToken: ctx.leaseToken,
        expectedResetEpoch: ctx.resetEpoch,
        observedPrice: observedPriceIdr,
        readBackAt: observed.observedAt,
        providerRequestId: observed.providerRequestId,
        verificationEvidence: evidence,
        correlationId,
        now: afterReadNow,
      });
      return res.applied ? "STALE" : "SKIPPED";
    }

    if (decision === "EXPIRE_UNVERIFIED") {
      const res = await this.repo.applyUnknownReconciliationDecision({
        action: "EXPIRE_UNVERIFIED",
        workspaceId: ctx.workspaceId,
        executionId: ctx.executionId,
        leaseToken: ctx.leaseToken,
        expectedResetEpoch: ctx.resetEpoch,
        completedCheckOffsetSec: schedule.dueOffsetSec,
        observedPrice: observedPriceIdr,
        readBackAt: observed.observedAt,
        providerRequestId: observed.providerRequestId,
        verificationEvidence: evidence,
        reason: "verify_by_deadline_reached_after_read_back_without_proof",
        correlationId,
        now: afterReadNow,
      });
      if (res.applied) {
        logWorkerEvent({
          level: "warn",
          event: "unknown_execution_unverified_quarantined",
          correlationId,
          workspaceId: ctx.workspaceId,
          executionId: ctx.executionId,
          errorCode: "VERIFICATION_TIMEOUT",
          metadata: { completedCheckOffsetsSec: nextOffsets },
        });
        return "UNVERIFIED";
      }
      return "SKIPPED";
    }

    const res = await this.repo.applyUnknownReconciliationDecision({
      action: "KEEP_UNKNOWN",
      workspaceId: ctx.workspaceId,
      executionId: ctx.executionId,
      leaseToken: ctx.leaseToken,
      expectedResetEpoch: ctx.resetEpoch,
      completedCheckOffsetSec: schedule.dueOffsetSec,
      observedPrice: observedPriceIdr,
      readBackAt: observed.observedAt,
      providerRequestId: observed.providerRequestId,
      verificationEvidence: evidence,
      correlationId,
      now: afterReadNow,
    });
    return res.applied ? "KEPT_UNKNOWN" : "SKIPPED";
  }
}
