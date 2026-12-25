import { AppError, isAppError } from "../errors/app-error";
import { computeFixedUnitCost } from "../finance/cost-config";
import { resolveAuthoritativeConnectionFeeRate } from "../finance/fee-ownership";
import {
  computeBreakEvenPrice,
  computeTargetMarginPrice,
  computeUnitContribution,
  isMarginBelowThreshold,
} from "../finance/profitability";
import {
  DECIMAL_RATE_ONE_SCALED,
  DECIMAL_RATE_SCALE,
  DECIMAL_RATE_SCALE_FACTOR,
  formatDecimalRate,
  ZERO_RATE,
  type DecimalRate,
} from "../money/decimal-rate";
import {
  ceilIdrToStep,
  DEFAULT_IDR_PRICE_STEP,
  divideBigInt,
  formatIdrToString,
  MAX_PG_BIGINT,
  type IdrAmount,
} from "../money/money-idr";

import {
  MAX_PRICE_CHANGE_RATIO_SCALED,
  MIN_PRICE_CHANGE_RATIO_SCALED,
  type BatchListingRecommendationOutcome,
  type ComputedPriceRecommendation,
  type ListingRiskAnalysisResult,
  type ParsedRecommendationPricingInput,
  type PersistedPriceRecommendationRecord,
  type ProviderPriceConstraints,
  type RecommendationListingContext,
  type RecommendationProvenanceInput,
  type RecommendationStalenessAssessment,
} from "./recommendation-contracts";
import { analyzeListingRiskSensitivity } from "./risk-analysis";

export type ListingRiskCalculator = (input: {
  readonly context: RecommendationListingContext;
  readonly currentContribution: IdrAmount;
  readonly targetContribution: IdrAmount;
}) => ListingRiskAnalysisResult;

function computeRelativeTargetPrice(
  expectedPrice: IdrAmount,
  relativePriceChange: DecimalRate,
): { readonly rawComputedPrice: IdrAmount; readonly targetPrice: IdrAmount } {
  // Exact BigInt computation: raw = ceil(P * (1 + rel))
  const multiplierScaled = DECIMAL_RATE_ONE_SCALED + relativePriceChange.scaled;
  if (multiplierScaled <= 0n) {
    throw new AppError({
      code: "PRICE_BOUND",
      message: "Hasil perhitungan harga relatif tidak valid (harus lebih besar dari nol).",
      details: [{ field: "pricing.relativePriceChange", issue: "non_positive_relative_price" }],
    });
  }

  const rawComputedPrice = divideBigInt(
    expectedPrice * multiplierScaled,
    DECIMAL_RATE_SCALE_FACTOR,
    "CEIL",
  );
  if (rawComputedPrice <= 0n || rawComputedPrice > MAX_PG_BIGINT) {
    throw new AppError({
      code: "PRICE_BOUND",
      message: "Hasil perhitungan harga relatif berada di luar batas nominal yang valid.",
      details: [{ field: "targetPrice", issue: "out_of_bigint_range" }],
    });
  }

  // Council Fix baseline: round computed RELATIVE_PRICE up to Rp1.000
  const targetPrice = ceilIdrToStep(rawComputedPrice, DEFAULT_IDR_PRICE_STEP);
  return { rawComputedPrice, targetPrice };
}

function assertPriceMovementGuardrail(
  expectedPrice: IdrAmount,
  targetPrice: IdrAmount,
): DecimalRate {
  const delta = targetPrice - expectedPrice;

  // Exact cross-multiplied inclusive ±30% check (ZERO float/division rounding drift):
  // -0.30 <= delta / expectedPrice <= +0.30
  // <=> -300_000 * expectedPrice <= delta * 1_000_000 <= +300_000 * expectedPrice
  const scaledDelta = delta * DECIMAL_RATE_SCALE_FACTOR;
  const minAllowed = MIN_PRICE_CHANGE_RATIO_SCALED * expectedPrice;
  const maxAllowed = MAX_PRICE_CHANGE_RATIO_SCALED * expectedPrice;

  if (scaledDelta < minAllowed || scaledDelta > maxAllowed) {
    throw new AppError({
      code: "PRICE_BOUND",
      message:
        "Perubahan harga melebihi batas guardrail maksimum ±30% dari harga saat ini. Sistem tidak melakukan auto-clamp; tentukan target baru yang sah.",
      details: [
        {
          field: "targetPrice",
          issue:
            scaledDelta > maxAllowed
              ? "exceeds_max_price_increase_30pct"
              : "exceeds_max_price_decrease_30pct",
        },
      ],
    });
  }

  if (delta === 0n) {
    return ZERO_RATE;
  }

  const ratioScaled = divideBigInt(scaledDelta, expectedPrice, "HALF_UP");
  return Object.freeze({
    scaled: ratioScaled,
    scale: DECIMAL_RATE_SCALE,
  });
}

function assertProviderPriceConstraints(
  targetPrice: IdrAmount,
  listingCurrencyCode: string,
  constraints: ProviderPriceConstraints,
): void {
  if (constraints.currencyCode !== listingCurrencyCode) {
    throw new AppError({
      code: "COST_INVALID",
      message: "Mata uang provider tidak sesuai dengan mata uang listing.",
      details: [{ field: "providerConstraints.currencyCode", issue: "currency_mismatch" }],
    });
  }

  if (constraints.minPrice !== null && constraints.minPrice <= 0n) {
    throw new AppError({
      code: "CAPABILITY_UNAVAILABLE",
      message: "Konfigurasi batas harga minimum provider tidak valid.",
      details: [{ field: "providerConstraints.minPrice", issue: "invalid_provider_min_price" }],
    });
  }

  if (constraints.maxPrice !== null && constraints.maxPrice <= 0n) {
    throw new AppError({
      code: "CAPABILITY_UNAVAILABLE",
      message: "Konfigurasi batas harga maksimum provider tidak valid.",
      details: [{ field: "providerConstraints.maxPrice", issue: "invalid_provider_max_price" }],
    });
  }

  if (
    constraints.minPrice !== null &&
    constraints.maxPrice !== null &&
    constraints.minPrice > constraints.maxPrice
  ) {
    throw new AppError({
      code: "CAPABILITY_UNAVAILABLE",
      message:
        "Konfigurasi batas harga provider tidak valid (batas minimum melebihi batas maksimum).",
      details: [{ field: "providerConstraints", issue: "inverted_provider_price_bounds" }],
    });
  }

  if (constraints.priceStep !== null && constraints.priceStep <= 0n) {
    throw new AppError({
      code: "CAPABILITY_UNAVAILABLE",
      message: "Konfigurasi price step provider tidak valid.",
      details: [{ field: "providerConstraints.priceStep", issue: "invalid_provider_price_step" }],
    });
  }

  if (constraints.minPrice !== null && targetPrice < constraints.minPrice) {
    throw new AppError({
      code: "PRICE_OUT_OF_RANGE",
      message: "Harga usulan berada di bawah batas minimum yang diizinkan provider marketplace.",
      details: [{ field: "targetPrice", issue: "below_provider_min_price" }],
    });
  }

  if (constraints.maxPrice !== null && targetPrice > constraints.maxPrice) {
    throw new AppError({
      code: "PRICE_OUT_OF_RANGE",
      message: "Harga usulan melampaui batas maksimum yang diizinkan provider marketplace.",
      details: [{ field: "targetPrice", issue: "above_provider_max_price" }],
    });
  }

  if (constraints.priceStep !== null && targetPrice % constraints.priceStep !== 0n) {
    throw new AppError({
      code: "PRICE_OUT_OF_RANGE",
      message:
        "Harga usulan tidak sesuai kelipatan (price step) yang diwajibkan provider marketplace. Sistem tidak membulatkan nominal eksplisit secara diam-diam.",
      details: [{ field: "targetPrice", issue: "provider_price_step_mismatch" }],
    });
  }
}

export interface EvaluateListingRecommendationInput {
  /** Trusted server-derived workspace ID from ActorContext. */
  readonly workspaceId: string;
  readonly context: RecommendationListingContext;
  readonly pricing: ParsedRecommendationPricingInput;
  readonly provenance: RecommendationProvenanceInput;
  readonly workspaceResetEpoch: bigint;
  readonly riskCalculator?: ListingRiskCalculator;
}

/**
 * Pure, deterministic single-listing recommendation engine (CORE-06).
 *
 * Reuses CORE-05 exact BigInt/DecimalRate financial primitives and ADR-007 Option A
 * connection fee ownership without introducing any competing formula or hidden clamping.
 */
export function evaluateListingPriceRecommendation(
  input: EvaluateListingRecommendationInput,
): ComputedPriceRecommendation {
  const { workspaceId, context, pricing, provenance, workspaceResetEpoch } = input;
  const { listing, product, connection, latestCost, providerConstraints } = context;

  // 1. Strict tenant & relational consistency (cross-workspace -> 404 anti-enumeration)
  if (
    listing.workspaceId !== workspaceId ||
    product.workspaceId !== workspaceId ||
    connection.workspaceId !== workspaceId ||
    listing.productId !== product.id ||
    listing.connectionId !== connection.id
  ) {
    throw new AppError({
      code: "NOT_FOUND",
      message: "Listing atau relasi katalog tidak ditemukan pada workspace ini.",
    });
  }

  // 2. Product, listing, and freshness validation
  if (product.status !== "ACTIVE") {
    throw new AppError({
      code: "STALE_DATA",
      message: "Produk tidak aktif sehingga tidak dapat direkomendasikan harganya.",
      details: [{ field: "product.status", issue: "product_not_active" }],
    });
  }

  if (listing.status !== "ACTIVE") {
    throw new AppError({
      code: "STALE_DATA",
      message: "Listing tidak aktif sehingga tidak dapat direkomendasikan harganya.",
      details: [{ field: "listing.status", issue: "listing_not_active" }],
    });
  }

  if (listing.price === null || listing.price <= 0n) {
    throw new AppError({
      code: "STALE_DATA",
      message:
        "Harga jual listing saat ini belum tersedia atau tidak valid. Sinkronkan katalog terlebih dahulu.",
      details: [{ field: "listing.price", issue: "listing_price_missing" }],
    });
  }

  if (listing.freshness !== "FRESH") {
    throw new AppError({
      code: "STALE_DATA",
      message:
        "Snapshot data listing tidak dalam status FRESH (usang, belum diketahui, atau konflik). Lakukan sinkronisasi terlebih dahulu.",
      details: [{ field: "listing.freshness", issue: "listing_snapshot_not_fresh" }],
    });
  }

  // 2.5 Guardrail #9 (MVP_CORE_MAXIMIZATION §5.5 #9, ADR-010 §2.3, ADR-013):
  // Block quarantined (UNVERIFIED) or execution-reserved listings from recommendation generation.
  // PENDING_PROPOSAL reservations remain eligible per ADR-010 supersede flow.
  if (listing.requiresReconciliation === true) {
    throw new AppError({
      code: "LISTING_BUSY",
      message:
        "Listing sedang dikarantina (UNVERIFIED) dan memerlukan rekonsiliasi sebelum dapat direkomendasikan harganya.",
      details: [
        { field: "listing.requiresReconciliation", issue: "listing_requires_reconciliation" },
      ],
    });
  }

  if (context.activeExecutionReservation) {
    throw new AppError({
      code: "LISTING_BUSY",
      message:
        "Listing sedang terkunci oleh eksekusi harga aktif atau proses pemulihan sehingga belum dapat direkomendasikan.",
      details: [{ field: "listing.reservation", issue: "listing_execution_reserved" }],
    });
  }

  // 3. Connection status & UPDATE_PRICE capability validation
  if (connection.status !== "CONNECTED") {
    throw new AppError({
      code: "CAPABILITY_UNAVAILABLE",
      message: "Koneksi marketplace tidak aktif untuk rekomendasi pembaruan harga.",
      details: [{ field: "connection.status", issue: "connection_not_connected" }],
    });
  }

  if (!connection.capabilities.includes("UPDATE_PRICE")) {
    throw new AppError({
      code: "CAPABILITY_UNAVAILABLE",
      message: "Koneksi marketplace tidak mendukung capability pembaruan harga (UPDATE_PRICE).",
      details: [{ field: "connection.capabilities", issue: "update_price_unsupported" }],
    });
  }

  // 4. Cost completeness & currency validation (null !== 0, INCOMPLETE rejected)
  if (
    latestCost === null ||
    latestCost.workspaceId !== workspaceId ||
    latestCost.productId !== product.id ||
    latestCost.completeness === "INCOMPLETE" ||
    latestCost.cogs === null
  ) {
    throw new AppError({
      code: "COST_INCOMPLETE",
      message:
        "Konfigurasi biaya produk belum lengkap (COGS wajib tersedia). Lengkapi biaya pada halaman Produk terlebih dahulu.",
      details: [{ field: "cost", issue: "cost_incomplete" }],
    });
  }

  if (listing.currencyCode !== latestCost.currencyCode) {
    throw new AppError({
      code: "COST_INVALID",
      message: "Mata uang listing tidak sesuai dengan mata uang konfigurasi biaya produk.",
      details: [{ field: "currencyCode", issue: "currency_mismatch" }],
    });
  }

  const fixedUnitCost = computeFixedUnitCost(latestCost);
  if (fixedUnitCost === null) {
    throw new AppError({
      code: "COST_INCOMPLETE",
      message: "Konfigurasi biaya produk belum lengkap untuk perhitungan rekomendasi.",
      details: [{ field: "cost", issue: "cost_incomplete" }],
    });
  }

  // 5. ADR-007 Option A: authoritative connection-level fee rate (null fails closed)
  const effectiveFeeRate = resolveAuthoritativeConnectionFeeRate(
    {
      id: connection.id,
      workspaceId: connection.workspaceId,
      feeRate: connection.feeRate,
    },
    workspaceId,
  );

  const expectedPrice = listing.price;

  // 6. Current profitability & break-even via CORE-05 canonical formulas
  const current = computeUnitContribution({
    sellingPrice: expectedPrice,
    fixedUnitCost,
    effectiveFeeRate,
    currencyCode: listing.currencyCode,
  });

  const breakEven = computeBreakEvenPrice({
    fixedUnitCost,
    effectiveFeeRate,
    currencyCode: listing.currencyCode,
  });

  // 7. Compute target price per XOR pricing mode
  let rawComputedPrice: IdrAmount | null = null;
  let targetPrice: IdrAmount;
  let targetAlreadyMet = false;
  let targetMarginPct: DecimalRate | null = null;
  let explicitPrice: IdrAmount | null = null;
  let relativePricePct: DecimalRate | null = null;

  switch (pricing.mode) {
    case "TARGET_MARGIN": {
      targetMarginPct = pricing.targetMargin;
      const computed = computeTargetMarginPrice({
        fixedUnitCost,
        effectiveFeeRate,
        targetMargin: pricing.targetMargin,
        priceStep: DEFAULT_IDR_PRICE_STEP,
        currencyCode: listing.currencyCode,
      });
      rawComputedPrice = computed.rawTargetPriceCeil;

      // BUSINESS_RULES §6.5 / §9.6: if current margin already meets/exceeds target, do NOT force increase
      targetAlreadyMet = !isMarginBelowThreshold(
        current.exactContributionScaled,
        expectedPrice,
        pricing.targetMargin,
      );
      targetPrice = targetAlreadyMet ? expectedPrice : computed.targetPrice;
      break;
    }

    case "EXPLICIT_PRICE": {
      // BUSINESS_RULES §7.5: NEVER silently round explicit price
      explicitPrice = pricing.explicitPrice;
      rawComputedPrice = null;
      targetPrice = pricing.explicitPrice;
      break;
    }

    case "RELATIVE_PRICE": {
      relativePricePct = pricing.relativePriceChange;
      const computed = computeRelativeTargetPrice(expectedPrice, pricing.relativePriceChange);
      rawComputedPrice = computed.rawComputedPrice;
      targetPrice = computed.targetPrice;
      break;
    }
  }

  // 7.5 Reject explicit or post-rounding relative no-ops (`targetPrice === expectedPrice`).
  // TARGET_MARGIN intentionally preserves `targetAlreadyMet === true` without raising price.
  if (
    (pricing.mode === "EXPLICIT_PRICE" || pricing.mode === "RELATIVE_PRICE") &&
    targetPrice === expectedPrice
  ) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message:
        pricing.mode === "RELATIVE_PRICE"
          ? "Perubahan harga relatif setelah pembulatan menghasilkan harga yang sama dengan harga saat ini (no-op). Tentukan persentase atau nominal target baru."
          : "Harga target eksplisit sama dengan harga listing saat ini (no-op). Masukkan nominal harga baru yang berbeda.",
      details: [
        {
          field: "targetPrice",
          issue:
            pricing.mode === "RELATIVE_PRICE"
              ? "relative_price_rounded_to_noop"
              : "noop_price_change",
        },
      ],
    });
  }

  // 8. Recalculate contribution & margin at final targetPrice
  const targetCalc = computeUnitContribution({
    sellingPrice: targetPrice,
    fixedUnitCost,
    effectiveFeeRate,
    currencyCode: listing.currencyCode,
  });

  // 9. Break-even guardrail: targetPrice >= break_even_price (equality allowed; below rejected)
  if (targetPrice < breakEven.breakEvenPrice || targetCalc.exactContributionScaled < 0n) {
    throw new AppError({
      code: "PRICE_BOUND",
      message:
        "Harga usulan berada di bawah harga impas (break-even) dan akan menghasilkan kontribusi negatif.",
      details: [{ field: "targetPrice", issue: "below_break_even" }],
    });
  }

  // 10. ±30% price movement guardrail (NEVER clamped)
  const changeRatio = assertPriceMovementGuardrail(expectedPrice, targetPrice);

  // 11. Provider constraints validation when exposed by adapter/caller (never fabricated)
  if (providerConstraints !== undefined && providerConstraints !== null) {
    assertProviderPriceConstraints(targetPrice, listing.currencyCode, providerConstraints);
  }

  // 12. Deterministic risk sensitivity analysis (CP-03)
  const risk = input.riskCalculator
    ? input.riskCalculator({
        context,
        currentContribution: current.contribution,
        targetContribution: targetCalc.contribution,
      })
    : analyzeListingRiskSensitivity({
        workspaceId,
        listingId: listing.id,
        currencyCode: listing.currencyCode,
        currentContributionPerUnit: current.contribution,
        targetContributionPerUnit: targetCalc.contribution,
        salesStat: context.latestMonthlySalesStat,
      });

  // 13. Build auditable assumptions, risk scenarios payload, and input provenance
  const assumptions: Record<string, unknown> = {
    costCompleteness: latestCost.completeness,
    isEstimatedCost: latestCost.completeness === "ESTIMATED",
    costAssumptions: { ...latestCost.assumptions },
    feeOwnership: "CONNECTION_LEVEL_ADR_007",
    effectiveFeeRate: formatDecimalRate(effectiveFeeRate),
    targetAlreadyMet,
    roundingPolicy:
      pricing.mode === "EXPLICIT_PRICE" ? "EXACT_NO_SILENT_ROUNDING" : "CEIL_UP_TO_1000_IDR",
    ...(rawComputedPrice !== null
      ? { rawComputedPriceIdr: formatIdrToString(rawComputedPrice) }
      : {}),
    breakEvenPriceIdr: formatIdrToString(breakEven.breakEvenPrice),
    changeRatio: formatDecimalRate(changeRatio),
    volumeAnalysisAvailable: risk.available,
    ...(risk.available
      ? {
          volumePeriodType: risk.periodType,
          volumePeriodStart: risk.periodStart,
          volumePeriodEnd: risk.periodEnd,
          volumeSource: risk.volumeSource,
          volumeObservedAt: risk.volumeObservedAt,
          isEstimatedVolume: risk.isEstimatedVolume,
          currentMonthlyContributionIdr:
            risk.currentMonthlyContribution !== null
              ? formatIdrToString(risk.currentMonthlyContribution)
              : null,
          targetMonthlyContributionIdr:
            risk.targetMonthlyContribution !== null
              ? formatIdrToString(risk.targetMonthlyContribution)
              : null,
          breakEvenDropRate:
            risk.breakEvenDropRate !== null ? formatDecimalRate(risk.breakEvenDropRate) : null,
          riskDisclaimer: risk.disclaimer,
        }
      : {
          volumeUnavailableReason: risk.unavailableReason,
          volumeObservedAt: null,
          currentMonthlyContributionIdr: null,
          targetMonthlyContributionIdr: null,
          breakEvenDropRate: null,
          riskDisclaimer: risk.disclaimer,
        }),
  };

  const riskScenariosPayload = risk.scenarios.map((scenario) =>
    Object.freeze({
      volumeDropRate: formatDecimalRate(scenario.volumeDropRate),
      volumeDropLabel: scenario.volumeDropLabel,
      scenarioUnits: scenario.scenarioUnits,
      scenarioMonthlyContribution: formatIdrToString(scenario.scenarioMonthlyContribution),
      scenarioMonthlyDelta: formatIdrToString(scenario.scenarioMonthlyDelta),
      isSensitivitySimulation: true,
      disclaimer: scenario.disclaimer,
    }),
  );

  const inputProvenance: Record<string, unknown> = {
    source: provenance.source,
    ...(provenance.inputSpan ? { inputSpan: provenance.inputSpan } : {}),
    ...(provenance.workflowConfigId ? { workflowConfigId: provenance.workflowConfigId } : {}),
    mode: pricing.mode,
    rawPricingInput: pricing.rawInput,
    connectionId: connection.id,
    provider: connection.provider,
    isSimulator: connection.isSimulator,
    listingVersion: listing.version,
    listingObservedAt: listing.observedAt ? listing.observedAt.toISOString() : null,
    costVersion: latestCost.version,
    resetEpoch: workspaceResetEpoch.toString(10),
    ...(providerConstraints
      ? {
          providerConstraints: {
            source: providerConstraints.source,
            minPrice:
              providerConstraints.minPrice !== null
                ? formatIdrToString(providerConstraints.minPrice)
                : null,
            maxPrice:
              providerConstraints.maxPrice !== null
                ? formatIdrToString(providerConstraints.maxPrice)
                : null,
            priceStep:
              providerConstraints.priceStep !== null
                ? formatIdrToString(providerConstraints.priceStep)
                : null,
            currencyCode: providerConstraints.currencyCode,
            observedAt: providerConstraints.observedAt.toISOString(),
            ...(providerConstraints.providerRequestId
              ? { providerRequestId: providerConstraints.providerRequestId }
              : {}),
          },
        }
      : {}),
  };

  return Object.freeze({
    workspaceId,
    listingId: listing.id,
    productId: product.id,
    connectionId: connection.id,
    provider: connection.provider,
    mode: pricing.mode,
    targetMarginPct,
    explicitPrice,
    relativePricePct,
    expectedPrice,
    rawComputedPrice,
    targetPrice,
    targetAlreadyMet,
    changeRatio,
    breakEvenPrice: breakEven.breakEvenPrice,
    effectiveFeeRate,
    unitCost: fixedUnitCost,
    currentContribution: current.contribution,
    targetContribution: targetCalc.contribution,
    currentMargin: current.margin,
    targetMargin: targetCalc.margin,
    costVersion: latestCost.version,
    snapshotVersion: listing.version,
    costCompleteness: latestCost.completeness,
    isEstimatedCost: latestCost.completeness === "ESTIMATED",
    currencyCode: listing.currencyCode,
    risk,
    assumptions: Object.freeze(assumptions),
    riskScenariosPayload: Object.freeze(riskScenariosPayload),
    inputProvenance: Object.freeze(inputProvenance),
  });
}

/**
 * Evaluates a validated batch of 1..10 listings independently and preserves per-listing
 * `READY` or `REJECTED` outcomes without silently dropping failing listings (`A06`).
 */
export function evaluateBatchPriceRecommendations(input: {
  readonly workspaceId: string;
  readonly listingIds: readonly string[];
  readonly contextsByListingId: ReadonlyMap<string, RecommendationListingContext>;
  readonly pricing: ParsedRecommendationPricingInput;
  readonly provenance: RecommendationProvenanceInput;
  readonly workspaceResetEpoch: bigint;
  readonly riskCalculator?: ListingRiskCalculator;
}): readonly BatchListingRecommendationOutcome[] {
  const outcomes: BatchListingRecommendationOutcome[] = [];

  for (const listingId of input.listingIds) {
    const context = input.contextsByListingId.get(listingId);
    if (!context) {
      outcomes.push({
        listingId,
        outcome: "REJECTED",
        errorCode: "NOT_FOUND",
        statusCode: 404,
        message: "Listing tidak ditemukan pada workspace ini.",
      });
      continue;
    }

    try {
      const recommendation = evaluateListingPriceRecommendation({
        workspaceId: input.workspaceId,
        context,
        pricing: input.pricing,
        provenance: input.provenance,
        workspaceResetEpoch: input.workspaceResetEpoch,
        riskCalculator: input.riskCalculator,
      });

      outcomes.push({
        listingId,
        outcome: "READY",
        recommendation,
      });
    } catch (error) {
      if (isAppError(error)) {
        outcomes.push({
          listingId,
          outcome: "REJECTED",
          errorCode: error.code,
          statusCode: error.statusCode,
          message: error.message,
          ...(error.details ? { details: error.details } : {}),
        });
      } else {
        throw error;
      }
    }
  }

  return Object.freeze(outcomes);
}

/**
 * Evaluates whether a persisted `price_recommendations` snapshot has become stale or expired
 * against current authoritative listing, product cost, connection fee/capability, optional
 * provider constraints, reset epoch, and optional `expiresAt` (`A05`, §9.3).
 */
export function evaluateRecommendationStaleness(input: {
  readonly recommendation: PersistedPriceRecommendationRecord;
  readonly currentContext: RecommendationListingContext | null;
  readonly currentWorkspaceResetEpoch: bigint;
  readonly now: Date;
}): RecommendationStalenessAssessment {
  const { recommendation, currentContext, currentWorkspaceResetEpoch, now } = input;
  const reasons: string[] = [];

  const isExpired =
    recommendation.status === "EXPIRED" ||
    (recommendation.expiresAt !== null && recommendation.expiresAt.getTime() <= now.getTime());

  if (isExpired) {
    reasons.push("recommendation_expired");
  }

  if (recommendation.status === "STALE") {
    reasons.push("status_already_stale");
  } else if (recommendation.status === "REJECTED") {
    reasons.push("status_rejected");
  }

  // Check resetEpoch recorded in provenance when present
  const recordedEpoch = recommendation.inputProvenance["resetEpoch"];
  if (typeof recordedEpoch === "string" && /^\d+$/.test(recordedEpoch)) {
    if (BigInt(recordedEpoch) !== currentWorkspaceResetEpoch) {
      reasons.push("workspace_reset_epoch_changed");
    }
  }

  if (currentContext === null) {
    reasons.push("listing_or_relation_missing");
    return Object.freeze({
      recommendationId: recommendation.id,
      isStale: true,
      isExpired,
      reasons: Object.freeze(reasons),
    });
  }

  const { listing, product, connection, latestCost, providerConstraints } = currentContext;

  if (
    listing.workspaceId !== recommendation.workspaceId ||
    product.id !== recommendation.productId ||
    listing.productId !== recommendation.productId ||
    listing.connectionId !== connection.id
  ) {
    reasons.push("relation_mapping_changed");
  }

  if (product.status !== "ACTIVE") {
    reasons.push("product_not_active");
  }

  if (listing.status !== "ACTIVE") {
    reasons.push("listing_not_active");
  }

  if (listing.freshness !== "FRESH") {
    reasons.push("listing_freshness_not_fresh");
  }

  if (listing.requiresReconciliation === true) {
    reasons.push("listing_requires_reconciliation");
  }

  if (currentContext.activeExecutionReservation) {
    reasons.push("listing_execution_reserved");
  }

  if (listing.price === null || listing.price !== recommendation.expectedPrice) {
    reasons.push("listing_price_changed");
  }

  if (listing.version !== recommendation.snapshotVersion) {
    reasons.push("listing_snapshot_version_changed");
  }

  if (
    latestCost === null ||
    latestCost.version !== recommendation.costVersion ||
    latestCost.completeness === "INCOMPLETE" ||
    latestCost.cogs === null
  ) {
    reasons.push("cost_version_or_completeness_changed");
  }

  if (connection.status !== "CONNECTED" || !connection.capabilities.includes("UPDATE_PRICE")) {
    reasons.push("connection_status_or_capability_changed");
  }

  if (connection.feeRate === null || connection.feeRate.scaled !== recommendation.feeRate.scaled) {
    reasons.push("connection_fee_rate_changed");
  }

  if (providerConstraints !== undefined && providerConstraints !== null) {
    if (providerConstraints.currencyCode !== recommendation.currencyCode) {
      reasons.push("provider_currency_changed");
    }
    if (providerConstraints.minPrice !== null && providerConstraints.minPrice <= 0n) {
      reasons.push("provider_min_price_invalid");
    }
    if (providerConstraints.maxPrice !== null && providerConstraints.maxPrice <= 0n) {
      reasons.push("provider_max_price_invalid");
    }
    if (
      providerConstraints.minPrice !== null &&
      providerConstraints.maxPrice !== null &&
      providerConstraints.minPrice > providerConstraints.maxPrice
    ) {
      reasons.push("provider_price_bounds_invalid");
    }
    if (providerConstraints.priceStep !== null && providerConstraints.priceStep <= 0n) {
      reasons.push("provider_price_step_invalid");
    }
    if (
      providerConstraints.minPrice !== null &&
      providerConstraints.minPrice > 0n &&
      recommendation.targetPrice < providerConstraints.minPrice
    ) {
      reasons.push("provider_min_price_violated");
    }
    if (
      providerConstraints.maxPrice !== null &&
      providerConstraints.maxPrice > 0n &&
      recommendation.targetPrice > providerConstraints.maxPrice
    ) {
      reasons.push("provider_max_price_violated");
    }
    if (
      providerConstraints.priceStep !== null &&
      providerConstraints.priceStep > 0n &&
      recommendation.targetPrice % providerConstraints.priceStep !== 0n
    ) {
      reasons.push("provider_price_step_violated");
    }
  }

  return Object.freeze({
    recommendationId: recommendation.id,
    isStale: reasons.length > 0,
    isExpired,
    reasons: Object.freeze(reasons),
  });
}
