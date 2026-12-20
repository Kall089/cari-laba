import { z } from "zod";

import type {
  DerivedProposalOutcome,
  ExecutionAttemptStatus,
  ExecutionStatus,
  ExecutionTriggerType,
  ProposalStatus,
} from "../enums/domain-enums";
import { AppError, type ErrorCode } from "../errors/app-error";
import { positiveIdrStringSchema, type IdrAmount } from "../money/money-idr";

export const MAX_EXECUTION_ATTEMPTS = 3 as const;
export type AttemptNumber = 1 | 2 | 3;

export const ATTEMPT_NUMBERS = [1, 2, 3] as const;

export function isValidAttemptNumber(value: number): value is AttemptNumber {
  return value === 1 || value === 2 || value === 3;
}

/**
 * Deterministic operation idempotency key per ADR-004:
 * "{executionId}:{attemptNumber}" where attemptNumber is 1..3.
 */
export function buildAttemptIdempotencyKey(
  executionId: string,
  attemptNumber: AttemptNumber,
): string {
  const trimmed = executionId.trim();
  if (!trimmed) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "executionId wajib diisi untuk membuat idempotency key.",
      details: [{ field: "executionId", issue: "required" }],
    });
  }
  if (!isValidAttemptNumber(attemptNumber)) {
    throw new AppError({
      code: "RETRY_NOT_ALLOWED",
      message: "Nomor attempt eksekusi harus berada dalam rentang 1 sampai 3.",
    });
  }
  return `${trimmed}:${attemptNumber}`;
}

export const VERIFICATION_COMPARISON_RESULTS = [
  "MATCHED_TARGET",
  "MATCHED_EXPECTED_EFFECT_STOPPED",
  "DRIFTED_STALE",
  "AMBIGUOUS_UNKNOWN",
  "DEADLINE_EXCEEDED_UNVERIFIED",
] as const;
export type VerificationComparisonResult = (typeof VERIFICATION_COMPARISON_RESULTS)[number];

/**
 * Strict allowlist Zod schema for `execution_attempts.verification_evidence` JSONB
 * per ADR-004 §9.3 and NFR-SEC-004. Rejects unknown keys to prevent raw headers,
 * credentials, tokens, or PII from entering persistence.
 */
export const verificationEvidenceSchema = z
  .object({
    source: z.enum(["ADAPTER_GET_PRICE", "PRE_WRITE_READ"]),
    listingId: z.string().uuid(),
    connectionId: z.string().uuid(),
    observedPrice: positiveIdrStringSchema.nullable(),
    expectedPrice: positiveIdrStringSchema,
    targetPrice: positiveIdrStringSchema,
    observedAt: z.string().datetime({ offset: true }),
    providerRequestId: z.string().min(1).max(255).nullable(),
    resetEpochObserved: z.number().int().nonnegative(),
    comparisonResult: z.enum(VERIFICATION_COMPARISON_RESULTS),
    reason: z.string().min(1).max(300),
    verificationCheckOffsetsSec: z.array(z.number().int().nonnegative()).max(10).optional(),
  })
  .strict();

export type VerificationEvidence = z.infer<typeof verificationEvidenceSchema>;

export interface ExecutionAttemptRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly executionId: string;
  readonly attemptNumber: AttemptNumber;
  readonly triggerType: ExecutionTriggerType;
  readonly idempotencyKey: string;
  readonly status: ExecutionAttemptStatus;
  readonly expectedPrice: IdrAmount;
  readonly targetPrice: IdrAmount;
  readonly observedPriceBefore: IdrAmount | null;
  readonly observedPriceAfter: IdrAmount | null;
  readonly providerRequestId: string | null;
  readonly providerHttpStatus: number | null;
  readonly errorCode: ErrorCode | null;
  readonly errorMessageSafe: string | null;
  readonly readBackAt: Date | null;
  readonly verificationEvidence: VerificationEvidence | null;
  readonly startedAt: Date;
  readonly finishedAt: Date | null;
}

/**
 * Strictly ONLY `VERIFIED` represents a confirmed successful external price update.
 * `UNKNOWN` and `UNVERIFIED` are NEVER treated as success.
 */
export function isExecutionSuccess(status: ExecutionStatus): boolean {
  return status === "VERIFIED";
}

export function isExecutionUncertain(status: ExecutionStatus): boolean {
  return status === "UNKNOWN" || status === "UNVERIFIED";
}

export function isExecutionTerminal(status: ExecutionStatus, canRetry: boolean): boolean {
  switch (status) {
    case "VERIFIED":
    case "STALE":
    case "EXPIRED":
    case "UNVERIFIED":
      return true;
    case "FAILED":
      return !canRetry;
    case "QUEUED":
    case "EXECUTING":
    case "UNKNOWN":
      return false;
  }
}

/**
 * Returns true if the execution still holds a listing write reservation / quarantine
 * blocking competing proposals (`409 LISTING_BUSY`) per APPROVAL_EXECUTION_SPEC.md §4.5.
 */
export function isExecutionHoldingReservation(status: ExecutionStatus, canRetry: boolean): boolean {
  switch (status) {
    case "QUEUED":
    case "EXECUTING":
    case "UNKNOWN":
    case "UNVERIFIED":
      return true;
    case "FAILED":
      return canRetry;
    case "VERIFIED":
    case "STALE":
    case "EXPIRED":
      return false;
  }
}

export interface ManualRetryEligibilityInput {
  readonly status: ExecutionStatus;
  readonly canRetry: boolean;
  readonly attempts: number;
  readonly executeBy: Date;
  readonly now: Date;
}

/**
 * Evaluates manual retry eligibility strictly per AGENTS.md §6/§9 and APPROVAL_EXECUTION_SPEC.md §3.4.
 * `UNKNOWN` and `UNVERIFIED` NEVER allow blind manual retry.
 */
export function canManualRetryExecution(input: ManualRetryEligibilityInput): boolean {
  if (input.status !== "FAILED") {
    return false;
  }
  if (!input.canRetry) {
    return false;
  }
  if (input.attempts < 1 || input.attempts >= MAX_EXECUTION_ATTEMPTS) {
    return false;
  }
  if (input.now.getTime() >= input.executeBy.getTime()) {
    return false;
  }
  return true;
}

const ALLOWED_PROPOSAL_TRANSITIONS: Readonly<Record<ProposalStatus, readonly ProposalStatus[]>> = {
  PENDING: ["APPROVED", "REJECTED", "EXPIRED", "SUPERSEDED"],
  APPROVED: [],
  REJECTED: [],
  EXPIRED: [],
  SUPERSEDED: [],
};

export function canTransitionProposalStatus(from: ProposalStatus, to: ProposalStatus): boolean {
  return ALLOWED_PROPOSAL_TRANSITIONS[from].includes(to);
}

/**
 * Allowed per-listing execution state transitions per APPROVAL_EXECUTION_SPEC.md §3.4.
 * Notice:
 * - NO `UNKNOWN -> QUEUED`
 * - NO `UNVERIFIED -> QUEUED`
 * - NO transitions out of `VERIFIED`, `STALE`, `EXPIRED`, or `UNVERIFIED`
 * - `FAILED -> QUEUED` requires explicit manual retry gate (`canManualRetryExecution`).
 */
const ALLOWED_EXECUTION_TRANSITIONS: Readonly<Record<ExecutionStatus, readonly ExecutionStatus[]>> =
  {
    QUEUED: ["EXECUTING", "EXPIRED"],
    EXECUTING: ["VERIFIED", "FAILED", "STALE", "UNKNOWN"],
    UNKNOWN: ["VERIFIED", "FAILED", "STALE", "UNVERIFIED"],
    FAILED: ["QUEUED"],
    VERIFIED: [],
    STALE: [],
    EXPIRED: [],
    UNVERIFIED: [],
  };

export function canTransitionExecutionStatus(from: ExecutionStatus, to: ExecutionStatus): boolean {
  return ALLOWED_EXECUTION_TRANSITIONS[from].includes(to);
}

/**
 * Computes derived proposal-level outcome from per-listing execution statuses.
 * Guarantees:
 * - `PARTIAL` is strictly derived, never a per-listing ExecutionStatus.
 * - Any `UNVERIFIED` item prevents the aggregate from collapsing into `VERIFIED`.
 * - Any in-flight item (`QUEUED`, `EXECUTING`, `UNKNOWN`) keeps aggregate `IN_PROGRESS` unless
 *   all items are non-in-flight.
 */
export function deriveProposalExecutionOutcome(
  statuses: readonly ExecutionStatus[],
): DerivedProposalOutcome {
  if (statuses.length === 0) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Ringkasan eksekusi membutuhkan minimal satu item.",
      details: [{ field: "statuses", issue: "too_small" }],
    });
  }

  if (statuses.some((s) => s === "QUEUED" || s === "EXECUTING" || s === "UNKNOWN")) {
    return "IN_PROGRESS";
  }

  if (statuses.every((s) => s === "VERIFIED")) {
    return "VERIFIED";
  }

  if (statuses.some((s) => s === "UNVERIFIED")) {
    return "UNVERIFIED";
  }

  if (statuses.some((s) => s === "VERIFIED")) {
    return "PARTIAL";
  }

  return "FAILED";
}
