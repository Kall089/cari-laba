import { z } from "zod";

import { AppError } from "../errors/app-error";
import {
  divideBigInt,
  MAX_PG_BIGINT,
  MIN_PG_BIGINT,
  type IdrAmount,
  type RoundingMode,
} from "./money-idr";

/**
 * Fixed-point scale matching PostgreSQL NUMERIC(9, 6):
 * up to 3 integer digits and 6 fractional digits (-999.999999 .. +999.999999).
 */
export const DECIMAL_RATE_SCALE = 6;
export const DECIMAL_RATE_SCALE_FACTOR = 1_000_000n;
export const MAX_DECIMAL_RATE_SCALED = 999_999_999n;
export const MIN_DECIMAL_RATE_SCALED = -999_999_999n;
export const DECIMAL_RATE_ONE_SCALED = DECIMAL_RATE_SCALE_FACTOR;
export const DECIMAL_RATE_ZERO_SCALED = 0n;

/**
 * Canonical decimal string matching NUMERIC(9,6) without scientific notation,
 * whitespace, or malformed leading zeros.
 */
export const DECIMAL_RATE_STRING_PATTERN = /^-?(?:0|[1-9]\d{0,2})(?:\.\d{1,6})?$/;

export interface DecimalRate {
  readonly scaled: bigint;
  readonly scale: typeof DECIMAL_RATE_SCALE;
}

function makeDecimalRate(scaled: bigint, fieldName = "rate"): DecimalRate {
  if (scaled < MIN_DECIMAL_RATE_SCALED || scaled > MAX_DECIMAL_RATE_SCALED) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: `Nilai desimal ${fieldName} berada di luar batas NUMERIC(9,6).`,
      details: [{ field: fieldName, issue: "out_of_numeric_9_6_range" }],
    });
  }
  return Object.freeze({
    scaled,
    scale: DECIMAL_RATE_SCALE,
  });
}

export const ZERO_RATE: DecimalRate = Object.freeze({
  scaled: DECIMAL_RATE_ZERO_SCALED,
  scale: DECIMAL_RATE_SCALE,
});

export const ONE_RATE: DecimalRate = Object.freeze({
  scaled: DECIMAL_RATE_ONE_SCALED,
  scale: DECIMAL_RATE_SCALE,
});

/**
 * Parses a canonical decimal string (e.g. "0.15", "0.125", "0", "-0.05") into
 * an exact fixed-point NUMERIC(9,6) DecimalRate without floating-point arithmetic.
 */
export function parseDecimalRate(raw: string, fieldName = "rate"): DecimalRate {
  if (typeof raw !== "string" || !DECIMAL_RATE_STRING_PATTERN.test(raw)) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: `Nilai ${fieldName} harus berupa string desimal valid (maksimal 6 digit pecahan, tanpa notasi ilmiah).`,
      details: [{ field: fieldName, issue: "invalid_decimal_rate_string" }],
    });
  }

  const isNegative = raw.startsWith("-");
  const unsigned = isNegative ? raw.slice(1) : raw;
  const [intPart = "0", fracPart = ""] = unsigned.split(".");
  const paddedFrac = fracPart.padEnd(DECIMAL_RATE_SCALE, "0");
  const magnitude = BigInt(intPart) * DECIMAL_RATE_SCALE_FACTOR + BigInt(paddedFrac);

  // Normalize "-0" / "-0.000000" cleanly to 0n.
  const signed = isNegative && magnitude !== 0n ? -magnitude : magnitude;
  return makeDecimalRate(signed, fieldName);
}

/**
 * Preserves null as null; missing rates are NEVER coerced to 0.
 */
export function parseNullableDecimalRate(
  raw: string | null | undefined,
  fieldName = "rate",
): DecimalRate | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  return parseDecimalRate(raw, fieldName);
}

export function parseNonNegativeDecimalRate(raw: string, fieldName = "rate"): DecimalRate {
  const parsed = parseDecimalRate(raw, fieldName);
  if (parsed.scaled < 0n) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: `Nilai ${fieldName} tidak boleh bernilai negatif.`,
      details: [{ field: fieldName, issue: "must_be_non_negative" }],
    });
  }
  return parsed;
}

/**
 * Parses a rate strictly inside [0, 1) — suitable for fee rates (r) and target margins (m).
 */
export function parseUnitIntervalDecimalRate(raw: string, fieldName = "rate"): DecimalRate {
  const parsed = parseNonNegativeDecimalRate(raw, fieldName);
  if (parsed.scaled >= DECIMAL_RATE_ONE_SCALED) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: `Nilai ${fieldName} harus lebih kecil dari 1.`,
      details: [{ field: fieldName, issue: "must_be_less_than_one" }],
    });
  }
  return parsed;
}

/**
 * Converts a percentage decimal string (e.g. "15", "12.5") into a ratio DecimalRate ("0.15", "0.125").
 * Supports up to 4 fractional digits in percentage input (maps cleanly into 6 fractional digits as a ratio).
 */
export function parsePercentStringToRate(rawPercent: string, fieldName = "percent"): DecimalRate {
  const PERCENT_PATTERN = /^-?(?:0|[1-9]\d{0,4})(?:\.\d{1,4})?$/;
  if (typeof rawPercent !== "string" || !PERCENT_PATTERN.test(rawPercent)) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: `Nilai persentase ${fieldName} tidak valid.`,
      details: [{ field: fieldName, issue: "invalid_percent_string" }],
    });
  }

  const isNegative = rawPercent.startsWith("-");
  const unsigned = isNegative ? rawPercent.slice(1) : rawPercent;
  const [intPart = "0", fracPart = ""] = unsigned.split(".");
  // Moving decimal point left by 2 digits: intPart * 10^4 + fracPart(padded to 4).
  const paddedFrac = fracPart.padEnd(4, "0");
  const magnitude = BigInt(intPart) * 10_000n + BigInt(paddedFrac);
  const signed = isNegative && magnitude !== 0n ? -magnitude : magnitude;

  return makeDecimalRate(signed, fieldName);
}

export interface FormatDecimalRateOptions {
  readonly minDecimals?: number;
  readonly trimTrailingZeros?: boolean;
}

/**
 * Formats a DecimalRate to a canonical decimal string (e.g. "0.15", "0.125", "0").
 */
export function formatDecimalRate(
  rate: DecimalRate,
  options: FormatDecimalRateOptions = {},
): string {
  const { minDecimals = 0, trimTrailingZeros = true } = options;
  const isNegative = rate.scaled < 0n;
  const absScaled = isNegative ? -rate.scaled : rate.scaled;

  const intPart = (absScaled / DECIMAL_RATE_SCALE_FACTOR).toString(10);
  let fracPart = (absScaled % DECIMAL_RATE_SCALE_FACTOR)
    .toString(10)
    .padStart(DECIMAL_RATE_SCALE, "0");

  if (trimTrailingZeros) {
    fracPart = fracPart.replace(/0+$/, "");
  }

  if (minDecimals > 0 && fracPart.length < minDecimals) {
    fracPart = fracPart.padEnd(Math.min(minDecimals, DECIMAL_RATE_SCALE), "0");
  }

  const sign = isNegative ? "-" : "";
  return fracPart.length > 0 ? `${sign}${intPart}.${fracPart}` : `${sign}${intPart}`;
}

/**
 * Preserves null as null; missing rates NEVER serialize as "0".
 */
export function formatNullableDecimalRate(
  rate: DecimalRate | null,
  options: FormatDecimalRateOptions = {},
): string | null {
  return rate === null ? null : formatDecimalRate(rate, options);
}

export function addRates(a: DecimalRate, b: DecimalRate): DecimalRate {
  return makeDecimalRate(a.scaled + b.scaled, "rateSum");
}

export function subtractRates(a: DecimalRate, b: DecimalRate): DecimalRate {
  return makeDecimalRate(a.scaled - b.scaled, "rateDifference");
}

export function compareRates(a: DecimalRate, b: DecimalRate): -1 | 0 | 1 {
  if (a.scaled < b.scaled) {
    return -1;
  }
  if (a.scaled > b.scaled) {
    return 1;
  }
  return 0;
}

/**
 * Computes exact `amount * rate` in Rupiah integer with explicit rounding policy.
 */
export function multiplyIdrByRate(
  amount: IdrAmount,
  rate: DecimalRate,
  rounding: RoundingMode = "HALF_UP",
): IdrAmount {
  const result = divideBigInt(amount * rate.scaled, DECIMAL_RATE_SCALE_FACTOR, rounding);
  if (result < MIN_PG_BIGINT || result > MAX_PG_BIGINT) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Hasil perkalian nominal melampaui batas BIGINT.",
      details: [{ field: "amount", issue: "out_of_bigint_range" }],
    });
  }
  return result;
}

/**
 * Computes exact `amount / rate` in Rupiah integer with explicit rounding policy.
 * Used by exact financial formulas such as C / (1 - r) and C / (1 - r - m).
 */
export function divideIdrByRate(
  amount: IdrAmount,
  rate: DecimalRate,
  rounding: RoundingMode = "CEIL",
): IdrAmount {
  if (rate.scaled === 0n) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Rasio pembagi tidak boleh bernilai nol.",
      details: [{ field: "rate", issue: "division_by_zero" }],
    });
  }
  const result = divideBigInt(amount * DECIMAL_RATE_SCALE_FACTOR, rate.scaled, rounding);
  if (result < MIN_PG_BIGINT || result > MAX_PG_BIGINT) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Hasil pembagian nominal melampaui batas BIGINT.",
      details: [{ field: "amount", issue: "out_of_bigint_range" }],
    });
  }
  return result;
}

/**
 * Computes exact ratio `numerator / denominator` as a NUMERIC(9,6) DecimalRate.
 */
export function ratioFromIdr(
  numerator: IdrAmount,
  denominator: IdrAmount,
  rounding: RoundingMode = "HALF_UP",
): DecimalRate {
  if (denominator === 0n) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Penyebut rasio tidak boleh bernilai nol.",
      details: [{ field: "denominator", issue: "division_by_zero" }],
    });
  }
  const scaled = divideBigInt(numerator * DECIMAL_RATE_SCALE_FACTOR, denominator, rounding);
  return makeDecimalRate(scaled, "ratio");
}

export const decimalRateStringSchema = z
  .string()
  .regex(
    DECIMAL_RATE_STRING_PATTERN,
    "Harus berupa string desimal valid sesuai presisi NUMERIC(9,6).",
  );

export const nonNegativeDecimalRateStringSchema = decimalRateStringSchema.refine(
  (val) => DECIMAL_RATE_STRING_PATTERN.test(val) && parseDecimalRate(val).scaled >= 0n,
  "Rasio tidak boleh bernilai negatif.",
);

export const unitIntervalDecimalRateStringSchema = decimalRateStringSchema.refine((val) => {
  if (!DECIMAL_RATE_STRING_PATTERN.test(val)) {
    return false;
  }
  const scaled = parseDecimalRate(val).scaled;
  return scaled >= 0n && scaled < DECIMAL_RATE_ONE_SCALED;
}, "Rasio harus berada dalam rentang [0, 1).");

export const nullableDecimalRateStringSchema = decimalRateStringSchema.nullable();
export const nullableNonNegativeDecimalRateStringSchema =
  nonNegativeDecimalRateStringSchema.nullable();
