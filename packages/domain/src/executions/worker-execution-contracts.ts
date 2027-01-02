import type { ProviderCode } from "../catalog/catalog-contracts";
import type {
  ExecutionAttemptStatus,
  ExecutionStatus,
  ListingStatus,
  OutboxStatus,
} from "../enums/domain-enums";
import type { ErrorCode } from "../errors/app-error";
import {
  MAX_EXECUTION_ATTEMPTS,
  type AttemptNumber,
  type VerificationComparisonResult,
  type VerificationEvidence,
} from "../execution/execution-evidence";
import type { CurrencyCode, IdrAmount } from "../money/money-idr";
import type { OperationalMetricsSnapshotDto } from "../observability/health-contracts";

/**
 * CORE-11 Execution Runtime, Outbox Publisher, Sweeper, and 7-Step Processor
 * pure domain contracts (`ADR-012`, `APPROVAL_EXECUTION_SPEC.md §6–§8`).
 *
 * Strictly pure domain layer: zero ORM, BullMQ, ioredis, Next.js, or HTTP imports.
 */

export const PRICE_EXECUTION_QUEUE_NAME = "price-execution" as const;
export const PRICE_EXECUTION_JOB_NAME = "PRICE_EXECUTION_REQUESTED" as const;

/** Ratified final execution SLA on Simulator A/B fixtures (`ADR-012` / `OPEN-EXECUTION-SLA`). */
export const EXECUTION_FINAL_SLA_MS = 120_000;

export const WORKER_LEASE_DURATION_MS = 60_000;
export const WORKER_DEFAULT_CONCURRENCY = 2;

export const OUTBOX_PUBLISHER_POLL_MS = 1_000;
export const OUTBOX_CLAIM_LEASE_MS = 30_000;
export const OUTBOX_PUBLISHER_BATCH_SIZE = 20;
export const OUTBOX_BASE_RETRY_DELAY_MS = 1_000;
export const OUTBOX_MAX_RETRY_DELAY_MS = 60_000;

export const WORKER_SWEEPER_INTERVAL_MS = 60_000;
export const LOST_QUEUE_JOB_THRESHOLD_MS = 15_000;
export const UNKNOWN_VERIFICATION_WINDOW_MS = 60_000;

export const UNKNOWN_RECONCILE_POLL_MS = 5_000;
export const UNKNOWN_RECONCILE_OFFSETS_SEC = [0, 20, 40] as const;
export const UNKNOWN_RECONCILE_LEASE_MS = 15_000;

export type UnknownReconcileOffsetSec = (typeof UNKNOWN_RECONCILE_OFFSETS_SEC)[number];

export interface UnknownReconciliationScheduleInput {
  readonly unknownAt: Date;
  readonly verifyBy: Date;
  readonly now: Date;
  readonly completedCheckOffsetsSec: readonly number[];
}

export type UnknownReconciliationScheduleDecision =
  | { readonly action: "EXPIRE_UNVERIFIED" }
  | { readonly action: "CHECK_DUE"; readonly dueOffsetSec: UnknownReconcileOffsetSec }
  | { readonly action: "WAIT" };

/**
 * Pure bounded schedule evaluator for `UNKNOWN` execution reconciliation (`ADR-013`, `CF03`).
 *
 * Rules:
 * - Deadline `now >= verifyBy` ALWAYS returns `EXPIRE_UNVERIFIED` immediately BEFORE any provider GET.
 * - Otherwise picks the earliest offset in `[0, 20, 40]` not yet recorded in `completedCheckOffsetsSec`
 *   whose due timestamp (`unknownAt + offset * 1000`) has elapsed.
 * - If all offsets `[0, 20, 40]` are already completed and `now < verifyBy`, returns `WAIT` until
 *   `verifyBy` elapses (zero extra provider GET calls beyond the bounded 3-check schedule).
 */
export function evaluateUnknownReconciliationSchedule(
  input: UnknownReconciliationScheduleInput,
): UnknownReconciliationScheduleDecision {
  const nowMs = input.now.getTime();
  if (nowMs >= input.verifyBy.getTime()) {
    return { action: "EXPIRE_UNVERIFIED" };
  }

  const completed = new Set(input.completedCheckOffsetsSec);
  const unknownAtMs = input.unknownAt.getTime();
  for (const offsetSec of UNKNOWN_RECONCILE_OFFSETS_SEC) {
    if (completed.has(offsetSec)) {
      continue;
    }
    if (nowMs >= unknownAtMs + offsetSec * 1_000) {
      return { action: "CHECK_DUE", dueOffsetSec: offsetSec };
    }
    return { action: "WAIT" };
  }

  return { action: "WAIT" };
}

export interface UnknownReconcileReadBackInput {
  readonly observedPrice: IdrAmount | null;
  readonly expectedPrice: IdrAmount;
  readonly targetPrice: IdrAmount;
  readonly observedResetEpoch: bigint;
  readonly expectedResetEpoch: bigint;
  readonly providerProvesPriorWriteStopped: boolean;
  readonly now: Date;
  readonly verifyBy: Date;
}

export type UnknownReconcileReadBackAction =
  "RESOLVE_VERIFIED" | "RESOLVE_FAILED" | "RESOLVE_STALE" | "EXPIRE_UNVERIFIED" | "KEEP_UNKNOWN";

/**
 * Classifies a bounded read-only `getPrice` observation for an `UNKNOWN` execution (`R03`, `CF03`).
 *
 * Safety invariants:
 * - Only `observedPrice === targetPrice` on matching `expectedResetEpoch` resolves to `VERIFIED`.
 * - `observedPrice === expectedPrice` becomes `FAILED` ONLY when the provider explicitly proves
 *   the prior ambiguous write effect has stopped (`providerProvesPriorWriteStopped === true`).
 * - Drifted price (`!== expectedPrice && !== targetPrice`) becomes `STALE` ONLY when prior write stopped.
 * - Otherwise stays `UNKNOWN` until `verifyBy` elapses, then transitions to `UNVERIFIED` quarantine.
 */
export function classifyUnknownReconcileReadBack(
  input: UnknownReconcileReadBackInput,
): UnknownReconcileReadBackAction {
  const deadlineReached = input.now.getTime() >= input.verifyBy.getTime();

  if (input.observedResetEpoch !== input.expectedResetEpoch) {
    return deadlineReached ? "EXPIRE_UNVERIFIED" : "KEEP_UNKNOWN";
  }

  if (input.observedPrice !== null && input.observedPrice === input.targetPrice) {
    return "RESOLVE_VERIFIED";
  }

  if (
    input.observedPrice !== null &&
    input.observedPrice === input.expectedPrice &&
    input.providerProvesPriorWriteStopped
  ) {
    return "RESOLVE_FAILED";
  }

  if (
    input.observedPrice !== null &&
    input.observedPrice !== input.expectedPrice &&
    input.observedPrice !== input.targetPrice &&
    input.providerProvesPriorWriteStopped
  ) {
    return "RESOLVE_STALE";
  }

  return deadlineReached ? "EXPIRE_UNVERIFIED" : "KEEP_UNKNOWN";
}

/**
 * Computes bounded exponential backoff delay (ms) for outbox publish retries (`R01`).
 */
export function computeOutboxBackoffMs(attemptsAfterFailure: number): number {
  const safeAttempt = Math.max(1, Math.min(attemptsAfterFailure, 10));
  const computed = OUTBOX_BASE_RETRY_DELAY_MS * 2 ** (safeAttempt - 1);
  return Math.min(computed, OUTBOX_MAX_RETRY_DELAY_MS);
}

// ============================================================================
// Pure Pre-Write & Post-Write Classification (7-Step Processor)
// ============================================================================

export interface PreWritePriceObservationInput {
  readonly observedPrice: IdrAmount | null;
  readonly observedResetEpoch: bigint;
  readonly observedListingStatus: ListingStatus;
  readonly expectedPrice: IdrAmount;
  readonly targetPrice: IdrAmount;
  readonly expectedResetEpoch: bigint;
}

export type PreWritePriceDecision =
  | { readonly action: "ABORT_EPOCH_MISMATCH"; readonly reason: string }
  | { readonly action: "MARK_STALE"; readonly reason: string }
  | { readonly action: "VERIFY_WITHOUT_WRITE"; readonly reason: string }
  | { readonly action: "PROCEED_TO_WRITE" };

/**
 * Classifies Step 3 authoritative `getPrice` read-before-write observation
 * (`APPROVAL_EXECUTION_SPEC.md §7.5`, `A05`).
 */
export function classifyPreWritePriceObservation(
  input: PreWritePriceObservationInput,
): PreWritePriceDecision {
  if (input.observedResetEpoch !== input.expectedResetEpoch) {
    return {
      action: "ABORT_EPOCH_MISMATCH",
      reason: "reset_epoch_provider_berubah_sebelum_write",
    };
  }

  if (input.observedListingStatus !== "ACTIVE" || input.observedPrice === null) {
    return {
      action: "MARK_STALE",
      reason: "listing_tidak_aktif_atau_harga_kosong_pada_provider",
    };
  }

  if (input.observedPrice === input.targetPrice) {
    return {
      action: "VERIFY_WITHOUT_WRITE",
      reason: "harga_provider_sudah_sesuai_target_sebelum_write",
    };
  }

  if (input.observedPrice !== input.expectedPrice) {
    return {
      action: "MARK_STALE",
      reason: "harga_aktual_provider_berbeda_dari_expected_price",
    };
  }

  return { action: "PROCEED_TO_WRITE" };
}

export type PostWriteReadBackResult =
  | {
      readonly ok: true;
      readonly observedPrice: IdrAmount | null;
      readonly observedResetEpoch: bigint;
      readonly observedAt: Date;
      readonly providerRequestId: string;
    }
  | {
      readonly ok: false;
      readonly errorCode: string;
      readonly safeMessage: string;
    };

export interface PostWriteClassificationInput {
  readonly writeOutcome: "ACCEPTED" | "REJECTED" | "UNKNOWN";
  readonly writeErrorCode?: string | null;
  readonly writeConflictReason?: string | null;
  readonly writeOperationMayHaveApplied?: boolean | null;
  readonly writeProviderRequestId?: string | null;
  readonly readBack: PostWriteReadBackResult;
  readonly expectedPrice: IdrAmount;
  readonly targetPrice: IdrAmount;
  readonly expectedResetEpoch: bigint;
  readonly attemptNumber: AttemptNumber;
  readonly executeBy: Date;
  readonly now: Date;
}

export interface PostWriteClassificationResult {
  readonly executionStatus: "VERIFIED" | "FAILED" | "STALE" | "UNKNOWN";
  readonly attemptStatus: Extract<
    ExecutionAttemptStatus,
    "VERIFIED" | "FAILED" | "STALE" | "UNKNOWN"
  >;
  readonly canRetry: boolean;
  readonly comparisonResult: VerificationComparisonResult;
  readonly errorCode: ErrorCode | null;
  readonly reason: string;
  readonly readBackPrice: IdrAmount | null;
  readonly readBackAt: Date | null;
  readonly unknownAt: Date | null;
  readonly verifyBy: Date | null;
  readonly providerRequestId: string | null;
}

const MANUAL_RETRYABLE_WRITE_ERROR_CODES = new Set<string>([
  "PROVIDER_UNAVAILABLE",
  "UPSTREAM_UNAVAILABLE",
  "RATE_LIMITED",
  "TIMEOUT",
  "UPSTREAM_TIMEOUT",
  "NETWORK_ERROR",
]);

function mapWriteErrorCodeToAppErrorCode(rawCode: string | null | undefined): ErrorCode {
  switch (rawCode) {
    case "RESET_EPOCH_MISMATCH":
      return "RESET_EPOCH_MISMATCH";
    case "RATE_LIMITED":
      return "RATE_LIMITED";
    case "CAPABILITY_UNAVAILABLE":
      return "CAPABILITY_UNAVAILABLE";
    case "PRICE_OUT_OF_RANGE":
      return "PRICE_OUT_OF_RANGE";
    case "CONFLICT":
      return "STALE_PRICE";
    case "VALIDATION_ERROR":
      return "VALIDATION_ERROR";
    case "NOT_FOUND":
      return "NOT_FOUND";
    case "AUTH_EXPIRED":
    case "AUTH_REVOKED":
    case "PROVIDER_REJECTED":
    case "INTERNAL_ERROR":
    case "TIMEOUT":
    case "UPSTREAM_TIMEOUT":
    case "PROVIDER_UNAVAILABLE":
    case "UPSTREAM_UNAVAILABLE":
    case "NETWORK_ERROR":
    case "UNKNOWN_OUTCOME":
    default:
      return "PROVIDER_UNAVAILABLE";
  }
}

/**
 * Classifies Step 5 (`updatePrice`) + Step 6 (`getPrice` read-back) into the canonical
 * per-listing execution status (`APPROVAL_EXECUTION_SPEC.md §7.7–8.4`, `AGENTS.md §9`).
 *
 * Safety invariants:
 * - `ACCEPTED` NEVER produces `VERIFIED` unless authoritative read-back proves `observedPrice === targetPrice`
 *   on the matching `expectedResetEpoch`.
 * - `UNKNOWN` (e.g. `TIMEOUT_AFTER_WRITE`) ONLY resolves to `VERIFIED` if `t=0` read-back proves
 *   `observedPrice === targetPrice` on matching epoch; otherwise transitions to `UNKNOWN` with
 *   `unknownAt = now`, `verifyBy = now + 60s`, and `canRetry = false` (zero blind retry).
 * - `canRetry` is true ONLY on confirmed `FAILED` where `attemptNumber < 3`, `now < executeBy`,
 *   and `writeRetryHint !== "NEVER"`.
 */
export function classifyPostWriteOutcome(
  input: PostWriteClassificationInput,
): PostWriteClassificationResult {
  const canRetryWindowOpen =
    input.attemptNumber < MAX_EXECUTION_ATTEMPTS && input.now.getTime() < input.executeBy.getTime();
  const bestRequestId =
    (input.readBack.ok ? input.readBack.providerRequestId : null) ??
    input.writeProviderRequestId ??
    null;

  if (input.writeOutcome === "ACCEPTED") {
    if (!input.readBack.ok) {
      return {
        executionStatus: "UNKNOWN",
        attemptStatus: "UNKNOWN",
        canRetry: false,
        comparisonResult: "AMBIGUOUS_UNKNOWN",
        errorCode: "PROVIDER_UNAVAILABLE",
        reason: "write_diterima_tetapi_read_back_gagal_atau_timeout",
        readBackPrice: null,
        readBackAt: null,
        unknownAt: input.now,
        verifyBy: new Date(input.now.getTime() + UNKNOWN_VERIFICATION_WINDOW_MS),
        providerRequestId: input.writeProviderRequestId ?? null,
      };
    }

    if (input.readBack.observedResetEpoch !== input.expectedResetEpoch) {
      return {
        executionStatus: "FAILED",
        attemptStatus: "FAILED",
        canRetry: false,
        comparisonResult: "DRIFTED_STALE",
        errorCode: "RESET_EPOCH_MISMATCH",
        reason: "reset_epoch_berubah_saat_read_back_pasca_write",
        readBackPrice: input.readBack.observedPrice,
        readBackAt: input.readBack.observedAt,
        unknownAt: null,
        verifyBy: null,
        providerRequestId: bestRequestId,
      };
    }

    if (input.readBack.observedPrice === input.targetPrice) {
      return {
        executionStatus: "VERIFIED",
        attemptStatus: "VERIFIED",
        canRetry: false,
        comparisonResult: "MATCHED_TARGET",
        errorCode: null,
        reason: "harga_target_terbukti_melalui_read_back_otoritatif",
        readBackPrice: input.targetPrice,
        readBackAt: input.readBack.observedAt,
        unknownAt: null,
        verifyBy: null,
        providerRequestId: bestRequestId,
      };
    }

    // Provider accepted the mutation (`HTTP 200`) and has NOT proved prior write effect stopped.
    // Per APPROVAL_EXECUTION_SPEC.md §7.8 & §8.4, observing expectedPrice or another price here
    // MUST remain UNKNOWN (zero blind retry, zero premature FAILED/STALE) until reconciliation.
    return {
      executionStatus: "UNKNOWN",
      attemptStatus: "UNKNOWN",
      canRetry: false,
      comparisonResult: "AMBIGUOUS_UNKNOWN",
      errorCode: "PROVIDER_UNAVAILABLE",
      reason:
        input.readBack.observedPrice === input.expectedPrice
          ? "write_diterima_tetapi_read_back_masih_menunjukkan_harga_lama_menunggu_rekonsiliasi"
          : "write_diterima_tetapi_read_back_menemukan_harga_berbeda_menunggu_rekonsiliasi",
      readBackPrice: input.readBack.observedPrice,
      readBackAt: input.readBack.observedAt,
      unknownAt: input.now,
      verifyBy: new Date(input.now.getTime() + UNKNOWN_VERIFICATION_WINDOW_MS),
      providerRequestId: bestRequestId,
    };
  }

  if (input.writeOutcome === "REJECTED") {
    if (
      input.readBack.ok &&
      input.readBack.observedResetEpoch === input.expectedResetEpoch &&
      input.readBack.observedPrice === input.targetPrice
    ) {
      return {
        executionStatus: "VERIFIED",
        attemptStatus: "VERIFIED",
        canRetry: false,
        comparisonResult: "MATCHED_TARGET",
        errorCode: null,
        reason: "harga_target_terbukti_melalui_read_back_pasca_penolakan",
        readBackPrice: input.targetPrice,
        readBackAt: input.readBack.observedAt,
        unknownAt: null,
        verifyBy: null,
        providerRequestId: bestRequestId,
      };
    }

    if (input.writeErrorCode === "RESET_EPOCH_MISMATCH") {
      return {
        executionStatus: "FAILED",
        attemptStatus: "FAILED",
        canRetry: false,
        comparisonResult: "DRIFTED_STALE",
        errorCode: "RESET_EPOCH_MISMATCH",
        reason: "provider_menolak_write_karena_reset_epoch_usang",
        readBackPrice: input.readBack.ok ? input.readBack.observedPrice : null,
        readBackAt: input.readBack.ok ? input.readBack.observedAt : null,
        unknownAt: null,
        verifyBy: null,
        providerRequestId: bestRequestId,
      };
    }

    if (
      input.writeConflictReason === "STALE_PRICE" ||
      input.writeConflictReason === "EXPECTED_PRICE_MISMATCH" ||
      (input.readBack.ok &&
        input.readBack.observedResetEpoch === input.expectedResetEpoch &&
        input.readBack.observedPrice !== null &&
        input.readBack.observedPrice !== input.expectedPrice)
    ) {
      return {
        executionStatus: "STALE",
        attemptStatus: "STALE",
        canRetry: false,
        comparisonResult: "DRIFTED_STALE",
        errorCode: "STALE_PRICE",
        reason: "harga_provider_sudah_berubah_dari_expected_price_sebelum_write",
        readBackPrice: input.readBack.ok ? input.readBack.observedPrice : null,
        readBackAt: input.readBack.ok ? input.readBack.observedAt : null,
        unknownAt: null,
        verifyBy: null,
        providerRequestId: bestRequestId,
      };
    }

    const mappedCode = mapWriteErrorCodeToAppErrorCode(input.writeErrorCode);
    const isTransientConfirmedBeforeWrite =
      input.writeOperationMayHaveApplied !== true &&
      typeof input.writeErrorCode === "string" &&
      MANUAL_RETRYABLE_WRITE_ERROR_CODES.has(input.writeErrorCode);
    const canRetry = canRetryWindowOpen && isTransientConfirmedBeforeWrite;
    return {
      executionStatus: "FAILED",
      attemptStatus: "FAILED",
      canRetry,
      comparisonResult: "MATCHED_EXPECTED_EFFECT_STOPPED",
      errorCode: mappedCode,
      reason: "provider_menolak_write_secara_terkonfirmasi_sebelum_efek_terjadi",
      readBackPrice: input.readBack.ok ? input.readBack.observedPrice : null,
      readBackAt: input.readBack.ok ? input.readBack.observedAt : null,
      unknownAt: null,
      verifyBy: null,
      providerRequestId: bestRequestId,
    };
  }

  // writeOutcome === "UNKNOWN" (timeout after write, dropped connection, ambiguous status)
  if (
    input.readBack.ok &&
    input.readBack.observedResetEpoch === input.expectedResetEpoch &&
    input.readBack.observedPrice === input.targetPrice
  ) {
    return {
      executionStatus: "VERIFIED",
      attemptStatus: "VERIFIED",
      canRetry: false,
      comparisonResult: "MATCHED_TARGET",
      errorCode: null,
      reason: "read_back_t0_membuktikan_harga_target_setelah_write_ambigu",
      readBackPrice: input.targetPrice,
      readBackAt: input.readBack.observedAt,
      unknownAt: null,
      verifyBy: null,
      providerRequestId: bestRequestId,
    };
  }

  return {
    executionStatus: "UNKNOWN",
    attemptStatus: "UNKNOWN",
    canRetry: false,
    comparisonResult: "AMBIGUOUS_UNKNOWN",
    errorCode: "PROVIDER_UNAVAILABLE",
    reason: "hasil_write_ambigu_menunggu_rekonsiliasi_read_back_tanpa_blind_retry",
    readBackPrice: input.readBack.ok ? input.readBack.observedPrice : null,
    readBackAt: input.readBack.ok ? input.readBack.observedAt : null,
    unknownAt: input.now,
    verifyBy: new Date(input.now.getTime() + UNKNOWN_VERIFICATION_WINDOW_MS),
    providerRequestId: bestRequestId,
  };
}

// ============================================================================
// Worker Persistence Port (`WorkerExecutionPersistencePort`)
// ============================================================================

export interface ClaimedOutboxRecord {
  readonly eventId: string;
  readonly workspaceId: string;
  readonly executionId: string;
  readonly type: string;
  readonly status: OutboxStatus;
  readonly attempts: number;
  readonly claimToken: string;
  readonly executionStatus: ExecutionStatus;
  readonly executionResetEpoch: bigint;
  readonly workspaceResetEpoch: bigint;
  readonly correlationId?: string | null;
}

export interface LostQueueJobCandidate {
  readonly eventId: string;
  readonly workspaceId: string;
  readonly executionId: string;
  readonly publishedAt: Date;
  readonly correlationId?: string | null;
}

export interface ClaimedExecutionContext {
  readonly workspaceId: string;
  readonly executionId: string;
  readonly attemptId: string;
  readonly attemptNumber: AttemptNumber;
  readonly leaseToken: string;
  readonly leaseUntil: Date;
  readonly executeBy: Date;
  readonly resetEpoch: bigint;
  readonly proposalId: string;
  readonly proposalVersion: number;
  readonly listingId: string;
  readonly connectionId: string;
  readonly provider: ProviderCode;
  readonly externalListingId: string;
  readonly externalVariantId: string | null;
  readonly currencyCode: CurrencyCode;
  readonly expectedPrice: IdrAmount;
  readonly targetPrice: IdrAmount;
  readonly idempotencyKey: string;
}

export type ClaimExecutionForProcessingResult =
  | { readonly outcome: "CLAIMED"; readonly context: ClaimedExecutionContext }
  | { readonly outcome: "NOT_FOUND" }
  | {
      readonly outcome: "ALREADY_CLAIMED_OR_TERMINAL";
      readonly currentStatus: ExecutionStatus;
    }
  | { readonly outcome: "EXPIRED_BEFORE_CLAIM" }
  | { readonly outcome: "DEFER_WORKSPACE_RESETTING" }
  | {
      readonly outcome: "ABORTED_PRECONDITION";
      readonly status: "FAILED" | "STALE";
      readonly errorCode: ErrorCode;
    };

export interface FinalizeClaimedExecutionInput {
  readonly workspaceId: string;
  readonly executionId: string;
  readonly attemptId: string;
  readonly leaseToken: string;
  readonly expectedResetEpoch: bigint;
  readonly executionStatus: "VERIFIED" | "FAILED" | "STALE" | "UNKNOWN";
  readonly attemptStatus: Extract<
    ExecutionAttemptStatus,
    "VERIFIED" | "FAILED" | "STALE" | "UNKNOWN"
  >;
  readonly canRetry: boolean;
  readonly observedPriceBefore: IdrAmount | null;
  readonly observedPriceAfter: IdrAmount | null;
  readonly readBackPrice: IdrAmount | null;
  readonly readBackAt: Date | null;
  readonly providerRequestId: string | null;
  readonly providerHttpStatus: number | null;
  readonly errorCode: ErrorCode | null;
  readonly errorMessageSafe: string | null;
  readonly errorMetadata: Readonly<Record<string, unknown>> | null;
  readonly verificationEvidence: VerificationEvidence | null;
  readonly unknownAt: Date | null;
  readonly verifyBy: Date | null;
  readonly correlationId: string;
  readonly now: Date;
}

export interface WorkerExecutionPersistencePort {
  claimDueOutboxBatch(
    limit: number,
    now: Date,
    claimLeaseMs: number,
  ): Promise<readonly ClaimedOutboxRecord[]>;

  markOutboxPublished(
    workspaceId: string,
    eventId: string,
    claimToken: string,
    now: Date,
  ): Promise<boolean>;

  markOutboxPublishFailure(
    workspaceId: string,
    eventId: string,
    claimToken: string,
    errorCode: string,
    nextAttemptAt: Date,
  ): Promise<void>;

  expirePastDeadlineQueuedExecutions(now: Date, limit: number): Promise<number>;

  expirePastDeadlineRetryableFailedExecutions(now: Date, limit: number): Promise<number>;

  transitionExpiredExecutionLeasesToUnknown(now: Date, limit: number): Promise<number>;

  releaseStaleOutboxClaims(now: Date, claimLeaseMs: number): Promise<number>;

  listQueuedExecutionsWithPublishedOutboxOlderThan(
    now: Date,
    publishedBefore: Date,
    limit: number,
  ): Promise<readonly LostQueueJobCandidate[]>;

  claimExecutionForProcessing(input: {
    readonly executionId: string;
    readonly leaseDurationMs: number;
    readonly correlationId: string;
    readonly now: Date;
  }): Promise<ClaimExecutionForProcessingResult>;

  recordPreWriteObservationOnAttempt(input: {
    readonly workspaceId: string;
    readonly executionId: string;
    readonly attemptId: string;
    readonly leaseToken: string;
    readonly expectedResetEpoch: bigint;
    readonly observedPriceBefore: IdrAmount;
    readonly now: Date;
  }): Promise<boolean>;

  finalizeClaimedExecution(
    input: FinalizeClaimedExecutionInput,
  ): Promise<{ readonly applied: boolean }>;

  listUnknownExecutionsForReconcile(
    now: Date,
    limit: number,
  ): Promise<readonly UnknownReconcileCandidate[]>;

  claimUnknownExecutionForReconcile(input: {
    readonly workspaceId: string;
    readonly executionId: string;
    readonly leaseToken: string;
    readonly leaseDurationMs: number;
    readonly now: Date;
  }): Promise<ClaimedUnknownExecutionContext | null>;

  applyUnknownReconciliationDecision(
    input: ApplyUnknownReconciliationDecisionInput,
  ): Promise<{ readonly applied: boolean }>;

  pingDatabase(): Promise<boolean>;

  getOperationalMetricsSnapshot?(now: Date): Promise<OperationalMetricsSnapshotDto>;
}

export interface UnknownReconcileCandidate {
  readonly workspaceId: string;
  readonly executionId: string;
  readonly unknownAt: Date;
  readonly verifyBy: Date;
}

export interface ClaimedUnknownExecutionContext {
  readonly workspaceId: string;
  readonly executionId: string;
  readonly proposalId: string;
  readonly proposalVersion: number | null;
  readonly listingId: string;
  readonly connectionId: string;
  readonly provider: ProviderCode;
  readonly externalListingId: string;
  readonly externalVariantId: string | null;
  readonly expectedPrice: IdrAmount;
  readonly targetPrice: IdrAmount;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly executeBy: Date;
  readonly unknownAt: Date;
  readonly verifyBy: Date;
  readonly resetEpoch: bigint;
  readonly workspaceResetEpoch: bigint;
  readonly workspaceResetState: string;
  readonly leaseToken: string;
  readonly leaseUntil: Date;
  readonly completedCheckOffsetsSec: readonly number[];
  readonly latestAttemptId: string | null;
  readonly correlationId?: string | null;
}

export type ApplyUnknownReconciliationDecisionInput =
  | {
      readonly action: "RESOLVE_VERIFIED";
      readonly workspaceId: string;
      readonly executionId: string;
      readonly leaseToken: string;
      readonly expectedResetEpoch: bigint;
      readonly observedPrice: IdrAmount;
      readonly readBackAt: Date;
      readonly providerRequestId: string | null;
      readonly verificationEvidence: VerificationEvidence;
      readonly correlationId: string;
      readonly now: Date;
    }
  | {
      readonly action: "RESOLVE_FAILED";
      readonly workspaceId: string;
      readonly executionId: string;
      readonly leaseToken: string;
      readonly expectedResetEpoch: bigint;
      readonly observedPrice: IdrAmount | null;
      readonly readBackAt: Date | null;
      readonly providerRequestId: string | null;
      readonly errorCode: ErrorCode;
      readonly errorMessageSafe: string;
      readonly verificationEvidence: VerificationEvidence | null;
      readonly correlationId: string;
      readonly now: Date;
    }
  | {
      readonly action: "RESOLVE_STALE";
      readonly workspaceId: string;
      readonly executionId: string;
      readonly leaseToken: string;
      readonly expectedResetEpoch: bigint;
      readonly observedPrice: IdrAmount | null;
      readonly readBackAt: Date | null;
      readonly providerRequestId: string | null;
      readonly verificationEvidence: VerificationEvidence | null;
      readonly correlationId: string;
      readonly now: Date;
    }
  | {
      readonly action: "EXPIRE_UNVERIFIED";
      readonly workspaceId: string;
      readonly executionId: string;
      readonly leaseToken: string;
      readonly expectedResetEpoch: bigint;
      readonly completedCheckOffsetSec: UnknownReconcileOffsetSec | null;
      readonly observedPrice: IdrAmount | null;
      readonly readBackAt: Date | null;
      readonly providerRequestId: string | null;
      readonly verificationEvidence: VerificationEvidence | null;
      readonly reason: string;
      readonly correlationId: string;
      readonly now: Date;
    }
  | {
      readonly action: "KEEP_UNKNOWN";
      readonly workspaceId: string;
      readonly executionId: string;
      readonly leaseToken: string;
      readonly expectedResetEpoch: bigint;
      readonly completedCheckOffsetSec: UnknownReconcileOffsetSec | null;
      readonly observedPrice: IdrAmount | null;
      readonly readBackAt: Date | null;
      readonly providerRequestId: string | null;
      readonly verificationEvidence: VerificationEvidence | null;
      readonly correlationId: string;
      readonly now: Date;
    };
