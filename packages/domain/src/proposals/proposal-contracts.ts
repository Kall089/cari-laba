import { z } from "zod";

import { providerCodeSchema, type ProviderCode } from "../catalog/catalog-contracts";
import {
  costCompletenessSchema,
  dataFreshnessSchema,
  executionStatusSchema,
  pricingModeSchema,
  proposalStatusSchema,
  type CostCompleteness,
  type DataFreshness,
  type ExecutionStatus,
  type PricingMode,
  type ProposalStatus,
} from "../enums/domain-enums";
import { AppError } from "../errors/app-error";
import { MAX_EXECUTION_ATTEMPTS } from "../execution/execution-evidence";
import { decimalRateStringSchema, type DecimalRate } from "../money/decimal-rate";
import {
  addIdr,
  formatIdrToString,
  idrStringSchema,
  positiveIdrStringSchema,
  type IdrAmount,
} from "../money/money-idr";
import type { TransactionScope } from "../ports/repositories";
import type {
  CreatePriceRecommendationPersistenceInput,
  RecommendationListingContext,
} from "../recommendations/recommendation-contracts";
import { RISK_SENSITIVITY_DISCLAIMER } from "../recommendations/risk-analysis";

/**
 * CORE-09 Proposal Lifecycle, Atomic Multi-Listing Revise, Reject & Summary Domain Contracts
 * (`ADR-010`, `DG-CORE-09-A..C`, `API_CONTRACTS.md §7.9, §7.10, §7.12, §7.13, §7.16`).
 *
 * Strictly pure domain layer: zero ORM, Next.js, BullMQ, Redis, or provider HTTP imports.
 */

export const PROPOSAL_TTL_MS = 15 * 60_000;
export const MIN_PROPOSAL_ITEMS = 1;
export const MAX_PROPOSAL_ITEMS = 10;
export const DEFAULT_PROPOSALS_PAGE_LIMIT = 20;
export const MAX_PROPOSALS_PAGE_LIMIT = 50;

/** Low-margin Beranda threshold: 10% in D6{1} scale (`0.10 * 10^6`). */
export const LOW_MARGIN_THRESHOLD_SCALED = 100_000n;

export const PROPOSAL_SOURCES = ["AGENT", "FIXED_FLOW", "FORM"] as const;
export type ProposalSource = (typeof PROPOSAL_SOURCES)[number];
export const proposalSourceSchema = z.enum(PROPOSAL_SOURCES);

export const PROPOSAL_AGGREGATE_STATUSES = [
  "PENDING",
  "APPROVED",
  "REJECTED",
  "EXPIRED",
  "SUPERSEDED",
  "EXECUTING",
  "PARTIAL",
  "VERIFIED",
  "FAILED",
  "UNVERIFIED",
] as const;
export type ProposalAggregateStatus = (typeof PROPOSAL_AGGREGATE_STATUSES)[number];
export const proposalAggregateStatusSchema = z.enum(PROPOSAL_AGGREGATE_STATUSES);

export const PROPOSAL_REJECT_IDEMPOTENCY_OPERATION = "PROPOSAL_REJECT";
export const PROPOSAL_REVISE_IDEMPOTENCY_OPERATION = "PROPOSAL_REVISE";
export const PROPOSAL_MUTATION_IDEMPOTENCY_TTL_MS = 24 * 60 * 60_000;

// ============================================================================
// Strict Request / Query Validation Schemas
// ============================================================================

export const proposalIdParamSchema = z.string().uuid();

const proposalPaginationLimitQuerySchema = z.preprocess((value) => {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    return Number(value.trim());
  }
  return value;
}, z.number().int().min(1).max(MAX_PROPOSALS_PAGE_LIMIT).default(DEFAULT_PROPOSALS_PAGE_LIMIT));

export const listProposalsQuerySchema = z
  .object({
    status: proposalStatusSchema.optional(),
    cursor: z.string().trim().min(1).max(512).optional(),
    limit: proposalPaginationLimitQuerySchema,
  })
  .strict();

export type ListProposalsQuery = z.infer<typeof listProposalsQuerySchema>;

export const rejectProposalRequestSchema = z
  .object({
    version: z.number().int().min(1),
  })
  .strict();

export type RejectProposalRequest = z.infer<typeof rejectProposalRequestSchema>;

export const reviseProposalChangeItemSchema = z
  .object({
    listingId: z.string().uuid("Setiap listingId pada perubahan harus berupa UUID valid."),
    price: positiveIdrStringSchema,
  })
  .strict();

export type ReviseProposalChangeItem = z.infer<typeof reviseProposalChangeItemSchema>;

export const reviseProposalRequestSchema = z
  .object({
    version: z.number().int().min(1),
    changes: z
      .array(reviseProposalChangeItemSchema)
      .min(MIN_PROPOSAL_ITEMS, "Minimal 1 perubahan harga listing harus disertakan.")
      .max(MAX_PROPOSAL_ITEMS, `Maksimal ${MAX_PROPOSAL_ITEMS} perubahan listing per revisi.`),
  })
  .strict()
  .superRefine((val, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < val.changes.length; i += 1) {
      const listingId = val.changes[i]!.listingId;
      if (seen.has(listingId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["changes", i, "listingId"],
          message: "Daftar perubahan harga tidak boleh memuat listingId duplikat.",
        });
      }
      seen.add(listingId);
    }
  });

export type ReviseProposalRequest = z.infer<typeof reviseProposalRequestSchema>;

export const getSummaryQuerySchema = z
  .object({
    runId: z.string().uuid().optional(),
  })
  .strict();

export type GetSummaryQuery = z.infer<typeof getSummaryQuerySchema>;

// ============================================================================
// Public Response DTO Schemas
// ============================================================================

export const proposalCardDtoSchema = z
  .object({
    id: z.string().uuid(),
    proposalGroupId: z.string().uuid(),
    version: z.number().int().min(1),
    status: proposalStatusSchema,
    aggregateStatus: proposalAggregateStatusSchema,
    source: proposalSourceSchema,
    agentRunId: z.string().uuid().nullable(),
    createdAt: z.string().datetime({ offset: true }),
    expiresAt: z.string().datetime({ offset: true }),
    itemCount: z.number().int().min(0),
    summary: z
      .object({
        potentialMonthlyDelta: idrStringSchema.nullable(),
        currencyCode: z.literal("IDR"),
      })
      .strict(),
  })
  .strict();

export type ProposalCardDto = z.infer<typeof proposalCardDtoSchema>;

export const listProposalsResponseDtoSchema = z
  .object({
    items: z.array(proposalCardDtoSchema),
    nextCursor: z.string().min(1).max(512).nullable(),
    hasMore: z.boolean(),
  })
  .strict();

export type ListProposalsResponseDto = z.infer<typeof listProposalsResponseDtoSchema>;

export const proposalDetailItemDtoSchema = z
  .object({
    id: z.string().uuid(),
    listingId: z.string().uuid(),
    product: z
      .object({
        id: z.string().uuid(),
        name: z.string().min(1).max(240),
      })
      .strict(),
    connection: z
      .object({
        id: z.string().uuid(),
        displayName: z.string().min(1).max(160),
        provider: providerCodeSchema,
      })
      .strict(),
    recommendationId: z.string().uuid(),
    mode: pricingModeSchema,
    expectedPrice: positiveIdrStringSchema,
    targetPrice: positiveIdrStringSchema,
    costVersion: z.number().int().min(1),
    snapshotVersion: z.number().int().min(1),
    effectiveFeeRate: decimalRateStringSchema,
    currentMargin: decimalRateStringSchema,
    targetMargin: decimalRateStringSchema,
    currentContribution: idrStringSchema,
    targetContribution: idrStringSchema,
    monthlyUnits: z.string().nullable(),
    monthlyDelta: idrStringSchema.nullable(),
    costCompleteness: costCompletenessSchema,
    assumptions: z.record(z.string(), z.unknown()),
    riskScenarios: z.array(z.record(z.string(), z.unknown())),
    canApprove: z.boolean(),
    stale: z.boolean(),
    staleReasons: z.array(z.string()),
  })
  .strict();

export type ProposalDetailItemDto = z.infer<typeof proposalDetailItemDtoSchema>;

export const proposalDetailApprovalDtoSchema = z
  .object({
    id: z.string().uuid(),
    proposalId: z.string().uuid(),
    proposalVersion: z.number().int().min(1),
    approvedBy: z.string().uuid(),
    approvedAt: z.string().datetime({ offset: true }),
    selectedListingIds: z.array(z.string().uuid()),
  })
  .strict();

export type ProposalDetailApprovalDto = z.infer<typeof proposalDetailApprovalDtoSchema>;

export const proposalDetailExecutionDtoSchema = z
  .object({
    id: z.string().uuid(),
    listingId: z.string().uuid(),
    status: executionStatusSchema,
    expectedPrice: positiveIdrStringSchema,
    targetPrice: positiveIdrStringSchema,
    observedPrice: positiveIdrStringSchema.nullable(),
    attempts: z.number().int().min(0),
    maxAttempts: z.number().int().min(1),
    canRetry: z.boolean(),
    retryDisabledAt: z.string().datetime({ offset: true }).nullable(),
    executeBy: z.string().datetime({ offset: true }),
    startedAt: z.string().datetime({ offset: true }).nullable(),
    finishedAt: z.string().datetime({ offset: true }).nullable(),
    verifiedAt: z.string().datetime({ offset: true }).nullable(),
    unknownAt: z.string().datetime({ offset: true }).nullable(),
    verifyBy: z.string().datetime({ offset: true }).nullable(),
    requiresReconciliation: z.boolean(),
    lastErrorCode: z.string().max(80).nullable(),
  })
  .strict();

export type ProposalDetailExecutionDto = z.infer<typeof proposalDetailExecutionDtoSchema>;

export const proposalDetailResponseDtoSchema = z
  .object({
    proposal: z
      .object({
        id: z.string().uuid(),
        proposalGroupId: z.string().uuid(),
        version: z.number().int().min(1),
        status: proposalStatusSchema,
        source: proposalSourceSchema,
        agentRunId: z.string().uuid().nullable(),
        supersedesId: z.string().uuid().nullable(),
        createdAt: z.string().datetime({ offset: true }),
        expiresAt: z.string().datetime({ offset: true }),
        resetEpoch: z.number().int().min(0),
      })
      .strict(),
    items: z.array(proposalDetailItemDtoSchema),
    approval: proposalDetailApprovalDtoSchema.nullable(),
    executions: z.array(proposalDetailExecutionDtoSchema),
    summary: z
      .object({
        potentialMonthlyDelta: idrStringSchema.nullable(),
        approvedMonthlyDelta: idrStringSchema.nullable(),
        verifiedMonthlyDelta: idrStringSchema.nullable(),
        excludedWithoutValidVolumeCount: z.number().int().min(0),
        currencyCode: z.literal("IDR"),
        aggregateStatus: proposalAggregateStatusSchema,
        isSensitivitySimulation: z.literal(true),
        disclaimer: z.string().min(1),
      })
      .strict(),
  })
  .strict();

export type ProposalDetailResponseDto = z.infer<typeof proposalDetailResponseDtoSchema>;

export const rejectProposalResponseDtoSchema = z
  .object({
    proposalId: z.string().uuid(),
    version: z.number().int().min(1),
    status: z.literal("REJECTED"),
    rejectedAt: z.string().datetime({ offset: true }),
  })
  .strict();

export type RejectProposalResponseDto = z.infer<typeof rejectProposalResponseDtoSchema>;

export const reviseProposalResponseItemDtoSchema = z
  .object({
    listingId: z.string().uuid(),
    recommendationId: z.string().uuid(),
    expectedPrice: positiveIdrStringSchema,
    targetPrice: positiveIdrStringSchema,
    currentMargin: decimalRateStringSchema,
    targetMargin: decimalRateStringSchema,
    monthlyDelta: idrStringSchema.nullable(),
  })
  .strict();

export type ReviseProposalResponseItemDto = z.infer<typeof reviseProposalResponseItemDtoSchema>;

export const reviseProposalResponseDtoSchema = z
  .object({
    oldProposalId: z.string().uuid(),
    newProposalId: z.string().uuid(),
    proposalGroupId: z.string().uuid(),
    version: z.number().int().min(1),
    status: z.literal("PENDING"),
    items: z.array(reviseProposalResponseItemDtoSchema).min(1),
    summary: z
      .object({
        potentialMonthlyDelta: idrStringSchema.nullable(),
        currencyCode: z.literal("IDR"),
      })
      .strict(),
    expiresAt: z.string().datetime({ offset: true }),
  })
  .strict();

export type ReviseProposalResponseDto = z.infer<typeof reviseProposalResponseDtoSchema>;

export const summaryResponseDtoSchema = z
  .object({
    runId: z.string().uuid().nullable(),
    currencyCode: z.literal("IDR"),
    period: z.literal("MONTH"),
    potensiAwal: idrStringSchema.nullable(),
    potensi: idrStringSchema.nullable(),
    disetujui: idrStringSchema.nullable(),
    terbukti: idrStringSchema.nullable(),
    pendingProposalCount: z.number().int().min(0),
    incompleteCostCount: z.number().int().min(0),
    lowMarginListingCount: z.number().int().min(0),
    excludedWithoutValidVolumeCount: z.number().int().min(0),
    isSensitivitySimulation: z.literal(true),
    disclaimer: z.string().min(1),
    asOf: z.string().datetime({ offset: true }),
    freshness: dataFreshnessSchema,
  })
  .strict();

export type SummaryResponseDto = z.infer<typeof summaryResponseDtoSchema>;

// ============================================================================
// Pure Domain Calculators & Helpers
// ============================================================================

export function parseProposalSource(raw: string): ProposalSource {
  const parsed = proposalSourceSchema.safeParse(raw);
  if (parsed.success) {
    return parsed.data;
  }
  return "FORM";
}

/**
 * Resolves the effective proposal status on read/write without mutating historical snapshots.
 * Boundary: `expiresAt <= now` means EXPIRED.
 */
export function resolveEffectiveProposalStatus(
  storedStatus: ProposalStatus,
  expiresAt: Date,
  now: Date,
): ProposalStatus {
  if (storedStatus === "PENDING" && expiresAt.getTime() <= now.getTime()) {
    return "EXPIRED";
  }
  return storedStatus;
}

/**
 * Authoritative backend retry eligibility policy (`APPROVAL_EXECUTION_SPEC.md §8`, `API_CONTRACTS.md §7.14`).
 * `UNKNOWN` and `UNVERIFIED` NEVER return `true` — blind write retry is strictly forbidden.
 */
export function computeExecutionCanRetry(
  execution: {
    readonly status: ExecutionStatus;
    readonly canRetry: boolean;
    readonly attempts: number;
    readonly maxAttempts: number;
    readonly retryDisabledAt: Date | null;
    readonly executeBy: Date;
  },
  proposalResetEpochMatchesWorkspace: boolean,
  now: Date,
): boolean {
  if (!proposalResetEpochMatchesWorkspace) {
    return false;
  }
  if (execution.status !== "FAILED") {
    return false;
  }
  if (!execution.canRetry || execution.retryDisabledAt !== null) {
    return false;
  }
  const effectiveMaxAttempts = Math.min(execution.maxAttempts, MAX_EXECUTION_ATTEMPTS);
  if (execution.attempts >= effectiveMaxAttempts) {
    return false;
  }
  return execution.executeBy.getTime() > now.getTime();
}

/**
 * Derives aggregate status across a proposal and its per-listing executions.
 * `PARTIAL` is strictly a derived aggregate status; `UNKNOWN`/`UNVERIFIED` NEVER collapse to `VERIFIED`.
 */
export function deriveProposalAggregateStatus(
  effectiveProposalStatus: ProposalStatus,
  executions: readonly { readonly status: ExecutionStatus }[],
): ProposalAggregateStatus {
  if (effectiveProposalStatus !== "APPROVED") {
    return effectiveProposalStatus;
  }

  if (executions.length === 0) {
    return "APPROVED";
  }

  let hasInFlight = false;
  let hasVerified = false;
  let hasNonVerified = false;
  let hasUnverified = false;

  for (const exec of executions) {
    if (exec.status === "QUEUED" || exec.status === "EXECUTING" || exec.status === "UNKNOWN") {
      hasInFlight = true;
    }
    if (exec.status === "VERIFIED") {
      hasVerified = true;
    } else {
      hasNonVerified = true;
    }
    if (exec.status === "UNVERIFIED") {
      hasUnverified = true;
    }
  }

  if (hasInFlight) {
    return "EXECUTING";
  }
  if (hasVerified && !hasNonVerified) {
    return "VERIFIED";
  }
  if (hasVerified && hasNonVerified) {
    return "PARTIAL";
  }
  if (hasUnverified) {
    return "UNVERIFIED";
  }
  return "FAILED";
}

export interface MonthlyDeltaAggregation {
  readonly sum: string | null;
  readonly excludedWithoutValidVolumeCount: number;
}

/**
 * Aggregates nullable BigInt `monthlyDelta` values honestly (`DG-CORE-09-B`):
 * - Empty input set -> `{ sum: "0", excludedWithoutValidVolumeCount: 0 }`.
 * - Non-empty input set where ALL items have `monthlyDelta === null` -> `{ sum: null, excludedWithoutValidVolumeCount: items.length }`
 *   (missing volume is NEVER fabricated as zero).
 * - Mixed input set -> exact BigInt sum of non-null deltas + count of excluded items without valid volume.
 */
export function sumNullableMonthlyDeltas(
  items: readonly { readonly monthlyDelta: IdrAmount | null }[],
): MonthlyDeltaAggregation {
  if (items.length === 0) {
    return {
      sum: "0",
      excludedWithoutValidVolumeCount: 0,
    };
  }

  let total: IdrAmount = 0n;
  let includedCount = 0;
  let excludedCount = 0;

  for (const item of items) {
    if (item.monthlyDelta === null) {
      excludedCount += 1;
      continue;
    }
    includedCount += 1;
    total = addIdr(total, item.monthlyDelta);
  }

  return {
    sum: includedCount > 0 ? formatIdrToString(total) : null,
    excludedWithoutValidVolumeCount: excludedCount,
  };
}

export function deriveAggregateWorkspaceFreshness(
  freshnesses: readonly DataFreshness[],
): DataFreshness {
  if (freshnesses.length === 0) {
    return "UNKNOWN";
  }
  if (freshnesses.some((f) => f === "CONFLICT")) {
    return "CONFLICT";
  }
  if (freshnesses.some((f) => f === "UNKNOWN")) {
    return "UNKNOWN";
  }
  if (freshnesses.some((f) => f === "STALE")) {
    return "STALE";
  }
  return "FRESH";
}

// ============================================================================
// Pure Base64URL Keyset Pagination Cursor (Bound to Workspace & Status Filter)
// ============================================================================

const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function encodeAsciiBase64Url(input: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code > 127) {
      throw new AppError({
        code: "INTERNAL_ERROR",
        message: "Cursor payload harus berisi karakter ASCII.",
      });
    }
    bytes.push(code);
  }

  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];

    out += BASE64URL_ALPHABET[b0 >> 2]!;
    out += BASE64URL_ALPHABET[((b0 & 0x03) << 4) | ((b1 ?? 0) >> 4)]!;
    if (b1 !== undefined) {
      out += BASE64URL_ALPHABET[((b1 & 0x0f) << 2) | ((b2 ?? 0) >> 6)]!;
    }
    if (b2 !== undefined) {
      out += BASE64URL_ALPHABET[b2 & 0x3f]!;
    }
  }
  return out;
}

function decodeAsciiBase64Url(encoded: string): string | null {
  if (!/^[A-Za-z0-9_-]+$/.test(encoded) || encoded.length % 4 === 1) {
    return null;
  }

  const lookup = new Map<string, number>();
  for (let i = 0; i < BASE64URL_ALPHABET.length; i += 1) {
    lookup.set(BASE64URL_ALPHABET[i]!, i);
  }

  const bytes: number[] = [];
  for (let i = 0; i < encoded.length; i += 4) {
    const c0 = lookup.get(encoded[i]!);
    const c1 = lookup.get(encoded[i + 1]!);
    const c2 = i + 2 < encoded.length ? lookup.get(encoded[i + 2]!) : undefined;
    const c3 = i + 3 < encoded.length ? lookup.get(encoded[i + 3]!) : undefined;

    if (c0 === undefined || c1 === undefined) {
      return null;
    }
    bytes.push((c0 << 2) | (c1 >> 4));
    if (c2 !== undefined) {
      bytes.push(((c1 & 0x0f) << 4) | (c2 >> 2));
      if (c3 !== undefined) {
        bytes.push(((c2 & 0x03) << 6) | c3);
      }
    }
  }

  let result = "";
  for (const byte of bytes) {
    result += String.fromCharCode(byte);
  }
  return result;
}

const proposalListCursorPayloadSchema = z
  .object({
    v: z.literal(1),
    w: z.string().uuid(),
    s: proposalStatusSchema.nullable(),
    t: z.string().datetime({ offset: true }),
    i: z.string().uuid(),
  })
  .strict();

export interface ProposalListCursorData {
  readonly workspaceId: string;
  readonly statusFilter: ProposalStatus | null;
  readonly createdAt: Date;
  readonly id: string;
}

export function encodeProposalListCursor(data: ProposalListCursorData): string {
  const payload = JSON.stringify({
    v: 1,
    w: data.workspaceId,
    s: data.statusFilter,
    t: data.createdAt.toISOString(),
    i: data.id,
  });
  return encodeAsciiBase64Url(payload);
}

export function decodeProposalListCursor(
  rawCursor: string,
  expectedWorkspaceId: string,
  expectedStatusFilter: ProposalStatus | null,
): ProposalListCursorData {
  const decoded = decodeAsciiBase64Url(rawCursor.trim());
  if (!decoded) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Parameter cursor tidak valid.",
      details: [{ field: "cursor", issue: "invalid_cursor" }],
    });
  }

  let json: unknown;
  try {
    json = JSON.parse(decoded);
  } catch {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Parameter cursor tidak valid.",
      details: [{ field: "cursor", issue: "invalid_cursor" }],
    });
  }

  const parsed = proposalListCursorPayloadSchema.safeParse(json);
  if (!parsed.success) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Parameter cursor tidak valid.",
      details: [{ field: "cursor", issue: "invalid_cursor" }],
    });
  }

  if (parsed.data.w !== expectedWorkspaceId || parsed.data.s !== expectedStatusFilter) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Cursor tidak cocok dengan workspace atau filter status saat ini.",
      details: [{ field: "cursor", issue: "cursor_scope_mismatch" }],
    });
  }

  return {
    workspaceId: parsed.data.w,
    statusFilter: parsed.data.s,
    createdAt: new Date(parsed.data.t),
    id: parsed.data.i,
  };
}

// ============================================================================
// Persistence Port Contracts (`ProposalPersistencePort`)
// ============================================================================

export interface ProposalPreReviseItemSnapshot {
  readonly proposalItemId: string;
  readonly listingId: string;
  readonly recommendationId: string;
  readonly expectedPrice: IdrAmount;
  readonly targetPrice: IdrAmount;
  readonly costVersion: number;
  readonly snapshotVersion: number;
  readonly effectiveFeeRate: DecimalRate;
  readonly context: RecommendationListingContext | null;
}

export interface ProposalPreReviseSnapshot {
  readonly proposal: {
    readonly id: string;
    readonly workspaceId: string;
    readonly proposalGroupId: string;
    readonly version: number;
    readonly status: ProposalStatus;
    readonly source: ProposalSource;
    readonly agentRunId: string | null;
    readonly expiresAt: Date;
    readonly resetEpoch: bigint;
  };
  readonly items: readonly ProposalPreReviseItemSnapshot[];
}

export interface StoredProposalIdempotencyHit<TResponse> {
  readonly requestHash: string;
  readonly status: "IN_PROGRESS" | "COMPLETED" | "FAILED";
  readonly responseSnapshot: TResponse | null;
}

export interface CreateProposalFromRecommendationsInput {
  readonly workspaceId: string;
  readonly actorId: string;
  readonly expectedResetEpoch: bigint;
  readonly agentRunId: string | null;
  readonly source: ProposalSource | null;
  readonly recommendationIds: readonly string[];
  readonly correlationId: string;
  readonly now: Date;
}

export interface CreateProposalFromRecommendationsResult {
  readonly proposalId: string;
  readonly proposalGroupId: string;
  readonly version: number;
  readonly itemCount: number;
  readonly expiresAt: Date;
  readonly status: ProposalStatus;
  readonly supersededProposalIds: readonly string[];
}

export interface RejectProposalPersistenceInput {
  readonly workspaceId: string;
  readonly actorId: string;
  readonly expectedResetEpoch: bigint;
  readonly proposalId: string;
  readonly version: number;
  readonly correlationId: string;
  readonly idempotencyKey: string | null;
  readonly requestHash: string | null;
  readonly now: Date;
}

export interface CommitRevisedProposalPersistenceInput {
  readonly workspaceId: string;
  readonly actorId: string;
  readonly expectedResetEpoch: bigint;
  readonly oldProposalId: string;
  readonly expectedVersion: number;
  readonly changedListingIds: ReadonlySet<string>;
  readonly targetPriceByListingId: ReadonlyMap<string, IdrAmount>;
  readonly providerConstraintsByListingId: ReadonlyMap<
    string,
    NonNullable<RecommendationListingContext["providerConstraints"]>
  >;
  readonly correlationId: string;
  readonly idempotencyKey: string | null;
  readonly requestHash: string | null;
  readonly now: Date;
  readonly evaluateItem: (params: {
    readonly listingId: string;
    readonly context: RecommendationListingContext;
    readonly requestedPrice: IdrAmount;
    readonly isChanged: boolean;
  }) => {
    readonly persistenceInput: CreatePriceRecommendationPersistenceInput;
    readonly responseItem: Omit<ReviseProposalResponseItemDto, "recommendationId">;
    readonly monthlyDelta: IdrAmount | null;
  };
}

export interface ProposalListItemRow {
  readonly id: string;
  readonly proposalGroupId: string;
  readonly version: number;
  readonly status: ProposalStatus;
  readonly source: ProposalSource;
  readonly agentRunId: string | null;
  readonly createdAt: Date;
  readonly expiresAt: Date;
  readonly itemCount: number;
  readonly potentialMonthlyDelta: string | null;
  readonly executionStatuses: readonly ExecutionStatus[];
}

export interface ProposalSummaryProposalItemData {
  readonly listingId: string;
  readonly monthlyDelta: IdrAmount | null;
}

export interface ProposalSummaryApprovalItemData {
  readonly listingId: string;
  readonly monthlyDelta: IdrAmount | null;
  readonly executionStatus: ExecutionStatus | null;
}

export interface ProposalSummaryGroupVersionData {
  readonly proposalId: string;
  readonly proposalGroupId: string;
  readonly version: number;
  readonly status: ProposalStatus;
  readonly expiresAt: Date;
  readonly agentRunId: string | null;
  readonly items: readonly ProposalSummaryProposalItemData[];
  readonly approvalItems: readonly ProposalSummaryApprovalItemData[];
}

export interface WorkspaceOperationalCountersData {
  readonly pendingProposalCount: number;
  readonly incompleteCostCount: number;
  readonly lowMarginListingCount: number;
  readonly freshness: DataFreshness;
}

export interface SummaryPersistenceData {
  readonly runId: string | null;
  readonly initialRunRecommendations: readonly {
    readonly listingId: string;
    readonly expectedPrice: IdrAmount;
    readonly targetPrice: IdrAmount;
    readonly status: string;
    readonly expiresAt: Date | null;
    readonly monthlyDelta: IdrAmount | null;
  }[];
  readonly proposalVersions: readonly ProposalSummaryGroupVersionData[];
  readonly counters: WorkspaceOperationalCountersData;
}

export interface ProposalPersistencePort {
  createProposalFromRecommendations(
    input: CreateProposalFromRecommendationsInput,
    tx: TransactionScope,
  ): Promise<CreateProposalFromRecommendationsResult>;

  /**
   * Atomically transitions a `PENDING` proposal whose `expires_at <= now` to `EXPIRED`
   * and releases all its active `PENDING_PROPOSAL` reservations. Returns `true` if
   * the proposal was transitioned or is already `EXPIRED`.
   * MUST run in its own committed transaction before the caller throws `410 EXPIRED`.
   */
  expireProposalIfPastDeadline(
    workspaceId: string,
    proposalId: string,
    actorId: string,
    expectedResetEpoch: bigint,
    correlationId: string,
    now: Date,
  ): Promise<{ readonly found: boolean; readonly isExpired: boolean }>;

  findIdempotencyRecord<TResponse>(
    workspaceId: string,
    operation: string,
    idempotencyKey: string,
    schema: z.ZodType<TResponse>,
    tx?: TransactionScope,
  ): Promise<StoredProposalIdempotencyHit<TResponse> | null>;

  rejectProposal(
    input: RejectProposalPersistenceInput,
    tx: TransactionScope,
  ): Promise<RejectProposalResponseDto>;

  loadPreReviseSnapshot(
    workspaceId: string,
    proposalId: string,
  ): Promise<ProposalPreReviseSnapshot | null>;

  commitRevisedProposal(
    input: CommitRevisedProposalPersistenceInput,
    tx: TransactionScope,
  ): Promise<ReviseProposalResponseDto>;

  listProposals(params: {
    readonly workspaceId: string;
    readonly currentResetEpoch: bigint;
    readonly statusFilter: ProposalStatus | null;
    readonly cursor: ProposalListCursorData | null;
    readonly limit: number;
    readonly now: Date;
  }): Promise<{
    readonly rows: readonly ProposalListItemRow[];
    readonly hasMore: boolean;
  }>;

  getProposalDetail(params: {
    readonly workspaceId: string;
    readonly currentResetEpoch: bigint;
    readonly proposalId: string;
    readonly now: Date;
  }): Promise<ProposalDetailResponseDto | null>;

  loadSummaryData(params: {
    readonly workspaceId: string;
    readonly currentResetEpoch: bigint;
    readonly runId: string | null;
    readonly now: Date;
  }): Promise<SummaryPersistenceData>;
}

export { RISK_SENSITIVITY_DISCLAIMER };
export type { ProviderCode, PricingMode, CostCompleteness, DataFreshness };
