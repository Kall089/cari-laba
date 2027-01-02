import { AppError } from "../errors/app-error";
import {
  DECIMAL_RATE_ONE_SCALED,
  DECIMAL_RATE_SCALE,
  DECIMAL_RATE_SCALE_FACTOR,
  MAX_DECIMAL_RATE_SCALED,
  MIN_DECIMAL_RATE_SCALED,
  parseDecimalRate,
  type DecimalRate,
} from "../money/decimal-rate";
import {
  addIdr,
  divideBigInt,
  MAX_PG_BIGINT,
  MIN_PG_BIGINT,
  subtractIdr,
  type CurrencyCode,
  type IdrAmount,
} from "../money/money-idr";

import {
  formatScaledSalesUnits,
  VOLUME_UNITS_SCALE_FACTOR,
  type ListingRiskAnalysisResult,
  type ListingSalesStatSnapshot,
  type RiskSensitivityScenario,
} from "./recommendation-contracts";

/**
 * Deterministic Risk Sensitivity Analysis Engine (CORE-06, BUSINESS_RULES.md §10–11).
 *
 * Strictly sensitivity simulations under explicit volume assumptions — NEVER demand
 * forecasts, guaranteed sales, or realized net profit.
 *
 * Dimensional invariants (exact BigInt arithmetic only):
 * - Contribution per unit: `{IDR}` integer Rupiah (`bigint`)
 * - Sales units: `D3{units}` scaled by `10^3` matching PostgreSQL `NUMERIC(18,3)`
 * - Drop rates: `D6{1}` dimensionless ratio (`0`, `0.2`, `0.4`)
 * - Monthly contribution: `{IDR}` = `round_half_up(contribution * unitsScaled / 10^3)`
 */

export const RISK_SENSITIVITY_DISCLAIMER =
  "Perkiraan dengan asumsi jumlah terjual per bulan. Bukan prediksi permintaan, jaminan penjualan, atau laba bersih yang sudah diterima.";

export const STANDARD_VOLUME_DROP_SCENARIOS: readonly {
  readonly dropRate: DecimalRate;
  readonly label: string;
}[] = Object.freeze([
  { dropRate: parseDecimalRate("0", "volumeDropRate"), label: "Penjualan tetap" },
  { dropRate: parseDecimalRate("0.2", "volumeDropRate"), label: "Penjualan turun 20%" },
  { dropRate: parseDecimalRate("0.4", "volumeDropRate"), label: "Penjualan turun 40%" },
]);

function assertIdrRange(value: bigint, field: string): IdrAmount {
  if (value < MIN_PG_BIGINT || value > MAX_PG_BIGINT) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Hasil perhitungan dampak bulanan melampaui batas BIGINT yang diizinkan.",
      details: [{ field, issue: "out_of_bigint_range" }],
    });
  }
  return value;
}

function makeUnavailableRisk(
  reason: string,
  currencyCode: CurrencyCode,
): ListingRiskAnalysisResult {
  return Object.freeze({
    available: false,
    unavailableReason: reason,
    isSensitivitySimulation: true,
    disclaimer: RISK_SENSITIVITY_DISCLAIMER,
    periodType: null,
    periodStart: null,
    periodEnd: null,
    volumeSource: null,
    volumeObservedAt: null,
    isEstimatedVolume: false,
    baselineMonthlyUnitsScaled: null,
    baselineMonthlyUnits: null,
    currentMonthlyContribution: null,
    targetMonthlyContribution: null,
    monthlyDelta: null,
    breakEvenDropRate: null,
    scenarios: Object.freeze([]),
    currencyCode,
  });
}

export interface AnalyzeListingRiskInput {
  readonly workspaceId: string;
  readonly listingId: string;
  readonly currencyCode: CurrencyCode;
  readonly currentContributionPerUnit: IdrAmount;
  readonly targetContributionPerUnit: IdrAmount;
  readonly salesStat: ListingSalesStatSnapshot | null;
}

/**
 * Computes deterministic monthly contribution delta, 0% / -20% / -40% volume-drop sensitivity
 * scenarios, and break-even volume drop ratio from a validated `MONTH` `listing_sales_stats` snapshot.
 *
 * Rules enforced (§8.1–8.3):
 * - Missing volume (`null`) is NEVER coerced to zero -> returns `available: false` with null impact.
 * - Non-`MONTH` period types (`DAY`, `WEEK`, etc.) are NEVER converted without an approved rule.
 * - Unknown/empty sources or invalid date ordering return `available: false`.
 * - Break-even drop rate is computed ONLY when baseline units > 0, currentContribution > 0,
 *   and targetContribution > 0 (nonzero denominator).
 */
export function analyzeListingRiskSensitivity(
  input: AnalyzeListingRiskInput,
): ListingRiskAnalysisResult {
  const {
    workspaceId,
    listingId,
    currencyCode,
    currentContributionPerUnit,
    targetContributionPerUnit,
    salesStat,
  } = input;

  if (currencyCode !== "IDR") {
    throw new AppError({
      code: "COST_INVALID",
      message: "Analisis risiko MVP Inti hanya mendukung mata uang IDR.",
      details: [{ field: "currencyCode", issue: "unsupported_currency" }],
    });
  }

  if (salesStat === null) {
    return makeUnavailableRisk(
      "Data statistik volume bulanan belum tersedia untuk listing ini.",
      currencyCode,
    );
  }

  if (salesStat.workspaceId !== workspaceId || salesStat.listingId !== listingId) {
    return makeUnavailableRisk(
      "Statistik penjualan tidak cocok dengan listing atau workspace target.",
      currencyCode,
    );
  }

  const normalizedPeriod = salesStat.periodType.trim().toUpperCase();
  if (normalizedPeriod !== "MONTH") {
    return makeUnavailableRisk(
      "Periode statistik penjualan bukan bulanan (MONTH); konversi periode harian/mingguan tidak diaktifkan tanpa aturan normalisasi resmi.",
      currencyCode,
    );
  }

  if (
    !salesStat.periodStart ||
    !salesStat.periodEnd ||
    salesStat.periodEnd < salesStat.periodStart
  ) {
    return makeUnavailableRisk(
      "Rentang tanggal periode statistik penjualan tidak valid.",
      currencyCode,
    );
  }

  const normalizedSource = salesStat.source.trim();
  if (!normalizedSource || normalizedSource.toUpperCase() === "UNKNOWN") {
    return makeUnavailableRisk(
      "Sumber data statistik penjualan tidak diketahui sehingga tidak dapat digunakan untuk simulasi dampak.",
      currencyCode,
    );
  }

  if (salesStat.unitsScaled < 0n) {
    return makeUnavailableRisk("Volume penjualan tidak boleh bernilai negatif.", currencyCode);
  }

  const baselineUnitsScaled = salesStat.unitsScaled; // D3{units}
  const currentMonthlyContribution = assertIdrRange(
    divideBigInt(
      currentContributionPerUnit * baselineUnitsScaled,
      VOLUME_UNITS_SCALE_FACTOR,
      "HALF_UP",
    ),
    "currentMonthlyContribution",
  );
  const targetMonthlyContribution = assertIdrRange(
    divideBigInt(
      targetContributionPerUnit * baselineUnitsScaled,
      VOLUME_UNITS_SCALE_FACTOR,
      "HALF_UP",
    ),
    "targetMonthlyContribution",
  );
  const monthlyDelta = subtractIdr(targetMonthlyContribution, currentMonthlyContribution);

  const scenarios: RiskSensitivityScenario[] = STANDARD_VOLUME_DROP_SCENARIOS.map(
    ({ dropRate, label }) => {
      const remainingFactorScaled = DECIMAL_RATE_ONE_SCALED - dropRate.scaled;
      const scenarioUnitsScaled = divideBigInt(
        baselineUnitsScaled * remainingFactorScaled,
        DECIMAL_RATE_SCALE_FACTOR,
        "HALF_UP",
      );
      const scenarioMonthlyContribution = assertIdrRange(
        divideBigInt(
          targetContributionPerUnit * scenarioUnitsScaled,
          VOLUME_UNITS_SCALE_FACTOR,
          "HALF_UP",
        ),
        "scenarioMonthlyContribution",
      );
      const scenarioMonthlyDelta = subtractIdr(
        scenarioMonthlyContribution,
        currentMonthlyContribution,
      );

      return Object.freeze({
        volumeDropRate: dropRate,
        volumeDropLabel: label,
        scenarioUnitsScaled,
        scenarioUnits: formatScaledSalesUnits(scenarioUnitsScaled),
        scenarioMonthlyContribution,
        scenarioMonthlyDelta,
        isSensitivitySimulation: true,
        disclaimer: RISK_SENSITIVITY_DISCLAIMER,
      });
    },
  );

  // Break-even volume drop = 1 - (currentContributionPerUnit / targetContributionPerUnit)
  // Valid only when positive baseline units, positive current contribution, positive target
  // contribution, and targetContribution >= currentContribution (on price cuts, even 0% drop
  // reduces monthly contribution so no volume drop can break even).
  let breakEvenDropRate: DecimalRate | null = null;
  if (
    baselineUnitsScaled > 0n &&
    currentContributionPerUnit > 0n &&
    targetContributionPerUnit > 0n &&
    targetContributionPerUnit >= currentContributionPerUnit
  ) {
    const ratioScaled = divideBigInt(
      currentContributionPerUnit * DECIMAL_RATE_SCALE_FACTOR,
      targetContributionPerUnit,
      "HALF_UP",
    );
    const dropScaled = DECIMAL_RATE_ONE_SCALED - ratioScaled;
    if (dropScaled >= MIN_DECIMAL_RATE_SCALED && dropScaled <= MAX_DECIMAL_RATE_SCALED) {
      breakEvenDropRate = Object.freeze({
        scaled: dropScaled,
        scale: DECIMAL_RATE_SCALE,
      });
    }
  }

  return Object.freeze({
    available: true,
    unavailableReason: null,
    isSensitivitySimulation: true,
    disclaimer: RISK_SENSITIVITY_DISCLAIMER,
    periodType: "MONTH",
    periodStart: salesStat.periodStart,
    periodEnd: salesStat.periodEnd,
    volumeSource: normalizedSource,
    volumeObservedAt: salesStat.observedAt ? salesStat.observedAt.toISOString() : null,
    isEstimatedVolume: salesStat.isEstimated,
    baselineMonthlyUnitsScaled: baselineUnitsScaled,
    baselineMonthlyUnits: formatScaledSalesUnits(baselineUnitsScaled),
    currentMonthlyContribution,
    targetMonthlyContribution,
    monthlyDelta,
    breakEvenDropRate,
    scenarios: Object.freeze(scenarios),
    currencyCode,
  });
}

export interface AggregatedMonthlyImpact {
  readonly currencyCode: CurrencyCode;
  readonly periodType: "MONTH";
  readonly includedCount: number;
  readonly excludedWithoutValidVolumeCount: number;
  readonly totalCurrentMonthlyContribution: IdrAmount | null;
  readonly totalTargetMonthlyContribution: IdrAmount | null;
  readonly totalMonthlyDelta: IdrAmount | null;
  readonly isSensitivitySimulation: true;
  readonly disclaimer: string;
}

/**
 * Aggregates compatible `MONTH` + `IDR` listing risk results without treating missing-volume
 * listings as zero (excluded listings are explicitly counted).
 */
export function aggregateCompatibleMonthlyImpact(
  results: readonly ListingRiskAnalysisResult[],
): AggregatedMonthlyImpact {
  let includedCount = 0;
  let excludedCount = 0;
  let totalCurrent: IdrAmount = 0n;
  let totalTarget: IdrAmount = 0n;
  let totalDelta: IdrAmount = 0n;

  for (const result of results) {
    if (result.currencyCode !== "IDR") {
      throw new AppError({
        code: "COST_INVALID",
        message: "Agregasi dampak bulanan tidak dapat mencampur mata uang berbeda.",
        details: [{ field: "currencyCode", issue: "incompatible_currency_aggregation" }],
      });
    }

    if (
      !result.available ||
      result.currentMonthlyContribution === null ||
      result.targetMonthlyContribution === null ||
      result.monthlyDelta === null
    ) {
      excludedCount += 1;
      continue;
    }

    if (result.periodType !== "MONTH") {
      throw new AppError({
        code: "COST_INVALID",
        message: "Agregasi dampak bulanan tidak dapat mencampur periode selain MONTH.",
        details: [{ field: "periodType", issue: "incompatible_period_aggregation" }],
      });
    }

    includedCount += 1;
    totalCurrent = addIdr(totalCurrent, result.currentMonthlyContribution);
    totalTarget = addIdr(totalTarget, result.targetMonthlyContribution);
    totalDelta = addIdr(totalDelta, result.monthlyDelta);
  }

  return Object.freeze({
    currencyCode: "IDR",
    periodType: "MONTH",
    includedCount,
    excludedWithoutValidVolumeCount: excludedCount,
    totalCurrentMonthlyContribution: includedCount > 0 ? totalCurrent : null,
    totalTargetMonthlyContribution: includedCount > 0 ? totalTarget : null,
    totalMonthlyDelta: includedCount > 0 ? totalDelta : null,
    isSensitivitySimulation: true,
    disclaimer: RISK_SENSITIVITY_DISCLAIMER,
  });
}
