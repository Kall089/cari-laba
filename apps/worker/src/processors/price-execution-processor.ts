import { randomUUID } from "node:crypto";

import {
  classifyPostWriteOutcome,
  classifyPreWritePriceObservation,
  formatIdrToString,
  MAX_EXECUTION_ATTEMPTS,
  parsePositiveIdrString,
  priceExecutionOutboxPayloadSchema,
  verificationEvidenceSchema,
  WORKER_LEASE_DURATION_MS,
  type ClaimedExecutionContext,
  type ErrorCode,
  type IdrAmount,
  type PostWriteReadBackResult,
  type VerificationEvidence,
  type WorkerExecutionPersistencePort,
} from "@carilaba/domain";
import {
  isIntegrationError,
  mapIntegrationErrorToAppError,
  type IntegrationCallContext,
  type MarketplaceAdapter,
  type ObservedPrice,
  type PriceWriteResult,
} from "@carilaba/integrations";

import { logWorkerEvent } from "../logger.ts";

export interface PriceExecutionProcessorOptions {
  readonly repo: WorkerExecutionPersistencePort;
  readonly adapter: MarketplaceAdapter;
  readonly leaseDurationMs?: number;
  readonly now?: () => Date;
}

export type PriceExecutionJobOutcome =
  | { readonly status: "INVALID_PAYLOAD" }
  | { readonly status: "NOT_FOUND" }
  | { readonly status: "DUPLICATE_IGNORED"; readonly currentStatus: string }
  | { readonly status: "DEFERRED_RESETTING" }
  | { readonly status: "EXPIRED" }
  | { readonly status: "ABORTED_PRECONDITION"; readonly executionStatus: "FAILED" | "STALE" }
  | { readonly status: "VERIFIED"; readonly skippedWrite: boolean }
  | { readonly status: "FAILED"; readonly canRetry: boolean }
  | { readonly status: "STALE" }
  | { readonly status: "UNKNOWN" }
  | { readonly status: "LEASE_LOST" };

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
 * 7-Step Controlled Price Execution Processor (`T-CORE-11-EXEC`, `ADR-012`,
 * `APPROVAL_EXECUTION_SPEC.md §7.1–7.10`).
 *
 * Guarantees:
 * - Reloads ALL authoritative approval, scope, price, cost, capability, and epoch data from PostgreSQL.
 * - Never holds DB transactions/locks across outbound HTTP calls.
 * - Serializes per-listing processing in-process (`Map<workspaceId:listingId, Promise>`) in addition
 *   to PostgreSQL row locking & active listing reservations.
 * - Enforces mandatory read-before-write (`getPrice`) and mandatory authoritative post-write read-back
 *   (`ACCEPTED` NEVER becomes `VERIFIED` without read-back proving `targetPrice` on matching epoch).
 * - Never blind-retries `UNKNOWN` outcomes (`TIMEOUT_AFTER_WRITE`).
 */
export class PriceExecutionProcessor {
  private readonly repo: WorkerExecutionPersistencePort;
  private readonly adapter: MarketplaceAdapter;
  private readonly leaseDurationMs: number;
  private readonly now: () => Date;
  private readonly listingLocks = new Map<string, Promise<void>>();

  constructor(options: PriceExecutionProcessorOptions) {
    this.repo = options.repo;
    this.adapter = options.adapter;
    this.leaseDurationMs = options.leaseDurationMs ?? WORKER_LEASE_DURATION_MS;
    this.now = options.now ?? (() => new Date());
  }

  private async withListingLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.listingLocks.get(key) ?? Promise.resolve();
    let releaseCurrent: () => void = () => undefined;
    const current = new Promise<void>((resolve) => {
      releaseCurrent = resolve;
    });
    const chained = previous.then(() => current);
    this.listingLocks.set(key, chained);

    await previous;
    try {
      return await fn();
    } finally {
      releaseCurrent();
      if (this.listingLocks.get(key) === chained) {
        this.listingLocks.delete(key);
      }
    }
  }

  public async processJobData(rawJobData: unknown): Promise<PriceExecutionJobOutcome> {
    const parsed = priceExecutionOutboxPayloadSchema.safeParse(rawJobData);
    if (!parsed.success) {
      logWorkerEvent({
        level: "warn",
        event: "worker_job_invalid_payload",
        errorCode: "VALIDATION_ERROR",
      });
      return { status: "INVALID_PAYLOAD" };
    }

    const { eventId, executionId } = parsed.data;
    const correlationId = parsed.data.correlationId ?? randomUUID();

    // Steps 1 & 2: Short PG TX — Claim QUEUED -> EXECUTING, lease, revalidate authority & snapshots, create ExecutionAttempt
    const claim = await this.repo.claimExecutionForProcessing({
      executionId,
      leaseDurationMs: this.leaseDurationMs,
      correlationId,
      now: this.now(),
    });

    if (claim.outcome === "NOT_FOUND") {
      logWorkerEvent({
        level: "warn",
        event: "worker_execution_not_found",
        correlationId,
        executionId,
        eventId,
      });
      return { status: "NOT_FOUND" };
    }

    if (claim.outcome === "ALREADY_CLAIMED_OR_TERMINAL") {
      logWorkerEvent({
        event: "worker_duplicate_job_ignored",
        correlationId,
        executionId,
        eventId,
        metadata: { currentStatus: claim.currentStatus },
      });
      return { status: "DUPLICATE_IGNORED", currentStatus: claim.currentStatus };
    }

    if (claim.outcome === "DEFER_WORKSPACE_RESETTING") {
      logWorkerEvent({
        level: "warn",
        event: "worker_deferred_workspace_resetting",
        correlationId,
        executionId,
        eventId,
      });
      return { status: "DEFERRED_RESETTING" };
    }

    if (claim.outcome === "EXPIRED_BEFORE_CLAIM") {
      logWorkerEvent({
        event: "worker_execution_expired_before_claim",
        correlationId,
        executionId,
        eventId,
      });
      return { status: "EXPIRED" };
    }

    if (claim.outcome === "ABORTED_PRECONDITION") {
      logWorkerEvent({
        level: "warn",
        event: "worker_execution_aborted_precondition",
        correlationId,
        executionId,
        eventId,
        errorCode: claim.errorCode,
        metadata: { status: claim.status },
      });
      return { status: "ABORTED_PRECONDITION", executionStatus: claim.status };
    }

    const ctx = claim.context;
    const lockKey = `${ctx.workspaceId}:${ctx.listingId}`;
    return this.withListingLock(lockKey, () => this.executeClaimed(ctx, correlationId, eventId));
  }

  private async executeClaimed(
    ctx: ClaimedExecutionContext,
    correlationId: string,
    eventId: string,
  ): Promise<PriceExecutionJobOutcome> {
    const adapterCtx: IntegrationCallContext = {
      workspaceId: ctx.workspaceId,
      provider: ctx.provider,
      resetEpoch: toSafeNumberEpoch(ctx.resetEpoch),
      correlationId,
    };

    // Step 3: Authoritative read-before-write (`getPrice` outside DB transaction)
    let preWriteObserved: ObservedPrice;
    try {
      preWriteObserved = await this.adapter.getPrice(adapterCtx, {
        externalListingId: ctx.externalListingId,
        externalVariantId: ctx.externalVariantId,
      });
    } catch (error) {
      // Read failed BEFORE any write was attempted -> confirmed 0 side effects -> safe FAILED
      const now = this.now();
      const mappedError = isIntegrationError(error)
        ? mapIntegrationErrorToAppError(error.normalized)
        : null;
      const errorCode: ErrorCode = mappedError?.code ?? "PROVIDER_UNAVAILABLE";
      const retryHint = isIntegrationError(error) ? error.normalized.retryHint : "SAFE_READ_RETRY";
      const canRetry =
        retryHint !== "NEVER" &&
        retryHint !== "AFTER_REAUTH" &&
        ctx.attemptNumber < MAX_EXECUTION_ATTEMPTS &&
        now.getTime() < ctx.executeBy.getTime();

      const finalized = await this.repo.finalizeClaimedExecution({
        workspaceId: ctx.workspaceId,
        executionId: ctx.executionId,
        attemptId: ctx.attemptId,
        leaseToken: ctx.leaseToken,
        expectedResetEpoch: ctx.resetEpoch,
        executionStatus: "FAILED",
        attemptStatus: "FAILED",
        canRetry,
        observedPriceBefore: null,
        observedPriceAfter: null,
        readBackPrice: null,
        readBackAt: null,
        providerRequestId: isIntegrationError(error)
          ? (error.normalized.providerRequestId ?? null)
          : null,
        providerHttpStatus: null,
        errorCode,
        errorMessageSafe: isIntegrationError(error)
          ? error.normalized.safeMessage
          : "Gagal membaca harga aktual provider sebelum perubahan harga.",
        errorMetadata: {
          failedStep: "READ_BEFORE_WRITE",
          rawCode: isIntegrationError(error) ? error.normalized.code : "UNKNOWN",
        },
        verificationEvidence: null,
        unknownAt: null,
        verifyBy: null,
        correlationId,
        now,
      });

      if (!finalized.applied) {
        return { status: "LEASE_LOST" };
      }

      logWorkerEvent({
        level: "warn",
        event: "worker_read_before_write_failed",
        correlationId,
        workspaceId: ctx.workspaceId,
        executionId: ctx.executionId,
        eventId,
        errorCode,
        metadata: { canRetry, attemptNumber: ctx.attemptNumber },
      });
      return { status: "FAILED", canRetry };
    }

    const preWritePriceIdr = parseObservedPriceIdr(preWriteObserved.price);
    const preWriteDecision = classifyPreWritePriceObservation({
      observedPrice: preWritePriceIdr,
      observedResetEpoch: BigInt(preWriteObserved.resetEpoch),
      observedListingStatus: preWriteObserved.status,
      expectedPrice: ctx.expectedPrice,
      targetPrice: ctx.targetPrice,
      expectedResetEpoch: ctx.resetEpoch,
    });

    if (preWriteDecision.action === "ABORT_EPOCH_MISMATCH") {
      const now = this.now();
      const finalized = await this.repo.finalizeClaimedExecution({
        workspaceId: ctx.workspaceId,
        executionId: ctx.executionId,
        attemptId: ctx.attemptId,
        leaseToken: ctx.leaseToken,
        expectedResetEpoch: ctx.resetEpoch,
        executionStatus: "FAILED",
        attemptStatus: "FAILED",
        canRetry: false,
        observedPriceBefore: preWritePriceIdr,
        observedPriceAfter: null,
        readBackPrice: preWritePriceIdr,
        readBackAt: preWriteObserved.observedAt,
        providerRequestId: preWriteObserved.providerRequestId,
        providerHttpStatus: 200,
        errorCode: "RESET_EPOCH_MISMATCH",
        errorMessageSafe: "Epoch sesi demo pada provider sudah berubah sebelum write dijalankan.",
        errorMetadata: { failedStep: "READ_BEFORE_WRITE", reason: preWriteDecision.reason },
        verificationEvidence: null,
        unknownAt: null,
        verifyBy: null,
        correlationId,
        now,
      });
      return finalized.applied ? { status: "FAILED", canRetry: false } : { status: "LEASE_LOST" };
    }

    if (preWriteDecision.action === "VERIFY_WITHOUT_WRITE") {
      const now = this.now();
      const evidence: VerificationEvidence = verificationEvidenceSchema.parse({
        source: "PRE_WRITE_READ",
        listingId: ctx.listingId,
        connectionId: ctx.connectionId,
        observedPrice: formatIdrToString(ctx.targetPrice),
        expectedPrice: formatIdrToString(ctx.expectedPrice),
        targetPrice: formatIdrToString(ctx.targetPrice),
        observedAt: preWriteObserved.observedAt.toISOString(),
        providerRequestId: preWriteObserved.providerRequestId,
        resetEpochObserved: preWriteObserved.resetEpoch,
        comparisonResult: "MATCHED_TARGET",
        reason: preWriteDecision.reason,
      });

      const finalized = await this.repo.finalizeClaimedExecution({
        workspaceId: ctx.workspaceId,
        executionId: ctx.executionId,
        attemptId: ctx.attemptId,
        leaseToken: ctx.leaseToken,
        expectedResetEpoch: ctx.resetEpoch,
        executionStatus: "VERIFIED",
        attemptStatus: "VERIFIED",
        canRetry: false,
        observedPriceBefore: ctx.targetPrice,
        observedPriceAfter: ctx.targetPrice,
        readBackPrice: ctx.targetPrice,
        readBackAt: preWriteObserved.observedAt,
        providerRequestId: preWriteObserved.providerRequestId,
        providerHttpStatus: 200,
        errorCode: null,
        errorMessageSafe: null,
        errorMetadata: null,
        verificationEvidence: evidence,
        unknownAt: null,
        verifyBy: null,
        correlationId,
        now,
      });
      return finalized.applied
        ? { status: "VERIFIED", skippedWrite: true }
        : { status: "LEASE_LOST" };
    }

    if (preWriteDecision.action === "MARK_STALE") {
      const now = this.now();
      const evidence: VerificationEvidence = verificationEvidenceSchema.parse({
        source: "PRE_WRITE_READ",
        listingId: ctx.listingId,
        connectionId: ctx.connectionId,
        observedPrice: preWritePriceIdr !== null ? formatIdrToString(preWritePriceIdr) : null,
        expectedPrice: formatIdrToString(ctx.expectedPrice),
        targetPrice: formatIdrToString(ctx.targetPrice),
        observedAt: preWriteObserved.observedAt.toISOString(),
        providerRequestId: preWriteObserved.providerRequestId,
        resetEpochObserved: preWriteObserved.resetEpoch,
        comparisonResult: "DRIFTED_STALE",
        reason: preWriteDecision.reason,
      });

      const finalized = await this.repo.finalizeClaimedExecution({
        workspaceId: ctx.workspaceId,
        executionId: ctx.executionId,
        attemptId: ctx.attemptId,
        leaseToken: ctx.leaseToken,
        expectedResetEpoch: ctx.resetEpoch,
        executionStatus: "STALE",
        attemptStatus: "STALE",
        canRetry: false,
        observedPriceBefore: preWritePriceIdr,
        observedPriceAfter: preWritePriceIdr,
        readBackPrice: preWritePriceIdr,
        readBackAt: preWriteObserved.observedAt,
        providerRequestId: preWriteObserved.providerRequestId,
        providerHttpStatus: 200,
        errorCode: "STALE_PRICE",
        errorMessageSafe:
          "Harga aktual pada marketplace sudah berubah sebelum eksekusi dijalankan. Buat rekomendasi baru.",
        errorMetadata: { failedStep: "READ_BEFORE_WRITE", reason: preWriteDecision.reason },
        verificationEvidence: evidence,
        unknownAt: null,
        verifyBy: null,
        correlationId,
        now,
      });
      return finalized.applied ? { status: "STALE" } : { status: "LEASE_LOST" };
    }

    // Step 4: Record observedPriceBefore on ExecutionAttempt in short PG TX & re-verify lease/epoch/deadline BEFORE write
    const preWriteCommitted = await this.repo.recordPreWriteObservationOnAttempt({
      workspaceId: ctx.workspaceId,
      executionId: ctx.executionId,
      attemptId: ctx.attemptId,
      leaseToken: ctx.leaseToken,
      expectedResetEpoch: ctx.resetEpoch,
      observedPriceBefore: ctx.expectedPrice,
      now: this.now(),
    });
    if (!preWriteCommitted) {
      logWorkerEvent({
        level: "warn",
        event: "worker_aborted_before_write_lease_or_epoch_lost",
        correlationId,
        workspaceId: ctx.workspaceId,
        executionId: ctx.executionId,
        eventId,
      });
      return { status: "LEASE_LOST" };
    }

    // Step 5: Controlled price write via MarketplaceAdapter (outside DB TX)
    const writeResult: PriceWriteResult = await this.adapter.updatePrice(adapterCtx, {
      externalListingId: ctx.externalListingId,
      externalVariantId: ctx.externalVariantId,
      expectedPrice: formatIdrToString(ctx.expectedPrice),
      targetPrice: formatIdrToString(ctx.targetPrice),
      currencyCode: ctx.currencyCode,
      idempotencyKey: ctx.idempotencyKey,
      operationId: ctx.attemptId,
    });

    // Step 6: Mandatory authoritative read-back (`getPrice` outside DB TX)
    let readBack: PostWriteReadBackResult;
    try {
      const observedAfter = await this.adapter.getPrice(adapterCtx, {
        externalListingId: ctx.externalListingId,
        externalVariantId: ctx.externalVariantId,
      });
      readBack = {
        ok: true,
        observedPrice: parseObservedPriceIdr(observedAfter.price),
        observedResetEpoch: BigInt(observedAfter.resetEpoch),
        observedAt: observedAfter.observedAt,
        providerRequestId: observedAfter.providerRequestId,
      };
    } catch (error) {
      readBack = {
        ok: false,
        errorCode: isIntegrationError(error) ? error.normalized.code : "UPSTREAM_UNAVAILABLE",
        safeMessage: isIntegrationError(error)
          ? error.normalized.safeMessage
          : "Gagal membaca ulang harga aktual setelah write.",
      };
    }

    const now = this.now();
    const classification = classifyPostWriteOutcome({
      writeOutcome: writeResult.outcome,
      writeErrorCode: writeResult.outcome === "ACCEPTED" ? null : writeResult.error.code,
      writeConflictReason:
        writeResult.outcome === "ACCEPTED" ? null : (writeResult.error.conflictReason ?? null),
      writeOperationMayHaveApplied:
        writeResult.outcome === "ACCEPTED"
          ? false
          : (writeResult.error.operationMayHaveApplied ?? null),
      writeProviderRequestId: writeResult.providerRequestId ?? null,
      readBack,
      expectedPrice: ctx.expectedPrice,
      targetPrice: ctx.targetPrice,
      expectedResetEpoch: ctx.resetEpoch,
      attemptNumber: ctx.attemptNumber,
      executeBy: ctx.executeBy,
      now,
    });

    const evidence: VerificationEvidence | null = readBack.ok
      ? verificationEvidenceSchema.parse({
          source: "ADAPTER_GET_PRICE",
          listingId: ctx.listingId,
          connectionId: ctx.connectionId,
          observedPrice:
            readBack.observedPrice !== null ? formatIdrToString(readBack.observedPrice) : null,
          expectedPrice: formatIdrToString(ctx.expectedPrice),
          targetPrice: formatIdrToString(ctx.targetPrice),
          observedAt: readBack.observedAt.toISOString(),
          providerRequestId: readBack.providerRequestId,
          resetEpochObserved: Number(readBack.observedResetEpoch),
          comparisonResult: classification.comparisonResult,
          reason: classification.reason,
          ...(classification.executionStatus === "UNKNOWN"
            ? { verificationCheckOffsetsSec: [0] }
            : {}),
        })
      : null;

    const providerHttpStatus = writeResult.outcome === "ACCEPTED" ? 200 : null;

    const safeMessage =
      classification.executionStatus === "VERIFIED"
        ? null
        : writeResult.outcome !== "ACCEPTED"
          ? writeResult.error.safeMessage
          : !readBack.ok
            ? readBack.safeMessage
            : "Hasil perubahan harga tidak sesuai harga target saat read-back.";

    // Step 7: Short PG TX with lease-token CAS — persist attempt, execution, listing, reservation, & audit
    const finalized = await this.repo.finalizeClaimedExecution({
      workspaceId: ctx.workspaceId,
      executionId: ctx.executionId,
      attemptId: ctx.attemptId,
      leaseToken: ctx.leaseToken,
      expectedResetEpoch: ctx.resetEpoch,
      executionStatus: classification.executionStatus,
      attemptStatus: classification.attemptStatus,
      canRetry: classification.canRetry,
      observedPriceBefore: ctx.expectedPrice,
      observedPriceAfter: readBack.ok ? readBack.observedPrice : null,
      readBackPrice: classification.readBackPrice,
      readBackAt: classification.readBackAt,
      providerRequestId: classification.providerRequestId,
      providerHttpStatus,
      errorCode: classification.errorCode,
      errorMessageSafe: safeMessage,
      errorMetadata:
        classification.executionStatus === "VERIFIED"
          ? null
          : {
              failedStep: writeResult.outcome === "ACCEPTED" ? "READ_BACK" : "UPDATE_PRICE",
              writeOutcome: writeResult.outcome,
              reason: classification.reason,
            },
      verificationEvidence: evidence,
      unknownAt: classification.unknownAt,
      verifyBy: classification.verifyBy,
      correlationId,
      now,
    });

    if (!finalized.applied) {
      return { status: "LEASE_LOST" };
    }

    logWorkerEvent({
      level: classification.executionStatus === "VERIFIED" ? "info" : "warn",
      event: `worker_execution_${classification.executionStatus.toLowerCase()}`,
      correlationId,
      workspaceId: ctx.workspaceId,
      executionId: ctx.executionId,
      eventId,
      ...(classification.errorCode ? { errorCode: classification.errorCode } : {}),
      metadata: {
        attemptNumber: ctx.attemptNumber,
        canRetry: classification.canRetry,
        writeOutcome: writeResult.outcome,
        readBackOk: readBack.ok,
      },
    });

    if (classification.executionStatus === "VERIFIED") {
      return { status: "VERIFIED", skippedWrite: false };
    }
    if (classification.executionStatus === "FAILED") {
      return { status: "FAILED", canRetry: classification.canRetry };
    }
    if (classification.executionStatus === "STALE") {
      return { status: "STALE" };
    }
    return { status: "UNKNOWN" };
  }
}
