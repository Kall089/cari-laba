import { z } from "zod";

import type { ActivityEvidenceDto, ActivityLinksDto } from "../activity/activity-contracts";
import {
  COST_COMPLETENESS_VALUES,
  DERIVED_PROPOSAL_OUTCOMES,
  EXECUTION_STATUSES,
  PROPOSAL_STATUSES,
  type AuditActorType,
  type CostCompleteness,
  type DataFreshness,
  type DerivedProposalOutcome,
  type ExecutionStatus,
  type ProposalStatus,
} from "../enums/domain-enums";
import { AppError } from "../errors/app-error";
import { unitIntervalDecimalRateStringSchema } from "../money/decimal-rate";
import { positiveIdrStringSchema } from "../money/money-idr";
import type { PriceRecommendationRecord, TransactionScope } from "../ports/repositories";
import {
  PROPOSAL_AGGREGATE_STATUSES,
  type ProposalAggregateStatus,
} from "../proposals/proposal-contracts";
import {
  MAX_RECOMMENDATION_LISTINGS,
  MIN_RECOMMENDATION_LISTINGS,
  recommendationPricingInputSchema,
} from "../recommendations/recommendation-contracts";
import type { GeminiPricingSnapshotConfig } from "./agent-contracts";

/**
 * CORE-08 Contracts (`ADR-009`, `DG-CORE-08-A`..`DG-CORE-08-D`):
 * - Membership-scoped Gemini consent (`POST /api/consent`, `API_CONTRACTS.md §7.18`).
 * - Gemini budget envelope, versioned pricing math, and PostgreSQL atomic ledger ports (`GEMINI_BUDGET.md`).
 * - Exact 8 strict allowlisted tool schemas and read-only domain ports (`AI_TOOL_CONTRACTS.md`).
 * - Zero framework, ORM, HTTP, or Gemini SDK imports.
 */

export const GEMINI_CONSENT_POLICY_VERSION = "2026-12" as const;
export const PINNED_GEMINI_MODEL_ID = "gemini-3.1-flash-lite" as const;
export const AGENT_MODE_PROMPT_VERSION = "agent-gemini-v1" as const;

/** Per-run and monthly/daily operational limits (`GEMINI_BUDGET.md §2.1–2.2`, `ADR-009` `ACCEPTED`). */
export const AGENT_MAX_MODEL_CALLS_PER_RUN = 6;
export const AGENT_MAX_TOOL_CALLS_PER_RUN = 10;
export const AGENT_MODEL_CALL_TIMEOUT_MS = 10_000;
export const AGENT_MAX_CUMULATIVE_INPUT_TOKENS = 12_000;
export const AGENT_MAX_CUMULATIVE_OUTPUT_TOKENS = 2_000;
export const AGENT_DEFAULT_PER_CALL_MAX_OUTPUT_TOKENS = 800;

export const GEMINI_DAILY_PAID_RUN_CAP = 40;
export const GEMINI_MONTHLY_HARD_STOP_MICROUSD = 9_000_000n;
export const GEMINI_MONTHLY_EARLY_WARNING_MICROUSD = 5_000_000n;
export const DEFAULT_GEMINI_BILLING_PROJECT = "carilaba-default" as const;

/**
 * Official Google Gemini 3.1 Flash-Lite Standard paid snapshot (`GEMINI_BUDGET.md §4.2`, checked 2026-12-20):
 * - Input text: US$0.25 / 1M tokens = 250,000 micro-USD
 * - Output (including thinking tokens): US$1.50 / 1M tokens = 1,500,000 micro-USD
 */
export const DEFAULT_GEMINI_3_1_FLASH_LITE_PRICING: GeminiPricingSnapshotConfig = Object.freeze({
  pricingVersion: "gemini-3.1-flash-lite-std-2026-12",
  provider: "google-gemini",
  modelId: PINNED_GEMINI_MODEL_ID,
  inputPricePerMillionMicroUsd: 250_000n,
  outputPricePerMillionMicroUsd: 1_500_000n,
  status: "APPROVED",
});

function ceilMillionTokenMicroUsd(tokens: number, pricePerMillionMicroUsd: bigint): bigint {
  if (!Number.isSafeInteger(tokens) || tokens < 0) {
    throw new AppError({
      code: "INTERNAL_ERROR",
      message: "Jumlah token untuk perhitungan biaya Gemini tidak valid.",
    });
  }
  if (pricePerMillionMicroUsd < 0n) {
    throw new AppError({
      code: "INTERNAL_ERROR",
      message: "Konfigurasi tarif Gemini tidak valid.",
    });
  }
  if (tokens === 0 || pricePerMillionMicroUsd === 0n) {
    return 0n;
  }
  const numerator = BigInt(tokens) * pricePerMillionMicroUsd;
  return (numerator + 999_999n) / 1_000_000n;
}

/**
 * Computes conservative (ceiling per component) micro-USD call cost using exact BigInt arithmetic
 * (`GEMINI_BUDGET.md §4.4`). Never uses floating-point math.
 */
export function computeGeminiCallCostMicroUsd(input: {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly pricing: GeminiPricingSnapshotConfig;
}): bigint {
  if (input.pricing.status !== "APPROVED") {
    throw new AppError({
      code: "MODEL_UNAVAILABLE",
      message: "Konfigurasi tarif model AI belum disahkan.",
    });
  }
  const inCost = ceilMillionTokenMicroUsd(
    input.inputTokens,
    input.pricing.inputPricePerMillionMicroUsd,
  );
  const outCost = ceilMillionTokenMicroUsd(
    input.outputTokens,
    input.pricing.outputPricePerMillionMicroUsd,
  );
  return inCost + outCost;
}

/**
 * Conservative offline UTF-8 byte-to-token estimator (`GEMINI_BUDGET.md §5.1`) used when remote
 * `countTokens` is unavailable. Dividing by `2.5` + `128` overhead remains strictly conservative
 * even on dense UUID/numeric JSON payloads so pre-call budget reservations never under-reserve.
 */
export function estimateConservativeInputTokens(serializedPayload: string): number {
  const utf8ByteLength = new TextEncoder().encode(serializedPayload).byteLength;
  return Math.ceil(utf8ByteLength / 2.5) + 128;
}

export function formatUtcDayKey(now: Date): string {
  return now.toISOString().slice(0, 10);
}

export function formatUtcBillingMonthStart(now: Date): Date {
  const yearMonth = now.toISOString().slice(0, 7);
  return new Date(`${yearMonth}-01T00:00:00.000Z`);
}

/**
 * Custom error marker thrown by `AgentGeminiGatewayPort` implementations so the budget manager
 * knows with certainty whether an outbound request MAY have reached Google's billing servers
 * (`dispatchMayHaveOccurred: true` -> `HOLD` reservation; `false` -> safe `RELEASE`).
 */
export class GeminiGatewayError extends AppError {
  public readonly dispatchMayHaveOccurred: boolean;

  constructor(options: {
    readonly code: "MODEL_UNAVAILABLE" | "RATE_LIMITED" | "BUDGET_LIMIT" | "VALIDATION_ERROR";
    readonly message: string;
    readonly dispatchMayHaveOccurred: boolean;
    readonly retryAfter?: number;
    readonly cause?: unknown;
  }) {
    super({
      code: options.code,
      message: options.message,
      retryAfter: options.retryAfter,
      cause: options.cause,
    });
    this.name = "GeminiGatewayError";
    this.dispatchMayHaveOccurred = options.dispatchMayHaveOccurred;
  }
}

// ============================================================================
// 1. Consent Contracts (`POST /api/consent`, `DG-CORE-08-B`)
// ============================================================================

export const updateGeminiConsentRequestSchema = z
  .object({
    gemini: z.boolean(),
  })
  .strict();

export type UpdateGeminiConsentRequest = z.infer<typeof updateGeminiConsentRequestSchema>;

export const geminiConsentStatusDtoSchema = z
  .object({
    granted: z.boolean(),
    grantedAt: z.string().datetime({ offset: true }).nullable(),
    revokedAt: z.string().datetime({ offset: true }).nullable(),
    policyVersion: z.string().min(1).max(40).nullable(),
  })
  .strict();

export type GeminiConsentStatusDto = z.infer<typeof geminiConsentStatusDtoSchema>;

export const updateGeminiConsentResponseDtoSchema = z
  .object({
    geminiConsent: geminiConsentStatusDtoSchema,
  })
  .strict();

export type UpdateGeminiConsentResponseDto = z.infer<typeof updateGeminiConsentResponseDtoSchema>;

export interface MembershipConsentSnapshot {
  readonly workspaceId: string;
  readonly userId: string;
  readonly granted: boolean;
  readonly grantedAt: Date | null;
  readonly revokedAt: Date | null;
  readonly policyVersion: string | null;
}

export interface GeminiConsentPersistencePort {
  getLiveMembershipConsent(
    workspaceId: string,
    userId: string,
    tx?: TransactionScope,
  ): Promise<MembershipConsentSnapshot | null>;

  updateMembershipConsent(
    input: {
      readonly workspaceId: string;
      readonly userId: string;
      readonly grant: boolean;
      readonly policyVersion: string;
      readonly now: Date;
    },
    tx?: TransactionScope,
  ): Promise<MembershipConsentSnapshot>;
}

// ============================================================================
// 2. Atomic PostgreSQL Budget Ledger Port (`DG-CORE-08-A`, `GEMINI_BUDGET.md`)
// ============================================================================

export interface DailyPaidRunSlotResult {
  readonly allowed: boolean;
  readonly count: number;
  readonly limit: number;
  readonly retryAfterSeconds: number;
  readonly dayKey: string;
}

export interface ReserveGeminiCallBudgetInput {
  readonly billingProject: string;
  readonly billingMonth: Date;
  readonly monthlyLimitMicroUsd: bigint;
  readonly earlyWarningMicroUsd: bigint;
  readonly workspaceId: string;
  readonly agentRunId: string;
  readonly modelId: string;
  readonly pricingVersion: string;
  readonly estimatedInputTokens: number;
  readonly maxOutputTokens: number;
  readonly reserveMicroUsd: bigint;
  readonly idempotencyKey: string;
  readonly now: Date;
}

export interface ReserveGeminiCallBudgetResult {
  readonly periodId: string;
  readonly ledgerEntryId: string;
  readonly reservedMicroUsd: bigint;
  readonly committedAfterReserveMicroUsd: bigint;
  readonly earlyWarningTriggered: boolean;
}

export interface SettleGeminiCallBudgetInput {
  readonly billingProject: string;
  readonly billingMonth: Date;
  readonly monthlyLimitMicroUsd: bigint;
  readonly earlyWarningMicroUsd: bigint;
  readonly workspaceId: string;
  readonly agentRunId: string;
  readonly modelId: string;
  readonly pricingVersion: string;
  readonly reservedMicroUsd: bigint;
  readonly actualInputTokens: number;
  readonly actualOutputTokens: number;
  readonly thoughtsTokens: number;
  readonly actualMicroUsd: bigint;
  readonly providerRequestId: string | null;
  readonly reserveIdempotencyKey: string;
  readonly settleIdempotencyKey: string;
  readonly now: Date;
}

export interface SettleGeminiCallBudgetResult {
  readonly ledgerEntryId: string;
  readonly actualMicroUsd: bigint;
  readonly releasedMicroUsd: bigint;
  readonly committedAfterSettleMicroUsd: bigint;
  readonly earlyWarningTriggered: boolean;
  readonly hardStopReached: boolean;
}

export interface HoldGeminiCallBudgetInput {
  readonly billingProject: string;
  readonly billingMonth: Date;
  readonly workspaceId: string;
  readonly agentRunId: string;
  readonly modelId: string;
  readonly pricingVersion: string;
  readonly heldMicroUsd: bigint;
  readonly reason: string;
  readonly reserveIdempotencyKey: string;
  readonly holdIdempotencyKey: string;
  readonly now: Date;
}

export interface ReleaseGeminiCallBudgetInput {
  readonly billingProject: string;
  readonly billingMonth: Date;
  readonly workspaceId: string;
  readonly agentRunId: string;
  readonly modelId: string;
  readonly pricingVersion: string;
  readonly reservedMicroUsd: bigint;
  readonly reason: string;
  readonly reserveIdempotencyKey: string;
  readonly releaseIdempotencyKey: string;
  readonly now: Date;
}

export interface AgentBudgetLedgerPort {
  consumeDailyPaidRunSlot(
    input: {
      readonly billingProject: string;
      readonly dailyCap: number;
      readonly now: Date;
    },
    tx?: TransactionScope,
  ): Promise<DailyPaidRunSlotResult>;

  reserveCallBudget(input: ReserveGeminiCallBudgetInput): Promise<ReserveGeminiCallBudgetResult>;

  settleCallBudget(input: SettleGeminiCallBudgetInput): Promise<SettleGeminiCallBudgetResult>;

  holdCallBudgetOnUnknownUsage(input: HoldGeminiCallBudgetInput): Promise<void>;

  releasePreDispatchReservation(input: ReleaseGeminiCallBudgetInput): Promise<void>;
}

// ============================================================================
// 3. Strict 8 MVP Tool Schemas & Read Ports (`DG-CORE-08-C`, `AI_TOOL_CONTRACTS.md`)
// ============================================================================

export const MAX_CALCULATE_MARGINS_LISTINGS = 20;
export const MAX_TOOL_PAGE_LIMIT = 50;
export const DEFAULT_TOOL_PAGE_LIMIT = 20;

const connectionScopeFilterSchema = z.union([
  z.string().uuid("connectionId harus berupa UUID atau kode provider simulator yang valid."),
  z.enum(["simulator-a", "simulator-b"]),
]);

/** Tool 1: `get_products` */
export const getProductsToolInputSchema = z
  .object({
    connectionId: connectionScopeFilterSchema.optional(),
    search: z.string().trim().min(1).max(120).optional(),
    completeness: z.enum(COST_COMPLETENESS_VALUES).optional(),
    maxMarginPct: unitIntervalDecimalRateStringSchema.optional(),
    cursor: z.string().trim().min(1).max(256).optional(),
    limit: z.number().int().min(1).max(MAX_TOOL_PAGE_LIMIT).optional(),
  })
  .strict();

export type GetProductsToolInput = z.infer<typeof getProductsToolInputSchema>;

/** Tool 2: `get_sales_summary` */
export const getSalesSummaryToolInputSchema = z
  .object({
    period: z.enum(["7d", "30d"]),
    connectionId: connectionScopeFilterSchema.optional(),
    listingIds: z
      .array(z.string().uuid("Setiap listingId harus berupa UUID valid."))
      .min(1)
      .max(MAX_RECOMMENDATION_LISTINGS)
      .optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.listingIds && new Set(val.listingIds).size !== val.listingIds.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["listingIds"],
        message: "listingIds tidak boleh mengandung duplikat.",
      });
    }
  });

export type GetSalesSummaryToolInput = z.infer<typeof getSalesSummaryToolInputSchema>;

/** Tool 3: `get_cost_config` */
export const getCostConfigToolInputSchema = z
  .object({
    productId: z.string().uuid("productId harus berupa UUID valid."),
  })
  .strict();

export type GetCostConfigToolInput = z.infer<typeof getCostConfigToolInputSchema>;

/** Tool 4: `calculate_margins` */
export const calculateMarginsToolInputSchema = z
  .object({
    listingIds: z
      .array(z.string().uuid("Setiap listingId harus berupa UUID valid."))
      .min(1)
      .max(MAX_CALCULATE_MARGINS_LISTINGS),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (new Set(val.listingIds).size !== val.listingIds.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["listingIds"],
        message: "listingIds tidak boleh mengandung duplikat.",
      });
    }
  });

export type CalculateMarginsToolInput = z.infer<typeof calculateMarginsToolInputSchema>;

/**
 * Tool 5: `recommend_price`
 * Reuses CORE-06 canonical 3-mode discriminated union (`TARGET_MARGIN` | `EXPLICIT_PRICE` | `RELATIVE_PRICE`)
 * encoded in ADR-006 decimal strings (`targetMargin`: `"0.15"`, `explicitPrice`: `"110000"`, `relativePriceChange`: `"0.10"`).
 */
export const recommendPriceToolInputSchema = z
  .object({
    listingIds: z
      .array(z.string().uuid("Setiap listingId harus berupa UUID valid."))
      .min(MIN_RECOMMENDATION_LISTINGS)
      .max(MAX_RECOMMENDATION_LISTINGS),
    pricing: recommendationPricingInputSchema,
  })
  .strict()
  .superRefine((val, ctx) => {
    if (new Set(val.listingIds).size !== val.listingIds.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["listingIds"],
        message: "listingIds tidak boleh mengandung duplikat.",
      });
    }
  });

export type RecommendPriceToolInput = z.infer<typeof recommendPriceToolInputSchema>;

/** Tool 6: `propose_price_change` (`recommendationIds` ONLY — never free-form prices) */
export const proposePriceChangeToolInputSchema = z
  .object({
    recommendationIds: z
      .array(z.string().uuid("Setiap recommendationId harus berupa UUID valid."))
      .min(MIN_RECOMMENDATION_LISTINGS)
      .max(MAX_RECOMMENDATION_LISTINGS),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (new Set(val.recommendationIds).size !== val.recommendationIds.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["recommendationIds"],
        message: "recommendationIds tidak boleh mengandung duplikat.",
      });
    }
  });

export type ProposePriceChangeToolInput = z.infer<typeof proposePriceChangeToolInputSchema>;

/** Tool 7: `get_proposal_status` */
export const getProposalStatusToolInputSchema = z
  .object({
    proposalId: z.string().uuid("proposalId harus berupa UUID valid."),
  })
  .strict();

export type GetProposalStatusToolInput = z.infer<typeof getProposalStatusToolInputSchema>;

/** Tool 8: `get_activity` */
export const getActivityToolInputSchema = z
  .object({
    proposalId: z.string().uuid("proposalId harus berupa UUID valid.").optional(),
    cursor: z.string().trim().min(1).max(512).optional(),
    limit: z.number().int().min(1).max(MAX_TOOL_PAGE_LIMIT).optional(),
  })
  .strict();

export type GetActivityToolInput = z.infer<typeof getActivityToolInputSchema>;

// ============================================================================
// 4. Narrow Domain Read Ports for Tools 2, 6, 7, 8
// ============================================================================

export interface ListingSalesSummaryItem {
  readonly listingId: string;
  readonly productId: string;
  readonly productName: string;
  readonly variantLabel: string | null;
  readonly connectionId: string;
  readonly connectionDisplayName: string;
  readonly provider: string;
  /** Exact decimal string from `listing_sales_stats.units` or `null` when unavailable (`null !== "0"`). */
  readonly unitsSold: string | null;
  readonly periodStart: string | null;
  readonly periodEnd: string | null;
  readonly periodType: string | null;
  readonly source: string | null;
  readonly observedAt: string | null;
  readonly freshness: DataFreshness;
  readonly isEstimated?: boolean;
}

export interface SalesSummaryReadResult {
  readonly period: "7d" | "30d";
  readonly coverageStatus: "COMPLETE" | "PARTIAL" | "UNAVAILABLE";
  readonly truncated?: boolean;
  readonly items: readonly ListingSalesSummaryItem[];
}

export interface AgentSalesReadPort {
  getSalesSummary(
    workspaceId: string,
    input: {
      readonly period: "7d" | "30d";
      readonly connectionId?: string;
      readonly listingIds?: readonly string[];
    },
  ): Promise<SalesSummaryReadResult>;
}

export const proposalExecutionItemSummaryDtoSchema = z
  .object({
    executionId: z.string().uuid(),
    listingId: z.string().uuid(),
    status: z.enum(EXECUTION_STATUSES),
    attempts: z.number().int().min(0).max(3),
    canRetry: z.boolean(),
    expectedPrice: positiveIdrStringSchema,
    targetPrice: positiveIdrStringSchema,
    readBackPrice: positiveIdrStringSchema.nullable(),
    readBackAt: z.string().datetime({ offset: true }).nullable(),
    lastErrorCode: z.string().nullable(),
    unknownAt: z.string().datetime({ offset: true }).nullable().optional(),
    verifyBy: z.string().datetime({ offset: true }).nullable().optional(),
    requiresReconciliation: z.boolean().optional(),
  })
  .strict();

export interface ProposalExecutionItemSummaryDto {
  readonly executionId: string;
  readonly listingId: string;
  readonly status: ExecutionStatus;
  readonly attempts: number;
  readonly canRetry: boolean;
  readonly expectedPrice: string;
  readonly targetPrice: string;
  readonly readBackPrice: string | null;
  readonly readBackAt: string | null;
  readonly lastErrorCode: string | null;
  readonly unknownAt?: string | null;
  readonly verifyBy?: string | null;
  readonly requiresReconciliation?: boolean;
}

const proposalToolAggregateOutcomeSchema = z.union([
  z.enum(PROPOSAL_AGGREGATE_STATUSES),
  z.enum(DERIVED_PROPOSAL_OUTCOMES),
]);

export const proposalStatusToolViewSchema = z
  .object({
    proposalId: z.string().uuid(),
    version: z.number().int().min(1),
    status: z.enum(PROPOSAL_STATUSES),
    expiresAt: z.string().datetime({ offset: true }),
    itemCount: z.number().int().min(0),
    derivedExecutionOutcome: proposalToolAggregateOutcomeSchema.nullable(),
    items: z.array(
      z
        .object({
          proposalItemId: z.string().uuid(),
          listingId: z.string().uuid(),
          recommendationId: z.string().uuid(),
          expectedPrice: positiveIdrStringSchema,
          targetPrice: positiveIdrStringSchema,
          costVersion: z.number().int().min(1),
        })
        .strict(),
    ),
    executions: z.array(proposalExecutionItemSummaryDtoSchema),
  })
  .strict();

export interface ProposalStatusToolView {
  readonly proposalId: string;
  readonly version: number;
  readonly status: ProposalStatus;
  readonly expiresAt: string;
  readonly itemCount: number;
  readonly derivedExecutionOutcome: ProposalAggregateStatus | DerivedProposalOutcome | null;
  readonly items: readonly {
    readonly proposalItemId: string;
    readonly listingId: string;
    readonly recommendationId: string;
    readonly expectedPrice: string;
    readonly targetPrice: string;
    readonly costVersion: number;
  }[];
  readonly executions: readonly ProposalExecutionItemSummaryDto[];
}

export interface AgentProposalReadPort {
  findRecommendationsByIds(
    workspaceId: string,
    recommendationIds: readonly string[],
  ): Promise<readonly PriceRecommendationRecord[]>;

  getProposalStatusView(
    workspaceId: string,
    proposalId: string,
    now: Date,
  ): Promise<ProposalStatusToolView | null>;
}

export interface SanitizedActivityItemDto {
  readonly id: string;
  readonly event: string;
  readonly actorType: AuditActorType;
  readonly entityType: string | null;
  readonly entityId: string | null;
  readonly proposalId: string | null;
  readonly executionId: string | null;
  readonly occurredAt: string;
  readonly summary: string;
  /** Nomor percobaan yang disebut di `summary`. */
  readonly attemptNumber?: number | null;
  readonly resetEpoch?: string;
  readonly links?: ActivityLinksDto;
  readonly evidence?: ActivityEvidenceDto | null;
}

export interface AgentActivityReadPort {
  listSanitizedActivity(
    workspaceId: string,
    filter: {
      readonly proposalId?: string;
      readonly cursor?: string;
      readonly limit: number;
    },
  ): Promise<{
    readonly items: readonly SanitizedActivityItemDto[];
    readonly nextCursor: string | null;
    readonly hasMore: boolean;
  }>;
}

export interface CostConfigToolView {
  readonly productId: string;
  readonly productName: string;
  readonly sku: string | null;
  readonly unit: string;
  readonly costCompleteness: CostCompleteness;
  readonly costVersion: number | null;
  readonly missingRequiredFields?: readonly string[];
  readonly hasMoreListings?: boolean;
  readonly cost: {
    readonly cogs: string | null;
    readonly packaging: string | null;
    readonly sellerDiscount: string | null;
    readonly adsPerUnit: string | null;
    readonly returnsPerUnit: string | null;
    readonly otherFixedPerUnit: string | null;
    readonly source: string;
    readonly assumptions: Readonly<Record<string, string>>;
    readonly createdAt: string;
  } | null;
  readonly listingConnections: readonly {
    readonly listingId: string;
    readonly connectionId: string;
    readonly connectionDisplayName: string;
    readonly provider: string;
    readonly feeRate: string | null;
  }[];
}

export interface AgentCostConfigReadPort {
  getProductCostConfig(workspaceId: string, productId: string): Promise<CostConfigToolView | null>;
}
