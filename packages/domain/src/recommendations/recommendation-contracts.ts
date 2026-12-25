import { z } from "zod";

import type { ProductCostRecord } from "../catalog/cost-dto";
import type { ProviderCode } from "../catalog/catalog-contracts";
import type {
  ConnectionStatus,
  CostCompleteness,
  DataFreshness,
  ListingReservationReason,
  ListingStatus,
  PricingMode,
  ProductStatus,
  ProviderCapability,
  RecommendationStatus,
} from "../enums/domain-enums";
import { AppError } from "../errors/app-error";
import {
  DECIMAL_RATE_SCALE,
  decimalRateStringSchema,
  parseDecimalRate,
  parseUnitIntervalDecimalRate,
  unitIntervalDecimalRateStringSchema,
  type DecimalRate,
} from "../money/decimal-rate";
import {
  parsePositiveIdrString,
  positiveIdrStringSchema,
  type CurrencyCode,
  type IdrAmount,
} from "../money/money-idr";
import type { TransactionScope } from "../ports/repositories";

/**
 * CORE-06 Recommendation Domain Foundation & Strict Contracts.
 *
 * Enforces:
 * - Listing scope strictly bounded to 1..10 unique listings (`BUSINESS_RULES.md §9.5`, `A03`).
 * - XOR discriminated union pricing modes (`TARGET_MARGIN` | `EXPLICIT_PRICE` | `RELATIVE_PRICE`, `A01`).
 * - Signed ratio contract for `RELATIVE_PRICE` (`"0.05"` = +5%, `"-0.05"` = -5%, zero rejected as no-op,
 *   outside `[-0.30, +0.30]` rejected — never clamped).
 * - Explicit provenance (`OWNER_FORM` | `FIXED_WORKFLOW` | `AGENT_TOOL_INPUT`); no hidden defaults.
 * - Nullable recommendation `expiresAt` (`DATABASE_SCHEMA.md §6.10`) — never invents 15m proposal expiry.
 * - Zero ORM, Next.js, LLM, or provider SDK dependencies.
 */

export const MIN_RECOMMENDATION_LISTINGS = 1;
export const MAX_RECOMMENDATION_LISTINGS = 10;

/** Inclusive ±30% price movement guardrail in D6{1} scaled units (`0.30 * 10^6`). */
export const MAX_PRICE_CHANGE_RATIO_SCALED = 300_000n;
export const MIN_PRICE_CHANGE_RATIO_SCALED = -300_000n;

/** Fixed-point scale matching PostgreSQL `NUMERIC(18, 3)` for sales volume units. */
export const VOLUME_UNITS_SCALE = 3;
export const VOLUME_UNITS_SCALE_FACTOR = 1_000n;
export const VOLUME_UNITS_STRING_PATTERN = /^(?:0|[1-9]\d{0,14})(?:\.\d{1,3})?$/;

export const RECOMMENDATION_INPUT_SOURCES = [
  "OWNER_FORM",
  "FIXED_WORKFLOW",
  "AGENT_TOOL_INPUT",
] as const;

export type RecommendationInputSource = (typeof RECOMMENDATION_INPUT_SOURCES)[number];

export const targetMarginPricingInputSchema = z
  .object({
    mode: z.literal("TARGET_MARGIN"),
    /** Desired contribution margin ratio in [0, 1) as decimal string (e.g. "0.15" for 15%). */
    targetMargin: unitIntervalDecimalRateStringSchema,
  })
  .strict();

export const explicitPricePricingInputSchema = z
  .object({
    mode: z.literal("EXPLICIT_PRICE"),
    /** Owner-supplied integer Rupiah selling price string (e.g. "110000"), never silently rounded. */
    explicitPrice: positiveIdrStringSchema,
  })
  .strict();

export const relativePricePricingInputSchema = z
  .object({
    mode: z.literal("RELATIVE_PRICE"),
    /**
     * Signed relative change ratio as decimal string:
     * `"0.05"` = +5%, `"-0.05"` = -5%, `"0"` rejected as no-op, outside `[-0.30, +0.30]` rejected.
     */
    relativePriceChange: decimalRateStringSchema,
  })
  .strict();

export const recommendationPricingInputSchema = z.discriminatedUnion("mode", [
  targetMarginPricingInputSchema,
  explicitPricePricingInputSchema,
  relativePricePricingInputSchema,
]);

export type RecommendationPricingInputDto = z.infer<typeof recommendationPricingInputSchema>;

export type ParsedRecommendationPricingInput =
  | {
      readonly mode: "TARGET_MARGIN";
      readonly targetMargin: DecimalRate;
      readonly rawInput: string;
    }
  | {
      readonly mode: "EXPLICIT_PRICE";
      readonly explicitPrice: IdrAmount;
      readonly rawInput: string;
    }
  | {
      readonly mode: "RELATIVE_PRICE";
      readonly relativePriceChange: DecimalRate;
      readonly rawInput: string;
    };

export const recommendationProvenanceInputSchema = z
  .object({
    source: z.enum(RECOMMENDATION_INPUT_SOURCES),
    inputSpan: z.string().trim().min(1).max(200).optional(),
    workflowConfigId: z.string().trim().min(1).max(80).optional(),
  })
  .strict();

export type RecommendationProvenanceInput = z.infer<typeof recommendationProvenanceInputSchema>;

export const createPriceRecommendationsRequestSchema = z
  .object({
    listingIds: z
      .array(z.string().uuid("Setiap listingId harus berupa UUID valid."))
      .min(MIN_RECOMMENDATION_LISTINGS, "Minimal 1 listing harus dipilih.")
      .max(MAX_RECOMMENDATION_LISTINGS, "Maksimal 10 listing per permintaan rekomendasi."),
    pricing: recommendationPricingInputSchema,
    provenance: recommendationProvenanceInputSchema,
    agentRunId: z.string().uuid().nullable().optional(),
    /** Optional explicit recommendation expiry ISO timestamp; defaults to `null` (never invents 15m). */
    expiresAt: z.string().datetime({ offset: true }).nullable().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    const uniqueCount = new Set(val.listingIds).size;
    if (uniqueCount !== val.listingIds.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["listingIds"],
        message: "Daftar listingIds tidak boleh mengandung duplikat.",
      });
    }
  });

export type CreatePriceRecommendationsRequest = z.infer<
  typeof createPriceRecommendationsRequestSchema
>;

/**
 * Parses and validates a discriminated-union pricing mode DTO into exact BigInt / DecimalRate
 * domain primitives with zero floating-point conversion.
 */
export function parseRecommendationPricingInput(
  dto: RecommendationPricingInputDto,
): ParsedRecommendationPricingInput {
  switch (dto.mode) {
    case "TARGET_MARGIN": {
      const targetMargin = parseUnitIntervalDecimalRate(dto.targetMargin, "pricing.targetMargin");
      return Object.freeze({
        mode: "TARGET_MARGIN",
        targetMargin,
        rawInput: dto.targetMargin,
      });
    }

    case "EXPLICIT_PRICE": {
      const explicitPrice = parsePositiveIdrString(dto.explicitPrice, "pricing.explicitPrice");
      return Object.freeze({
        mode: "EXPLICIT_PRICE",
        explicitPrice,
        rawInput: dto.explicitPrice,
      });
    }

    case "RELATIVE_PRICE": {
      const relativePriceChange = parseDecimalRate(
        dto.relativePriceChange,
        "pricing.relativePriceChange",
      );
      if (relativePriceChange.scaled === 0n) {
        throw new AppError({
          code: "VALIDATION_ERROR",
          message: "Perubahan harga relatif tidak boleh bernilai nol (no-op).",
          details: [{ field: "pricing.relativePriceChange", issue: "relative_change_zero_noop" }],
        });
      }
      if (
        relativePriceChange.scaled < MIN_PRICE_CHANGE_RATIO_SCALED ||
        relativePriceChange.scaled > MAX_PRICE_CHANGE_RATIO_SCALED
      ) {
        throw new AppError({
          code: "PRICE_BOUND",
          message:
            "Perubahan harga relatif harus berada dalam rentang -30% hingga +30% (-0.30 s.d. 0.30).",
          details: [
            { field: "pricing.relativePriceChange", issue: "relative_change_out_of_bound" },
          ],
        });
      }
      return Object.freeze({
        mode: "RELATIVE_PRICE",
        relativePriceChange,
        rawInput: dto.relativePriceChange,
      });
    }
  }
}

/**
 * Enforces explicit listing/variant disambiguation (A02):
 * if a structured query/lookup produces 0 or > 1 candidate listings without an explicit
 * Owner listing selection, fails safely with a clarification-required validation error
 * rather than guessing which listing or variant to reprice.
 */
export function assertUnambiguousListingSelection(
  candidateListingIds: readonly string[],
  explicitSelectionRequested = false,
): readonly string[] {
  if (candidateListingIds.length === 0) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message:
        "Listing target tidak ditemukan. Pilih listing secara spesifik sebelum menghitung rekomendasi.",
      details: [{ field: "listingIds", issue: "listing_selection_required" }],
    });
  }

  if (!explicitSelectionRequested && candidateListingIds.length > 1) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message:
        "Terdapat lebih dari satu listing atau varian yang cocok. Klarifikasi dan pilih listing spesifik yang dimaksud.",
      details: [{ field: "listingIds", issue: "ambiguous_listing_selection" }],
    });
  }

  if (candidateListingIds.length > MAX_RECOMMENDATION_LISTINGS) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: `Maksimal ${MAX_RECOMMENDATION_LISTINGS} listing per permintaan rekomendasi. Perkecil cakupan pilihan.`,
      details: [{ field: "listingIds", issue: "max_listings_exceeded" }],
    });
  }

  return candidateListingIds;
}

/**
 * Exact fixed-point parser for `NUMERIC(18, 3)` sales volume units (e.g. `"30"`, `"12.500"`).
 * Preserves `null` as `null` — missing volume is NEVER coerced to zero.
 */
export function parseSalesUnitsToScaled(raw: string, fieldName = "units"): bigint {
  if (typeof raw !== "string" || !VOLUME_UNITS_STRING_PATTERN.test(raw)) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: `Nilai volume ${fieldName} harus berupa string angka non-negatif valid (maksimal 3 digit pecahan).`,
      details: [{ field: fieldName, issue: "invalid_volume_units" }],
    });
  }
  const [intPart = "0", fracPart = ""] = raw.split(".");
  const paddedFrac = fracPart.padEnd(VOLUME_UNITS_SCALE, "0");
  return BigInt(intPart) * VOLUME_UNITS_SCALE_FACTOR + BigInt(paddedFrac);
}

export function formatScaledSalesUnits(unitsScaled: bigint): string {
  const isNegative = unitsScaled < 0n;
  const abs = isNegative ? -unitsScaled : unitsScaled;
  const intPart = (abs / VOLUME_UNITS_SCALE_FACTOR).toString(10);
  const fracPart = (abs % VOLUME_UNITS_SCALE_FACTOR)
    .toString(10)
    .padStart(VOLUME_UNITS_SCALE, "0")
    .replace(/0+$/, "");
  const sign = isNegative ? "-" : "";
  return fracPart.length > 0 ? `${sign}${intPart}.${fracPart}` : `${sign}${intPart}`;
}

export interface ProviderPriceConstraints {
  readonly minPrice: IdrAmount | null;
  readonly maxPrice: IdrAmount | null;
  readonly priceStep: IdrAmount | null;
  readonly currencyCode: CurrencyCode;
  readonly observedAt: Date;
  readonly source: "PROVIDER_ADAPTER" | "EXPLICIT_CONSTRAINT";
  readonly providerRequestId?: string | null;
}

export interface ListingProviderConstraintContext {
  readonly workspaceId: string;
  readonly connectionId: string;
  readonly provider: ProviderCode;
  readonly resetEpoch: number;
  readonly correlationId: string;
}

/**
 * Narrow read-only port for reading provider-exposed price boundaries (`minPrice`, `maxPrice`,
 * `priceStep`, `currencyCode`) via CORE-04 adapter contracts. ZERO external write methods.
 */
export interface ListingProviderConstraintPort {
  getListingPriceConstraints(
    context: ListingProviderConstraintContext,
    input: {
      readonly externalListingId: string;
      readonly externalVariantId: string | null;
    },
  ): Promise<ProviderPriceConstraints>;
}

export interface ListingSalesStatSnapshot {
  readonly id: string;
  readonly workspaceId: string;
  readonly listingId: string;
  readonly periodStart: string; // YYYY-MM-DD
  readonly periodEnd: string; // YYYY-MM-DD
  readonly periodType: string; // e.g. "MONTH" | "WEEK" | "DAY"
  /** Exact volume scaled by 10^3 matching PostgreSQL NUMERIC(18,3). */
  readonly unitsScaled: bigint;
  readonly source: string;
  readonly sourceReference: string | null;
  readonly observedAt: Date | null;
  readonly isEstimated: boolean;
}

export interface RiskSensitivityScenario {
  readonly volumeDropRate: DecimalRate;
  readonly volumeDropLabel: string;
  readonly scenarioUnitsScaled: bigint;
  readonly scenarioUnits: string;
  readonly scenarioMonthlyContribution: IdrAmount;
  readonly scenarioMonthlyDelta: IdrAmount;
  readonly isSensitivitySimulation: true;
  readonly disclaimer: string;
}

export interface ListingRiskAnalysisResult {
  readonly available: boolean;
  readonly unavailableReason: string | null;
  readonly isSensitivitySimulation: true;
  readonly disclaimer: string;
  readonly periodType: string | null;
  readonly periodStart: string | null;
  readonly periodEnd: string | null;
  readonly volumeSource: string | null;
  readonly volumeObservedAt: string | null;
  readonly isEstimatedVolume: boolean;
  readonly baselineMonthlyUnitsScaled: bigint | null;
  readonly baselineMonthlyUnits: string | null;
  readonly currentMonthlyContribution: IdrAmount | null;
  readonly targetMonthlyContribution: IdrAmount | null;
  readonly monthlyDelta: IdrAmount | null;
  /** Exact break-even volume drop ratio `1 - (currentContrib / targetContrib)` when valid; null otherwise. */
  readonly breakEvenDropRate: DecimalRate | null;
  readonly scenarios: readonly RiskSensitivityScenario[];
  readonly currencyCode: CurrencyCode;
}

export interface RecommendationListingContext {
  readonly listing: {
    readonly id: string;
    readonly workspaceId: string;
    readonly connectionId: string;
    readonly productId: string;
    readonly externalListingId: string;
    readonly externalVariantId: string | null;
    readonly variantLabel: string | null;
    readonly title: string | null;
    readonly price: IdrAmount | null;
    readonly currencyCode: CurrencyCode;
    readonly status: ListingStatus;
    readonly version: number;
    readonly freshness: DataFreshness;
    readonly observedAt: Date | null;
    /** True when the listing is quarantined after UNVERIFIED execution and requires reconciliation (`ADR-013`). */
    readonly requiresReconciliation?: boolean;
  };
  readonly product: {
    readonly id: string;
    readonly workspaceId: string;
    readonly name: string;
    readonly unit: string;
    readonly status: ProductStatus;
  };
  readonly connection: {
    readonly id: string;
    readonly workspaceId: string;
    readonly provider: ProviderCode;
    readonly displayName: string;
    readonly isSimulator: boolean;
    readonly status: ConnectionStatus;
    readonly feeRate: DecimalRate | null;
    readonly capabilities: readonly ProviderCapability[];
  };
  readonly latestCost: ProductCostRecord | null;
  readonly latestMonthlySalesStat: ListingSalesStatSnapshot | null;
  /** Optional provider price constraints supplied by adapter or caller; never fabricated. */
  readonly providerConstraints?: ProviderPriceConstraints | null;
  /** Active execution-level reservation (`EXECUTION_ACTIVE`/`FAILED_RETRYABLE`/`UNKNOWN_RECONCILING`/`UNVERIFIED_QUARANTINE`), if any. */
  readonly activeExecutionReservation?: {
    readonly reason: ListingReservationReason;
    readonly executionId: string | null;
  } | null;
}

export interface ComputedPriceRecommendation {
  readonly workspaceId: string;
  readonly listingId: string;
  readonly productId: string;
  readonly connectionId: string;
  readonly provider: ProviderCode;
  readonly mode: PricingMode;
  readonly targetMarginPct: DecimalRate | null;
  readonly explicitPrice: IdrAmount | null;
  readonly relativePricePct: DecimalRate | null;
  readonly expectedPrice: IdrAmount;
  readonly rawComputedPrice: IdrAmount | null;
  readonly targetPrice: IdrAmount;
  readonly targetAlreadyMet: boolean;
  readonly changeRatio: DecimalRate;
  readonly breakEvenPrice: IdrAmount;
  readonly effectiveFeeRate: DecimalRate;
  readonly unitCost: IdrAmount;
  readonly currentContribution: IdrAmount;
  readonly targetContribution: IdrAmount;
  readonly currentMargin: DecimalRate;
  readonly targetMargin: DecimalRate;
  readonly costVersion: number;
  readonly snapshotVersion: number;
  readonly costCompleteness: CostCompleteness;
  readonly isEstimatedCost: boolean;
  readonly currencyCode: CurrencyCode;
  readonly risk: ListingRiskAnalysisResult;
  readonly assumptions: Readonly<Record<string, unknown>>;
  readonly riskScenariosPayload: readonly Readonly<Record<string, unknown>>[];
  readonly inputProvenance: Readonly<Record<string, unknown>>;
}

export type BatchListingRecommendationOutcome =
  | {
      readonly listingId: string;
      readonly outcome: "READY";
      readonly recommendation: ComputedPriceRecommendation;
    }
  | {
      readonly listingId: string;
      readonly outcome: "REJECTED";
      readonly errorCode: string;
      readonly statusCode: number;
      readonly message: string;
      readonly details?: readonly { readonly field: string; readonly issue: string }[];
    };

export interface PersistedPriceRecommendationRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly listingId: string;
  readonly productId: string;
  readonly agentRunId: string | null;
  readonly mode: PricingMode;
  readonly targetMarginPct: DecimalRate | null;
  readonly explicitPrice: IdrAmount | null;
  readonly relativePricePct: DecimalRate | null;
  readonly expectedPrice: IdrAmount;
  readonly targetPrice: IdrAmount;
  readonly feeRate: DecimalRate;
  readonly unitCost: IdrAmount;
  readonly currentContribution: IdrAmount;
  readonly targetContribution: IdrAmount;
  readonly currentMargin: DecimalRate;
  readonly targetMargin: DecimalRate;
  readonly monthlyUnitsScaled: bigint | null;
  readonly monthlyDelta: IdrAmount | null;
  readonly costVersion: number;
  readonly snapshotVersion: number;
  readonly costCompleteness: CostCompleteness;
  readonly currencyCode: CurrencyCode;
  readonly assumptions: Readonly<Record<string, unknown>>;
  readonly riskScenarios: readonly Readonly<Record<string, unknown>>[];
  readonly inputProvenance: Readonly<Record<string, unknown>>;
  readonly status: RecommendationStatus;
  readonly expiresAt: Date | null;
  readonly createdAt: Date;
}

export interface CreatePriceRecommendationPersistenceInput {
  readonly workspaceId: string;
  readonly listingId: string;
  readonly productId: string;
  readonly agentRunId: string | null;
  readonly mode: PricingMode;
  readonly targetMarginPct: DecimalRate | null;
  readonly explicitPrice: IdrAmount | null;
  readonly relativePricePct: DecimalRate | null;
  readonly expectedPrice: IdrAmount;
  readonly targetPrice: IdrAmount;
  readonly feeRate: DecimalRate;
  readonly unitCost: IdrAmount;
  readonly currentContribution: IdrAmount;
  readonly targetContribution: IdrAmount;
  readonly currentMargin: DecimalRate;
  readonly targetMargin: DecimalRate;
  readonly monthlyUnitsScaled: bigint | null;
  readonly monthlyDelta: IdrAmount | null;
  readonly costVersion: number;
  readonly snapshotVersion: number;
  readonly costCompleteness: CostCompleteness;
  readonly currencyCode: CurrencyCode;
  readonly assumptions: Readonly<Record<string, unknown>>;
  readonly riskScenarios: readonly Readonly<Record<string, unknown>>[];
  readonly inputProvenance: Readonly<Record<string, unknown>>;
  readonly expiresAt: Date | null;
}

export interface RecommendationStalenessAssessment {
  readonly recommendationId: string;
  readonly isStale: boolean;
  readonly isExpired: boolean;
  readonly reasons: readonly string[];
}

/**
 * Persistence port for CORE-06 deterministic recommendation snapshot loading,
 * immutable creation, and status-only staleness transitions.
 */
export interface RecommendationPersistencePort {
  loadListingContextsForRecommendation(
    workspaceId: string,
    listingIds: readonly string[],
    tx?: TransactionScope,
  ): Promise<ReadonlyMap<string, RecommendationListingContext>>;

  createRecommendations(
    inputs: readonly CreatePriceRecommendationPersistenceInput[],
    tx: TransactionScope,
    options?: { readonly expectedResetEpoch?: bigint },
  ): Promise<readonly PersistedPriceRecommendationRecord[]>;

  findRecommendationById(
    workspaceId: string,
    recommendationId: string,
    tx?: TransactionScope,
  ): Promise<PersistedPriceRecommendationRecord | null>;

  findRecommendationsByIds(
    workspaceId: string,
    recommendationIds: readonly string[],
    tx?: TransactionScope,
  ): Promise<readonly PersistedPriceRecommendationRecord[]>;

  /**
   * Transitions recommendation status (`READY -> STALE` or `READY -> EXPIRED`) without
   * mutating any immutable financial calculation fields.
   */
  markRecommendationStatus(
    workspaceId: string,
    recommendationId: string,
    status: "STALE" | "EXPIRED",
    tx?: TransactionScope,
    options?: { readonly expectedResetEpoch?: bigint },
  ): Promise<boolean>;
}

/** Ensures DecimalRate metadata matches NUMERIC(9,6) invariant. */
export function isDecimalRateScaleValid(rate: DecimalRate): boolean {
  return typeof rate.scaled === "bigint" && rate.scale === DECIMAL_RATE_SCALE;
}
