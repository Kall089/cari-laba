import type { ProductCostRecord } from "../catalog/cost-dto";
import type { CostCompleteness } from "../enums/domain-enums";
import { AppError } from "../errors/app-error";
import {
  DECIMAL_RATE_ONE_SCALED,
  DECIMAL_RATE_SCALE,
  DECIMAL_RATE_SCALE_FACTOR,
  MAX_DECIMAL_RATE_SCALED,
  MIN_DECIMAL_RATE_SCALED,
  type DecimalRate,
} from "../money/decimal-rate";
import {
  ceilIdrToStep,
  DEFAULT_IDR_PRICE_STEP,
  divideBigInt,
  MAX_PG_BIGINT,
  MIN_PG_BIGINT,
  type CurrencyCode,
  type IdrAmount,
} from "../money/money-idr";

import {
  computeFixedUnitCost,
  OPTIONAL_COST_COMPONENT_KEYS,
  type CostComponentKey,
} from "./cost-config";

/**
 * Deterministic Financial Calculation Engine (CORE-05, BUSINESS_RULES.md §6–7, §20).
 *
 * Dimensional invariants (all arithmetic uses exact BigInt — NEVER JS binary floats):
 * - Selling price `P`: `{IDR}` integer Rupiah (`bigint > 0n`)
 * - Fixed unit cost `C`: `{IDR}` integer Rupiah (`bigint > 0n`)
 * - Effective fee rate `r`: `D6{1}` dimensionless ratio scaled by `10^6` (`0 <= r < 1`)
 * - Target margin `m`: `D6{1}` dimensionless ratio scaled by `10^6` (`0 <= m < 1`, `r + m < 1`)
 * - Contribution: `{IDR}` integer Rupiah = `P * (1 - r) - C`
 * - Margin: `D6{1}` dimensionless ratio = `contribution / P` (computed directly from unrounded scaled contribution to prevent double rounding)
 * - Break-even price: `{IDR}` integer Rupiah = `ceil(C / (1 - r))`
 * - Target price: `{IDR}` integer Rupiah = `ceilStep(C / (1 - r - m), step)` (default `step = 1000n`)
 *
 * Fee-ownership boundary (`ADR-007` / `DG-CORE-05-FEE` `ACCEPTED`):
 * Callers resolve the single authoritative connection-level `marketplace_connections.fee_rate`
 * via `resolveAuthoritativeConnectionFeeRate` and supply it explicitly as `effectiveFeeRate`.
 */

const VOLUME_UNITS_SCALE_FACTOR = 1_000n;

function assertIdrCurrency(currencyCode: string | undefined, field: string): void {
  if (currencyCode !== undefined && currencyCode !== "IDR") {
    throw new AppError({
      code: "COST_INVALID",
      message: "MVP Inti hanya mendukung mata uang IDR.",
      details: [{ field, issue: "unsupported_currency" }],
    });
  }
}

function assertPositiveIdrAmount(amount: IdrAmount, field: string, label: string): void {
  if (typeof amount !== "bigint" || amount <= 0n) {
    throw new AppError({
      code: "COST_INVALID",
      message: `${label} harus berupa nominal Rupiah lebih besar dari nol.`,
      details: [{ field, issue: "must_be_positive" }],
    });
  }
  if (amount > MAX_PG_BIGINT) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: `${label} melampaui batas BIGINT yang diizinkan.`,
      details: [{ field, issue: "out_of_bigint_range" }],
    });
  }
}

function assertUnitIntervalRate(rate: DecimalRate, field: string, label: string): void {
  if (
    !rate ||
    typeof rate.scaled !== "bigint" ||
    rate.scale !== DECIMAL_RATE_SCALE ||
    rate.scaled < 0n ||
    rate.scaled >= DECIMAL_RATE_ONE_SCALED
  ) {
    throw new AppError({
      code: "COST_INVALID",
      message: `${label} harus berada pada rentang [0, 1).`,
      details: [{ field, issue: "rate_out_of_unit_interval" }],
    });
  }
}

function assertIdrRange(value: bigint, field: string): IdrAmount {
  if (value < MIN_PG_BIGINT || value > MAX_PG_BIGINT) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Hasil perhitungan Rupiah melampaui batas BIGINT yang diizinkan.",
      details: [{ field, issue: "out_of_bigint_range" }],
    });
  }
  return value;
}

function makeMarginRate(scaled: bigint, field: string): DecimalRate {
  if (scaled < MIN_DECIMAL_RATE_SCALED || scaled > MAX_DECIMAL_RATE_SCALED) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Hasil rasio margin berada di luar rentang NUMERIC(9,6).",
      details: [{ field, issue: "out_of_numeric_9_6_range" }],
    });
  }
  return Object.freeze({
    scaled,
    scale: DECIMAL_RATE_SCALE,
  });
}

export interface ComputeUnitContributionInput {
  /** Selling price P in {IDR} (> 0n). */
  readonly sellingPrice: IdrAmount;
  /** Fixed unit cost C in {IDR} (> 0n). */
  readonly fixedUnitCost: IdrAmount;
  /** Effective marketplace proportional fee rate r in D6{1} [0, 1). */
  readonly effectiveFeeRate: DecimalRate;
  readonly currencyCode?: CurrencyCode;
}

export interface UnitContributionResult {
  readonly sellingPrice: IdrAmount;
  readonly fixedUnitCost: IdrAmount;
  readonly effectiveFeeRate: DecimalRate;
  /** Marketplace fee amount = round_half_up(P * r) in {IDR}. */
  readonly feeAmount: IdrAmount;
  /** Net revenue after proportional fee = round_half_up(P * (1 - r)) in {IDR}. */
  readonly netRevenueAfterFee: IdrAmount;
  /** Unit contribution = round_half_up(P * (1 - r) - C) in {IDR}. */
  readonly contribution: IdrAmount;
  /** Exact unrounded contribution numerator scaled by 10^6 ({IDR} * 10^6) for exact comparisons. */
  readonly exactContributionScaled: bigint;
  /** Unit contribution margin = contribution / P in D6{1} (computed without intermediate rounding). */
  readonly margin: DecimalRate;
  /** True when exact contribution P * (1 - r) - C < 0. */
  readonly isLossMaking: boolean;
  readonly currencyCode: CurrencyCode;
}

/**
 * Computes deterministic unit contribution and contribution margin:
 * - `contribution = P * (1 - r) - C`
 * - `margin = contribution / P`
 */
export function computeUnitContribution(
  input: ComputeUnitContributionInput,
): UnitContributionResult {
  assertIdrCurrency(input.currencyCode, "currencyCode");
  assertPositiveIdrAmount(input.sellingPrice, "sellingPrice", "Harga jual");
  assertPositiveIdrAmount(input.fixedUnitCost, "fixedUnitCost", "Total biaya per unit");
  assertUnitIntervalRate(input.effectiveFeeRate, "effectiveFeeRate", "Rasio biaya marketplace");

  const P = input.sellingPrice; // {IDR}
  const C = input.fixedUnitCost; // {IDR}
  const rScaled = input.effectiveFeeRate.scaled; // D6{1}
  const oneMinusRScaled = DECIMAL_RATE_ONE_SCALED - rScaled; // D6{1}

  // Exact scaled quantities ({IDR} * 10^6) — zero float conversion, zero intermediate rounding.
  const feeScaled = P * rScaled;
  const netRevenueScaled = P * oneMinusRScaled;
  const exactContributionScaled = netRevenueScaled - C * DECIMAL_RATE_SCALE_FACTOR;

  const feeAmount = assertIdrRange(
    divideBigInt(feeScaled, DECIMAL_RATE_SCALE_FACTOR, "HALF_UP"),
    "feeAmount",
  );
  const netRevenueAfterFee = assertIdrRange(
    divideBigInt(netRevenueScaled, DECIMAL_RATE_SCALE_FACTOR, "HALF_UP"),
    "netRevenueAfterFee",
  );
  const contribution = assertIdrRange(
    divideBigInt(exactContributionScaled, DECIMAL_RATE_SCALE_FACTOR, "HALF_UP"),
    "contribution",
  );

  // Dimensional check: ({IDR} * 10^6) / {IDR} = D6{1} (dimensionless ratio scaled by 10^6).
  const marginScaled = divideBigInt(exactContributionScaled, P, "HALF_UP");
  const margin = makeMarginRate(marginScaled, "margin");

  return Object.freeze({
    sellingPrice: P,
    fixedUnitCost: C,
    effectiveFeeRate: input.effectiveFeeRate,
    feeAmount,
    netRevenueAfterFee,
    contribution,
    exactContributionScaled,
    margin,
    isLossMaking: exactContributionScaled < 0n,
    currencyCode: "IDR",
  });
}

export interface ComputeBreakEvenPriceInput {
  /** Fixed unit cost C in {IDR} (> 0n). */
  readonly fixedUnitCost: IdrAmount;
  /** Effective marketplace proportional fee rate r in D6{1} [0, 1). */
  readonly effectiveFeeRate: DecimalRate;
  /** Optional grid rounding step (default Rp1.000) for informational step-aligned ceiling. */
  readonly priceStep?: IdrAmount;
  readonly currencyCode?: CurrencyCode;
}

export interface BreakEvenPriceResult {
  readonly fixedUnitCost: IdrAmount;
  readonly effectiveFeeRate: DecimalRate;
  /** Exact ceiling integer Rupiah break-even price: ceil(C / (1 - r)). */
  readonly breakEvenPrice: IdrAmount;
  /** Informational break-even rounded up to `priceStep` (default Rp1.000). */
  readonly breakEvenPriceStepAligned: IdrAmount;
  readonly priceStep: IdrAmount;
  readonly currencyCode: CurrencyCode;
}

/**
 * Computes exact break-even selling price:
 * `break_even = ceil(C / (1 - r))`
 * Guarantees `P * (1 - r) - C >= 0` for `P >= breakEvenPrice` and `< 0` for `P < breakEvenPrice`.
 */
export function computeBreakEvenPrice(input: ComputeBreakEvenPriceInput): BreakEvenPriceResult {
  assertIdrCurrency(input.currencyCode, "currencyCode");
  assertPositiveIdrAmount(input.fixedUnitCost, "fixedUnitCost", "Total biaya per unit");
  assertUnitIntervalRate(input.effectiveFeeRate, "effectiveFeeRate", "Rasio biaya marketplace");

  const priceStep = input.priceStep ?? DEFAULT_IDR_PRICE_STEP;
  if (priceStep <= 0n) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Price step harus bernilai positif.",
      details: [{ field: "priceStep", issue: "must_be_positive" }],
    });
  }

  const C = input.fixedUnitCost; // {IDR}
  const denomScaled = DECIMAL_RATE_ONE_SCALED - input.effectiveFeeRate.scaled; // D6{1} > 0n

  // Dimensional check: ({IDR} * 10^6) / D6{1} = {IDR}
  const breakEvenPrice = assertIdrRange(
    divideBigInt(C * DECIMAL_RATE_SCALE_FACTOR, denomScaled, "CEIL"),
    "breakEvenPrice",
  );
  const breakEvenPriceStepAligned = ceilIdrToStep(breakEvenPrice, priceStep);

  return Object.freeze({
    fixedUnitCost: C,
    effectiveFeeRate: input.effectiveFeeRate,
    breakEvenPrice,
    breakEvenPriceStepAligned,
    priceStep,
    currencyCode: "IDR",
  });
}

export interface ComputeTargetMarginPriceInput {
  /** Fixed unit cost C in {IDR} (> 0n). */
  readonly fixedUnitCost: IdrAmount;
  /** Effective marketplace proportional fee rate r in D6{1} [0, 1). */
  readonly effectiveFeeRate: DecimalRate;
  /** Target contribution margin m in D6{1} [0, 1), with r + m < 1. */
  readonly targetMargin: DecimalRate;
  /** Rounding increment in {IDR} (default Rp1.000 per BUSINESS_RULES.md §7.3). */
  readonly priceStep?: IdrAmount;
  readonly currencyCode?: CurrencyCode;
}

export interface TargetMarginPriceResult {
  readonly fixedUnitCost: IdrAmount;
  readonly effectiveFeeRate: DecimalRate;
  readonly targetMargin: DecimalRate;
  readonly priceStep: IdrAmount;
  /** Exact ceiling Rupiah before step alignment: ceil(C / (1 - r - m)). */
  readonly rawTargetPriceCeil: IdrAmount;
  /** Authoritative step-rounded target price: ceilStep(C / (1 - r - m), priceStep). */
  readonly targetPrice: IdrAmount;
  /** Recalculated unit contribution at `targetPrice`. */
  readonly recalculatedContribution: IdrAmount;
  /** Recalculated contribution margin at `targetPrice` (guaranteed >= targetMargin). */
  readonly recalculatedMargin: DecimalRate;
  readonly currencyCode: CurrencyCode;
}

/**
 * Computes deterministic target-margin price with Rp1.000 upward rounding and post-rounding recalculation:
 * - `raw = C / (1 - r - m)`
 * - `target_price = ceilStep(raw, 1000)`
 * - Recalculates `contribution` and `margin` at `target_price`.
 *
 * Uses single-step BigInt ceiling math (`ceil(ceil(x) / step) === ceil(x / step)`) so there is
 * zero floating-point drift and zero double-rounding error.
 */
export function computeTargetMarginPrice(
  input: ComputeTargetMarginPriceInput,
): TargetMarginPriceResult {
  assertIdrCurrency(input.currencyCode, "currencyCode");
  assertPositiveIdrAmount(input.fixedUnitCost, "fixedUnitCost", "Total biaya per unit");
  assertUnitIntervalRate(input.effectiveFeeRate, "effectiveFeeRate", "Rasio biaya marketplace");
  assertUnitIntervalRate(input.targetMargin, "targetMargin", "Target margin kontribusi");

  const priceStep = input.priceStep ?? DEFAULT_IDR_PRICE_STEP;
  if (priceStep <= 0n) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Price step harus bernilai positif.",
      details: [{ field: "priceStep", issue: "must_be_positive" }],
    });
  }

  const combinedRateScaled = input.effectiveFeeRate.scaled + input.targetMargin.scaled;
  if (combinedRateScaled >= DECIMAL_RATE_ONE_SCALED) {
    throw new AppError({
      code: "COST_INVALID",
      message: "Jumlah rasio biaya marketplace dan target margin harus lebih kecil dari 100%.",
      details: [{ field: "targetMargin", issue: "fee_plus_margin_gte_one" }],
    });
  }

  const C = input.fixedUnitCost; // {IDR}
  const denomScaled = DECIMAL_RATE_ONE_SCALED - combinedRateScaled; // D6{1} > 0n

  // Exact single-step ceiling in {IDR}: ceil(C * 10^6 / ((1 - r - m) * 10^6))
  const rawTargetPriceCeil = assertIdrRange(
    divideBigInt(C * DECIMAL_RATE_SCALE_FACTOR, denomScaled, "CEIL"),
    "rawTargetPriceCeil",
  );
  const targetPrice = ceilIdrToStep(rawTargetPriceCeil, priceStep);

  const recalculated = computeUnitContribution({
    sellingPrice: targetPrice,
    fixedUnitCost: C,
    effectiveFeeRate: input.effectiveFeeRate,
    currencyCode: "IDR",
  });

  return Object.freeze({
    fixedUnitCost: C,
    effectiveFeeRate: input.effectiveFeeRate,
    targetMargin: input.targetMargin,
    priceStep,
    rawTargetPriceCeil,
    targetPrice,
    recalculatedContribution: recalculated.contribution,
    recalculatedMargin: recalculated.margin,
    currencyCode: "IDR",
  });
}

export interface EvaluateListingProfitabilityInput {
  readonly sellingPrice: IdrAmount;
  readonly costRecord: Pick<
    ProductCostRecord,
    | "version"
    | "cogs"
    | "packaging"
    | "sellerDiscount"
    | "adsPerUnit"
    | "returnsPerUnit"
    | "otherFixedPerUnit"
    | "completeness"
    | "assumptions"
    | "currencyCode"
  >;
  /**
   * Explicitly supplied effective marketplace fee rate `r` (D6{1}), resolved from the
   * authoritative connection-level `marketplace_connections.fee_rate` (`ADR-007`).
   */
  readonly effectiveFeeRate: DecimalRate;
  readonly targetMargin?: DecimalRate;
  readonly priceStep?: IdrAmount;
  readonly listingCurrencyCode?: string;
  readonly productUnit?: string;
  readonly listingUnit?: string;
}

export interface ListingProfitabilityEvaluation {
  readonly costVersion: number;
  readonly costCompleteness: CostCompleteness;
  readonly isEstimated: boolean;
  readonly assumptions: Readonly<Record<string, unknown>>;
  readonly unprovidedOptionalComponents: readonly CostComponentKey[];
  readonly fixedUnitCost: IdrAmount;
  readonly effectiveFeeRate: DecimalRate;
  readonly current: UnitContributionResult;
  readonly breakEven: BreakEvenPriceResult;
  readonly target: TargetMarginPriceResult | null;
  /** True when targetMargin was provided and current exact margin >= targetMargin (no price hike needed). */
  readonly targetAlreadyMet: boolean | null;
  /**
   * Suggested target-margin price when `targetMargin` is supplied:
   * preserves current `sellingPrice` if `targetAlreadyMet === true` (BUSINESS_RULES.md §7.5),
   * otherwise returns `target.targetPrice`. Null when `targetMargin` is omitted.
   */
  readonly suggestedPrice: IdrAmount | null;
  readonly currencyCode: CurrencyCode;
}

/**
 * High-level deterministic profitability evaluation for a listing paired with its master
 * ProductCost snapshot and an explicitly supplied effective fee rate `r`.
 *
 * Enforces:
 * - `INCOMPLETE` cost -> rejects with `422 COST_INCOMPLETE` (never coerces missing cost to 0).
 * - Currency mismatch (`listingCurrencyCode !== costRecord.currencyCode`) -> `422 COST_INVALID`.
 * - Unit mismatch (`productUnit !== listingUnit`) -> `422 COST_INVALID`.
 * - Preserves `ESTIMATED` visibility (`isEstimated`, `assumptions`) and `costVersion` snapshot.
 * - Does not raise price when `current` exact margin already meets or exceeds `targetMargin`.
 */
export function evaluateListingProfitability(
  input: EvaluateListingProfitabilityInput,
): ListingProfitabilityEvaluation {
  const { costRecord } = input;

  assertIdrCurrency(costRecord.currencyCode, "costRecord.currencyCode");
  if (
    input.listingCurrencyCode !== undefined &&
    input.listingCurrencyCode.trimEnd() !== costRecord.currencyCode
  ) {
    throw new AppError({
      code: "COST_INVALID",
      message: "Mata uang listing tidak sesuai dengan mata uang konfigurasi biaya produk.",
      details: [{ field: "listingCurrencyCode", issue: "currency_mismatch" }],
    });
  }

  if (
    input.productUnit !== undefined &&
    input.listingUnit !== undefined &&
    input.productUnit.trim().toLowerCase() !== input.listingUnit.trim().toLowerCase()
  ) {
    throw new AppError({
      code: "COST_INVALID",
      message: "Satuan unit listing tidak sesuai dengan satuan unit produk.",
      details: [{ field: "listingUnit", issue: "unit_mismatch" }],
    });
  }

  if (costRecord.completeness === "INCOMPLETE" || costRecord.cogs === null) {
    throw new AppError({
      code: "COST_INCOMPLETE",
      message:
        "Konfigurasi biaya produk belum lengkap (COGS wajib tersedia). Lengkapi biaya sebelum menghitung profitabilitas atau rekomendasi harga.",
      details: [{ field: "cost.cogs", issue: "cost_incomplete" }],
    });
  }

  const fixedUnitCost = computeFixedUnitCost(costRecord);
  if (fixedUnitCost === null) {
    throw new AppError({
      code: "COST_INCOMPLETE",
      message: "Konfigurasi biaya produk belum lengkap untuk perhitungan profitabilitas.",
      details: [{ field: "cost", issue: "cost_incomplete" }],
    });
  }

  const current = computeUnitContribution({
    sellingPrice: input.sellingPrice,
    fixedUnitCost,
    effectiveFeeRate: input.effectiveFeeRate,
    currencyCode: costRecord.currencyCode,
  });

  const breakEven = computeBreakEvenPrice({
    fixedUnitCost,
    effectiveFeeRate: input.effectiveFeeRate,
    priceStep: input.priceStep,
    currencyCode: costRecord.currencyCode,
  });

  let target: TargetMarginPriceResult | null = null;
  let targetAlreadyMet: boolean | null = null;
  let suggestedPrice: IdrAmount | null = null;

  if (input.targetMargin !== undefined) {
    target = computeTargetMarginPrice({
      fixedUnitCost,
      effectiveFeeRate: input.effectiveFeeRate,
      targetMargin: input.targetMargin,
      priceStep: input.priceStep,
      currencyCode: costRecord.currencyCode,
    });

    targetAlreadyMet = !isMarginBelowThreshold(
      current.exactContributionScaled,
      input.sellingPrice,
      input.targetMargin,
    );
    suggestedPrice = targetAlreadyMet ? input.sellingPrice : target.targetPrice;
  }

  const unprovidedOptionalComponents: CostComponentKey[] = [];
  for (const key of OPTIONAL_COST_COMPONENT_KEYS) {
    if (costRecord[key] === null) {
      unprovidedOptionalComponents.push(key);
    }
  }

  return Object.freeze({
    costVersion: costRecord.version,
    costCompleteness: costRecord.completeness,
    isEstimated: costRecord.completeness === "ESTIMATED",
    assumptions: Object.freeze({ ...costRecord.assumptions }),
    unprovidedOptionalComponents: Object.freeze(unprovidedOptionalComponents),
    fixedUnitCost,
    effectiveFeeRate: input.effectiveFeeRate,
    current,
    breakEven,
    target,
    targetAlreadyMet,
    suggestedPrice,
    currencyCode: costRecord.currencyCode,
  });
}

function assertValidRateObject(rate: DecimalRate, field: string): void {
  if (!rate || typeof rate.scaled !== "bigint" || rate.scale !== DECIMAL_RATE_SCALE) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: `Nilai rasio ${field} tidak valid.`,
      details: [{ field, issue: "invalid_decimal_rate" }],
    });
  }
}

/**
 * Exact unrounded margin threshold comparison (`<=`):
 * `(P * (1 - r) - C) / P <= threshold`  <=>  `exactContributionScaled <= P * threshold.scaled`.
 * Prevents intermediate NUMERIC(9,6) rounding from misclassifying boundary listings.
 */
export function isMarginAtOrBelowThreshold(
  exactContributionScaled: bigint,
  sellingPrice: IdrAmount,
  thresholdRate: DecimalRate,
): boolean {
  assertPositiveIdrAmount(sellingPrice, "sellingPrice", "Harga jual");
  assertValidRateObject(thresholdRate, "thresholdRate");
  return exactContributionScaled <= sellingPrice * thresholdRate.scaled;
}

/**
 * Exact unrounded strict margin threshold comparison (`<`):
 * `(P * (1 - r) - C) / P < threshold`  <=>  `exactContributionScaled < P * threshold.scaled`.
 * Used for `ADR-010` workspace counter `lowMarginListingCount` (`margin < 10%`) and `targetAlreadyMet`.
 */
export function isMarginBelowThreshold(
  exactContributionScaled: bigint,
  sellingPrice: IdrAmount,
  thresholdRate: DecimalRate,
): boolean {
  assertPositiveIdrAmount(sellingPrice, "sellingPrice", "Harga jual");
  assertValidRateObject(thresholdRate, "thresholdRate");
  return exactContributionScaled < sellingPrice * thresholdRate.scaled;
}

export interface WeightedAggregateMarginItem {
  readonly listingId?: string;
  /** Selling price P in {IDR} (> 0n). */
  readonly sellingPrice: IdrAmount;
  /** Exact unrounded contribution numerator ({IDR} * 10^6) from `computeUnitContribution`. */
  readonly exactContributionScaled: bigint;
  /**
   * Observed sales volume scaled by `10^3` (matching `NUMERIC(18,3)`).
   * `null` means sales volume is unavailable and is explicitly excluded (NEVER coerced to 0).
   */
  readonly unitsScaled: bigint | null;
  readonly currencyCode?: CurrencyCode;
  readonly unit?: string;
  readonly periodType?: string | null;
}

export interface ComputeWeightedAggregateMarginInput {
  readonly items: readonly WeightedAggregateMarginItem[];
  /** Expected aligned period type for included items (default `"MONTH"`). */
  readonly expectedPeriodType?: string;
  /** Whether all included items must share the same product unit when units are provided (default `true`). */
  readonly requireCompatibleUnits?: boolean;
}

export interface WeightedAggregateMarginResult {
  readonly currencyCode: CurrencyCode;
  readonly periodType: string;
  readonly includedCount: number;
  readonly excludedWithoutValidVolumeCount: number;
  readonly excludedListingIds: readonly string[];
  /** Weighted aggregate contribution = round_half_up(Σ(contribution_i * units_i)) in {IDR}; null if no included items. */
  readonly aggregateContribution: IdrAmount | null;
  /** Weighted aggregate sales value = round_half_up(Σ(price_i * units_i)) in {IDR}; null if no included items. */
  readonly aggregateSalesValue: IdrAmount | null;
  /**
   * Weighted aggregate contribution margin = Σ(contribution_i * units_i) / Σ(price_i * units_i) in D6{1}.
   * Computed directly from exact scaled sums without intermediate rounding or simple-average distortion.
   * Null when `includedCount === 0` or total weighted sales value is `0`.
   */
  readonly aggregateMargin: DecimalRate | null;
}

/**
 * Computes exact volume-weighted aggregate contribution margin across compatible listings:
 * `aggregate_margin = Σ(contribution_i * units_i) / Σ(price_i * units_i)`.
 *
 * Enforces `MVP_CORE_MAXIMIZATION.md §4.7`:
 * - Never computes a simple arithmetic mean of listing percentages.
 * - Rejects incompatible currencies (non-IDR), misaligned periods, negative volumes, or incompatible units.
 * - Explicitly excludes listings with missing (`null`) sales volume without coercing `null` to `0`.
 */
export function computeWeightedAggregateMargin(
  input: ComputeWeightedAggregateMarginInput,
): WeightedAggregateMarginResult {
  const expectedPeriodType = (input.expectedPeriodType ?? "MONTH").trim().toUpperCase();
  if (expectedPeriodType.length === 0) {
    throw new AppError({
      code: "COST_INVALID",
      message: "Periode acuan agregasi margin tertimbang wajib diisi.",
      details: [{ field: "expectedPeriodType", issue: "period_missing" }],
    });
  }
  const requireCompatibleUnits = input.requireCompatibleUnits ?? true;

  let includedCount = 0;
  let excludedWithoutValidVolumeCount = 0;
  const excludedListingIds: string[] = [];

  // Exact scaled accumulators:
  // - weightedContributionNum: ({IDR} * 10^6) * ({units} * 10^3) = {IDR} * {units} * 10^9
  // - weightedSalesNum: {IDR} * ({units} * 10^3) = {IDR} * {units} * 10^3
  let weightedContributionNum = 0n;
  let weightedSalesNum = 0n;
  let baselineUnit: string | null = null;

  for (let i = 0; i < input.items.length; i += 1) {
    const item = input.items[i]!;
    const fieldPrefix = `items[${i}]`;

    assertIdrCurrency(item.currencyCode, `${fieldPrefix}.currencyCode`);
    assertPositiveIdrAmount(item.sellingPrice, `${fieldPrefix}.sellingPrice`, "Harga jual");
    if (typeof item.exactContributionScaled !== "bigint") {
      throw new AppError({
        code: "COST_INVALID",
        message: "Nilai kontribusi terukur tidak valid.",
        details: [{ field: `${fieldPrefix}.exactContributionScaled`, issue: "invalid_bigint" }],
      });
    }

    if (item.unitsScaled === null) {
      excludedWithoutValidVolumeCount += 1;
      if (item.listingId) {
        excludedListingIds.push(item.listingId);
      }
      continue;
    }

    if (typeof item.unitsScaled !== "bigint" || item.unitsScaled < 0n) {
      throw new AppError({
        code: "COST_INVALID",
        message: "Volume penjualan tidak boleh bernilai negatif.",
        details: [{ field: `${fieldPrefix}.unitsScaled`, issue: "negative_volume_units" }],
      });
    }

    // Fail-closed period alignment: every included volume row must carry an explicit, matching periodType.
    const normalizedPeriod =
      typeof item.periodType === "string" ? item.periodType.trim().toUpperCase() : "";
    if (normalizedPeriod.length === 0) {
      throw new AppError({
        code: "COST_INVALID",
        message: "Periode volume penjualan wajib tersedia untuk agregasi margin tertimbang.",
        details: [{ field: `${fieldPrefix}.periodType`, issue: "period_missing" }],
      });
    }
    if (normalizedPeriod !== expectedPeriodType) {
      throw new AppError({
        code: "COST_INVALID",
        message: `Periode penjualan tidak selaras (diharapkan ${expectedPeriodType}, ditemukan ${normalizedPeriod}).`,
        details: [{ field: `${fieldPrefix}.periodType`, issue: "period_mismatch" }],
      });
    }

    // Fail-closed unit compatibility: when requireCompatibleUnits is true (default),
    // every included row must declare a non-empty, matching product unit.
    if (requireCompatibleUnits) {
      const normalizedUnit = typeof item.unit === "string" ? item.unit.trim().toLowerCase() : "";
      if (normalizedUnit.length === 0) {
        throw new AppError({
          code: "COST_INVALID",
          message: "Satuan unit produk wajib tersedia untuk agregasi margin tertimbang.",
          details: [{ field: `${fieldPrefix}.unit`, issue: "unit_missing" }],
        });
      }
      if (baselineUnit === null) {
        baselineUnit = normalizedUnit;
      } else if (baselineUnit !== normalizedUnit) {
        throw new AppError({
          code: "COST_INVALID",
          message: "Satuan unit produk tidak kompatibel untuk agregasi margin tertimbang.",
          details: [{ field: `${fieldPrefix}.unit`, issue: "unit_mismatch" }],
        });
      }
    }

    includedCount += 1;
    weightedContributionNum += item.exactContributionScaled * item.unitsScaled;
    weightedSalesNum += item.sellingPrice * item.unitsScaled;
  }

  if (includedCount === 0) {
    return Object.freeze({
      currencyCode: "IDR",
      periodType: expectedPeriodType,
      includedCount: 0,
      excludedWithoutValidVolumeCount,
      excludedListingIds: Object.freeze(excludedListingIds),
      aggregateContribution: null,
      aggregateSalesValue: null,
      aggregateMargin: null,
    });
  }

  const aggregateContribution = assertIdrRange(
    divideBigInt(
      weightedContributionNum,
      DECIMAL_RATE_SCALE_FACTOR * VOLUME_UNITS_SCALE_FACTOR,
      "HALF_UP",
    ),
    "aggregateContribution",
  );
  const aggregateSalesValue = assertIdrRange(
    divideBigInt(weightedSalesNum, VOLUME_UNITS_SCALE_FACTOR, "HALF_UP"),
    "aggregateSalesValue",
  );

  // Dimensional check: ({IDR} * {units} * 10^9) / ({IDR} * {units} * 10^3) = 10^6 (D6{1})
  const aggregateMargin =
    weightedSalesNum > 0n
      ? makeMarginRate(
          divideBigInt(weightedContributionNum, weightedSalesNum, "HALF_UP"),
          "aggregateMargin",
        )
      : null;

  return Object.freeze({
    currencyCode: "IDR",
    periodType: expectedPeriodType,
    includedCount,
    excludedWithoutValidVolumeCount,
    excludedListingIds: Object.freeze(excludedListingIds),
    aggregateContribution,
    aggregateSalesValue,
    aggregateMargin,
  });
}
