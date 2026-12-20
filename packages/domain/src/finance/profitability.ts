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
 * Fee-ownership boundary (`OPEN-FEE-OWNERSHIP`):
 * Every calculation function requires an explicitly supplied, validated `effectiveFeeRate`
 * rather than resolving connection vs listing override precedence internally.
 */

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
   * Explicitly supplied effective marketplace fee rate `r` (D6{1}).
   * Caller supplies this until `OPEN-FEE-OWNERSHIP` ratifies connection vs listing resolution.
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

    // Exact inequality without rounding artifacts:
    // (P * (1 - r) - C) / P >= m  <=>  exactContributionScaled >= P * m.scaled
    targetAlreadyMet =
      current.exactContributionScaled >= input.sellingPrice * input.targetMargin.scaled;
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
