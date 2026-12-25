import { z } from "zod";

import { executionStatusSchema, type ExecutionStatus } from "../enums/domain-enums";
import { AppError } from "../errors/app-error";
import { MAX_EXECUTION_ATTEMPTS } from "../execution/execution-evidence";
import { computeBreakEvenPrice, computeUnitContribution } from "../finance/profitability";
import { DECIMAL_RATE_SCALE_FACTOR, type DecimalRate } from "../money/decimal-rate";
import {
  idrStringSchema,
  parsePositiveIdrString,
  type CurrencyCode,
  type IdrAmount,
} from "../money/money-idr";
import type { TransactionScope } from "../ports/repositories";
import { MAX_PROPOSAL_ITEMS } from "../proposals/proposal-contracts";
import {
  MAX_PRICE_CHANGE_RATIO_SCALED,
  MIN_PRICE_CHANGE_RATIO_SCALED,
} from "../recommendations/recommendation-contracts";

/**
 * CORE-10 Approval, Atomic Outbox Handoff, Retry & Abandon Domain Contracts
 * (`ADR-011`, `DG-CORE-10-A..B`, `API_CONTRACTS.md §7.11, §7.14, §7.15`).
 *
 * Strictly pure domain layer: zero ORM, Next.js, Redis, BullMQ, or provider HTTP imports.
 */

export const EXECUTION_DEADLINE_TTL_MS = 15 * 60_000;
export const OUTBOX_EVENT_TYPE_PRICE_EXECUTION = "PRICE_EXECUTION_REQUESTED" as const;

export const PROPOSAL_APPROVE_IDEMPOTENCY_OPERATION = "PROPOSAL_APPROVE";
export const EXECUTION_RETRY_IDEMPOTENCY_OPERATION = "EXECUTION_RETRY";
export const EXECUTION_ABANDON_IDEMPOTENCY_OPERATION = "EXECUTION_ABANDON";
export const APPROVAL_EXECUTION_IDEMPOTENCY_TTL_MS = 24 * 60 * 60_000;

// ============================================================================
// Strict Request & Parameter Schemas
// ============================================================================

export const executionIdParamSchema = z.string().uuid();

export const approveProposalRequestSchema = z
  .object({
    version: z.number().int().min(1),
    selectedListingIds: z
      .array(z.string().uuid("Setiap selectedListingId harus berupa UUID valid."))
      .min(1, "Minimal 1 listing pada usulan harus dipilih untuk disetujui.")
      .max(MAX_PROPOSAL_ITEMS, `Maksimal ${MAX_PROPOSAL_ITEMS} listing per persetujuan.`),
  })
  .strict()
  .superRefine((val, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < val.selectedListingIds.length; i += 1) {
      const id = val.selectedListingIds[i]!;
      if (seen.has(id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["selectedListingIds", i],
          message: "Daftar selectedListingIds tidak boleh mengandung duplikat.",
        });
      }
      seen.add(id);
    }
  });

export type ApproveProposalRequest = z.infer<typeof approveProposalRequestSchema>;

/**
 * Allows `expectedAttempts >= 0` in schema validation so domain CAS & retry policy
 * return `409 VERSION_CONFLICT` on mismatch and `422 RETRY_NOT_ALLOWED` when `attempts >= 3` (`R10`).
 */
export const retryExecutionRequestSchema = z
  .object({
    expectedAttempts: z.number().int().min(0).max(100),
  })
  .strict();

export type RetryExecutionRequest = z.infer<typeof retryExecutionRequestSchema>;

export const abandonExecutionRequestSchema = z
  .object({
    expectedAttempts: z.number().int().min(0).max(100),
  })
  .strict();

export type AbandonExecutionRequest = z.infer<typeof abandonExecutionRequestSchema>;

// ============================================================================
// Public Response & Outbox Payload DTO Schemas
// ============================================================================

export const approveProposalExecutionItemDtoSchema = z
  .object({
    executionId: z.string().uuid(),
    listingId: z.string().uuid(),
    status: executionStatusSchema,
  })
  .strict();

export type ApproveProposalExecutionItemDto = z.infer<typeof approveProposalExecutionItemDtoSchema>;

export const approveProposalResponseDtoSchema = z
  .object({
    proposalId: z.string().uuid(),
    version: z.number().int().min(1),
    status: z.literal("APPROVED"),
    selectedListingIds: z.array(z.string().uuid()).min(1),
    executions: z.array(approveProposalExecutionItemDtoSchema).min(1),
    summary: z
      .object({
        approvedMonthlyDelta: idrStringSchema.nullable(),
        currencyCode: z.literal("IDR"),
      })
      .strict(),
  })
  .strict();

export type ApproveProposalResponseDto = z.infer<typeof approveProposalResponseDtoSchema>;

export const retryExecutionResponseDtoSchema = z
  .object({
    executionId: z.string().uuid(),
    status: z.literal("QUEUED"),
    attempts: z.number().int().min(0),
    canRetry: z.boolean(),
  })
  .strict();

export type RetryExecutionResponseDto = z.infer<typeof retryExecutionResponseDtoSchema>;

export const abandonExecutionResponseDtoSchema = z
  .object({
    executionId: z.string().uuid(),
    status: z.literal("FAILED"),
    canRetry: z.literal(false),
    retryDisabledAt: z.string().datetime({ offset: true }),
  })
  .strict();

export type AbandonExecutionResponseDto = z.infer<typeof abandonExecutionResponseDtoSchema>;

/**
 * Minimal outbox / queue payload per AGENTS.md §9 & APPROVAL_EXECUTION_SPEC.md §6.6.
 * Contains ONLY identifiers (`eventId`, `executionId`) — zero prices, credentials, or secrets.
 */
export const priceExecutionOutboxPayloadSchema = z
  .object({
    eventId: z.string().uuid(),
    executionId: z.string().uuid(),
    correlationId: z.string().min(1).max(128).optional(),
  })
  .strict();

export type PriceExecutionOutboxPayload = z.infer<typeof priceExecutionOutboxPayloadSchema>;

// ============================================================================
// Pure Domain Guardrails & CAS Transition Evaluators
// ============================================================================

function parseOptionalStoredConstraintIdr(value: unknown, fieldName: string): IdrAmount | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value !== "string") {
    return null;
  }
  return parsePositiveIdrString(value, fieldName);
}

/**
 * Re-verifies deterministic financial and stored provider guardrails at approval time
 * without making any outbound HTTP calls inside the approval transaction (`ADR-011`).
 */
export function assertApprovedPriceGuardrailsOnSnapshot(params: {
  readonly expectedPrice: IdrAmount;
  readonly targetPrice: IdrAmount;
  readonly fixedUnitCost: IdrAmount;
  readonly effectiveFeeRate: DecimalRate;
  readonly currencyCode: CurrencyCode;
  readonly inputProvenance: Readonly<Record<string, unknown>>;
}): void {
  const {
    expectedPrice,
    targetPrice,
    fixedUnitCost,
    effectiveFeeRate,
    currencyCode,
    inputProvenance,
  } = params;

  if (expectedPrice <= 0n) {
    throw new AppError({
      code: "COST_INVALID",
      message: "Harga awal (expectedPrice) harus berupa nominal Rupiah lebih besar dari nol.",
      details: [{ field: "expectedPrice", issue: "must_be_positive" }],
    });
  }

  if (targetPrice === expectedPrice) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Harga target sama dengan harga saat ini sehingga tidak dapat disetujui.",
      details: [{ field: "targetPrice", issue: "noop_price_change" }],
    });
  }

  const breakEven = computeBreakEvenPrice({
    fixedUnitCost,
    effectiveFeeRate,
    currencyCode,
  });

  const targetCalc = computeUnitContribution({
    sellingPrice: targetPrice,
    fixedUnitCost,
    effectiveFeeRate,
    currencyCode,
  });

  if (targetPrice < breakEven.breakEvenPrice || targetCalc.exactContributionScaled < 0n) {
    throw new AppError({
      code: "PRICE_BOUND",
      message:
        "Harga target berada di bawah harga impas (break-even). Buat rekomendasi baru sebelum menyetujui.",
      details: [{ field: "targetPrice", issue: "below_break_even" }],
    });
  }

  const delta = targetPrice - expectedPrice;
  const scaledDelta = delta * DECIMAL_RATE_SCALE_FACTOR;
  const minAllowed = MIN_PRICE_CHANGE_RATIO_SCALED * expectedPrice;
  const maxAllowed = MAX_PRICE_CHANGE_RATIO_SCALED * expectedPrice;

  if (scaledDelta < minAllowed || scaledDelta > maxAllowed) {
    throw new AppError({
      code: "PRICE_BOUND",
      message:
        "Perubahan harga melampaui guardrail ±30% dari harga saat ini. Buat rekomendasi baru sebelum menyetujui.",
      details: [{ field: "targetPrice", issue: "exceeds_price_change_30pct" }],
    });
  }

  const rawConstraints = inputProvenance.providerConstraints;
  if (
    rawConstraints !== null &&
    typeof rawConstraints === "object" &&
    !Array.isArray(rawConstraints)
  ) {
    const obj = rawConstraints as Record<string, unknown>;
    const minPrice = parseOptionalStoredConstraintIdr(obj.minPrice, "providerConstraints.minPrice");
    const maxPrice = parseOptionalStoredConstraintIdr(obj.maxPrice, "providerConstraints.maxPrice");
    const priceStep = parseOptionalStoredConstraintIdr(
      obj.priceStep,
      "providerConstraints.priceStep",
    );

    if (minPrice !== null && targetPrice < minPrice) {
      throw new AppError({
        code: "PRICE_OUT_OF_RANGE",
        message: "Harga target berada di bawah batas minimum provider.",
        details: [{ field: "targetPrice", issue: "below_provider_min_price" }],
      });
    }
    if (maxPrice !== null && targetPrice > maxPrice) {
      throw new AppError({
        code: "PRICE_OUT_OF_RANGE",
        message: "Harga target melebihi batas maksimum provider.",
        details: [{ field: "targetPrice", issue: "above_provider_max_price" }],
      });
    }
    if (priceStep !== null && priceStep > 0n && targetPrice % priceStep !== 0n) {
      throw new AppError({
        code: "PRICE_OUT_OF_RANGE",
        message: "Harga target tidak sesuai dengan kelipatan harga (price step) provider.",
        details: [{ field: "targetPrice", issue: "invalid_provider_price_step" }],
      });
    }
  }
}

export interface ExecutionCasTransitionInput {
  readonly status: ExecutionStatus;
  readonly attempts: number;
  readonly expectedAttempts: number;
  readonly canRetry: boolean;
  readonly retryDisabledAt: Date | null;
  readonly executeBy: Date;
  readonly now: Date;
}

/**
 * Enforces `POST /api/executions/:id/retry` CAS & state machine rules (`ADR-011` / `DG-CORE-10-B`):
 * - `attempts !== expectedAttempts` -> `409 VERSION_CONFLICT`
 * - `QUEUED` / `EXECUTING` -> `409 VERSION_CONFLICT`
 * - `EXPIRED` or (`FAILED` with `now >= executeBy`) -> `410 EXPIRED`
 * - `UNKNOWN` / `UNVERIFIED` / `VERIFIED` / `STALE` -> `422 RETRY_NOT_ALLOWED` (never blind retry!)
 * - `FAILED` with `retryDisabledAt !== null` (lost race to `/abandon`, `CF04`) -> `409 VERSION_CONFLICT`
 * - `FAILED` with `attempts >= 3` (`R10`) or `!canRetry` -> `422 RETRY_NOT_ALLOWED`
 */
export function assertExecutionRetryEligible(input: ExecutionCasTransitionInput): void {
  if (input.attempts !== input.expectedAttempts) {
    throw new AppError({
      code: "VERSION_CONFLICT",
      message:
        "Jumlah percobaan eksekusi sudah berubah. Muat ulang status eksekusi sebelum mencoba ulang.",
    });
  }

  if (input.status === "QUEUED" || input.status === "EXECUTING") {
    throw new AppError({
      code: "VERSION_CONFLICT",
      message: "Eksekusi sudah berada dalam antrean atau sedang dijalankan.",
    });
  }

  if (input.status === "EXPIRED") {
    throw new AppError({
      code: "EXPIRED",
      message: "Batas waktu eksekusi telah habis. Buat usulan baru dari data terbaru.",
    });
  }

  if (input.status === "UNKNOWN" || input.status === "UNVERIFIED") {
    throw new AppError({
      code: "RETRY_NOT_ALLOWED",
      message:
        "Eksekusi dengan status UNKNOWN atau UNVERIFIED tidak boleh dicoba ulang secara membabi buta. Lakukan rekonsiliasi terlebih dahulu.",
    });
  }

  if (input.status === "VERIFIED" || input.status === "STALE") {
    throw new AppError({
      code: "RETRY_NOT_ALLOWED",
      message: `Eksekusi berstatus ${input.status} tidak dapat dicoba ulang.`,
    });
  }

  // status === "FAILED"
  if (input.retryDisabledAt !== null) {
    throw new AppError({
      code: "VERSION_CONFLICT",
      message: "Hak coba ulang pada eksekusi ini sudah ditutup (abandoned).",
    });
  }

  if (input.attempts >= MAX_EXECUTION_ATTEMPTS) {
    throw new AppError({
      code: "RETRY_NOT_ALLOWED",
      message:
        "Batas maksimum 3 percobaan eksekusi per listing telah tercapai. Buat usulan baru jika masih diperlukan.",
    });
  }

  if (!input.canRetry) {
    throw new AppError({
      code: "RETRY_NOT_ALLOWED",
      message: "Eksekusi gagal ini tidak memenuhi syarat untuk dicoba ulang.",
    });
  }

  if (input.now.getTime() >= input.executeBy.getTime()) {
    throw new AppError({
      code: "EXPIRED",
      message: "Batas waktu pelaksanaan (executeBy) telah terlewati. Buat usulan baru.",
    });
  }
}

/**
 * Enforces `POST /api/executions/:id/abandon` CAS & state machine rules (`ADR-011` / `DG-CORE-10-B`):
 * - `attempts !== expectedAttempts` -> `409 VERSION_CONFLICT`
 * - `QUEUED` / `EXECUTING` (lost race to `/retry`, `CF04`) -> `409 VERSION_CONFLICT`
 * - `UNKNOWN` / `UNVERIFIED` -> `422 RETRY_NOT_ALLOWED` (NEVER clears uncertainty or quarantine!)
 * - `VERIFIED` / `STALE` / `EXPIRED` -> `422 RETRY_NOT_ALLOWED`
 * - `FAILED` with `retryDisabledAt !== null` -> `409 VERSION_CONFLICT`
 * - `FAILED` with `!canRetry` -> `422 RETRY_NOT_ALLOWED`
 */
export function assertExecutionAbandonEligible(
  input: Omit<ExecutionCasTransitionInput, "executeBy" | "now">,
): void {
  if (input.attempts !== input.expectedAttempts) {
    throw new AppError({
      code: "VERSION_CONFLICT",
      message:
        "Jumlah percobaan eksekusi sudah berubah. Muat ulang status eksekusi sebelum membatalkan retry.",
    });
  }

  if (input.status === "QUEUED" || input.status === "EXECUTING") {
    throw new AppError({
      code: "VERSION_CONFLICT",
      message: "Eksekusi sedang antre atau berjalan sehingga tidak dapat di-abandon.",
    });
  }

  if (input.status === "UNKNOWN" || input.status === "UNVERIFIED") {
    throw new AppError({
      code: "RETRY_NOT_ALLOWED",
      message:
        "Abandon tidak boleh digunakan untuk menghilangkan ketidakpastian pada status UNKNOWN atau UNVERIFIED.",
    });
  }

  if (input.status !== "FAILED") {
    throw new AppError({
      code: "RETRY_NOT_ALLOWED",
      message: `Eksekusi berstatus ${input.status} tidak dapat di-abandon.`,
    });
  }

  if (input.retryDisabledAt !== null) {
    throw new AppError({
      code: "VERSION_CONFLICT",
      message: "Hak coba ulang pada eksekusi ini sudah ditutup sebelumnya.",
    });
  }

  if (!input.canRetry) {
    throw new AppError({
      code: "RETRY_NOT_ALLOWED",
      message: "Eksekusi ini tidak lagi memiliki hak coba ulang yang aktif untuk ditutup.",
    });
  }
}

// ============================================================================
// Persistence Port (`ApprovalExecutionPersistencePort`)
// ============================================================================

export interface StoredApprovalExecutionIdempotencyHit<TResponse> {
  readonly requestHash: string;
  readonly status: "IN_PROGRESS" | "COMPLETED" | "FAILED";
  readonly responseSnapshot: TResponse | null;
}

export interface ApproveProposalPersistenceInput {
  readonly workspaceId: string;
  readonly actorId: string;
  readonly expectedResetEpoch: bigint;
  readonly proposalId: string;
  readonly version: number;
  readonly selectedListingIds: readonly string[];
  readonly selectedItemsHash: string;
  readonly correlationId: string;
  readonly idempotencyKey: string | null;
  readonly requestHash: string | null;
  readonly now: Date;
}

export interface RetryExecutionPersistenceInput {
  readonly workspaceId: string;
  readonly actorId: string;
  readonly expectedResetEpoch: bigint;
  readonly executionId: string;
  readonly expectedAttempts: number;
  readonly correlationId: string;
  readonly idempotencyKey: string | null;
  readonly requestHash: string | null;
  readonly now: Date;
}

export interface AbandonExecutionPersistenceInput {
  readonly workspaceId: string;
  readonly actorId: string;
  readonly expectedResetEpoch: bigint;
  readonly executionId: string;
  readonly expectedAttempts: number;
  readonly correlationId: string;
  readonly idempotencyKey: string | null;
  readonly requestHash: string | null;
  readonly now: Date;
}

export interface ApprovalExecutionPersistencePort {
  findIdempotencyRecord<TResponse>(
    workspaceId: string,
    operation: string,
    idempotencyKey: string,
    schema: z.ZodType<TResponse>,
    tx?: TransactionScope,
  ): Promise<StoredApprovalExecutionIdempotencyHit<TResponse> | null>;

  approveProposal(
    input: ApproveProposalPersistenceInput,
    tx: TransactionScope,
  ): Promise<ApproveProposalResponseDto>;

  /**
   * Dedicated committed mini-TX: if a `FAILED` retryable execution has passed `executeBy`,
   * disables `canRetry` and releases its active `EXECUTION` reservation (`EXPIRED`) before
   * the caller throws `410 EXPIRED`.
   */
  expireRetryableExecutionIfPastDeadline(
    workspaceId: string,
    executionId: string,
    actorId: string,
    expectedResetEpoch: bigint,
    correlationId: string,
    now: Date,
  ): Promise<{ readonly found: boolean; readonly expiredDeadline: boolean }>;

  retryExecution(
    input: RetryExecutionPersistenceInput,
    tx: TransactionScope,
  ): Promise<RetryExecutionResponseDto>;

  abandonExecution(
    input: AbandonExecutionPersistenceInput,
    tx: TransactionScope,
  ): Promise<AbandonExecutionResponseDto>;
}
