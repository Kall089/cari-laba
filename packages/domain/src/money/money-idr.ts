import { z } from "zod";

import { AppError } from "../errors/app-error";

export type CurrencyCode = "IDR";
export type IdrAmount = bigint;
export type RoundingMode = "HALF_UP" | "CEIL" | "FLOOR" | "TRUNC";

export const DEFAULT_IDR_PRICE_STEP: IdrAmount = 1_000n;
export const INTEGER_STRING_PATTERN = /^(?:0|-?[1-9]\d*)$/;
export const NON_NEGATIVE_INTEGER_STRING_PATTERN = /^(?:0|[1-9]\d*)$/;
export const POSITIVE_INTEGER_STRING_PATTERN = /^[1-9]\d*$/;

/**
 * Maximum safe signed 64-bit integer supported by PostgreSQL BIGINT.
 */
export const MAX_PG_BIGINT = 9_223_372_036_854_775_807n;
export const MIN_PG_BIGINT = -9_223_372_036_854_775_808n;

function assertPgBigIntRange(value: bigint, fieldName: string): IdrAmount {
  if (value < MIN_PG_BIGINT || value > MAX_PG_BIGINT) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: `Nominal ${fieldName} melampaui batas integer 64-bit yang diizinkan.`,
      details: [{ field: fieldName, issue: "out_of_bigint_range" }],
    });
  }
  return value;
}

/**
 * Parses a canonical decimal integer string (e.g. "108000", "0", "-5000") into BigInt IDR.
 * Rejects floating-point strings, scientific notation, whitespace, and leading zeros.
 */
export function parseIdrString(raw: string, fieldName = "amount"): IdrAmount {
  if (typeof raw !== "string" || !INTEGER_STRING_PATTERN.test(raw)) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: `Nominal ${fieldName} harus berupa string bilangan bulat Rupiah yang valid.`,
      details: [{ field: fieldName, issue: "invalid_idr_integer_string" }],
    });
  }
  return assertPgBigIntRange(BigInt(raw), fieldName);
}

export function parseNonNegativeIdrString(raw: string, fieldName = "amount"): IdrAmount {
  const value = parseIdrString(raw, fieldName);
  if (value < 0n) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: `Nominal ${fieldName} tidak boleh bernilai negatif.`,
      details: [{ field: fieldName, issue: "must_be_non_negative" }],
    });
  }
  return value;
}

export function parsePositiveIdrString(raw: string, fieldName = "price"): IdrAmount {
  const value = parseIdrString(raw, fieldName);
  if (value <= 0n) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: `Nominal ${fieldName} harus lebih besar dari nol.`,
      details: [{ field: fieldName, issue: "must_be_positive" }],
    });
  }
  return value;
}

/**
 * Preserves null as null; missing cost or price is NEVER coerced to 0n.
 */
export function parseNullableIdrString(
  raw: string | null | undefined,
  fieldName = "amount",
): IdrAmount | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  return parseIdrString(raw, fieldName);
}

export function parseNullableNonNegativeIdrString(
  raw: string | null | undefined,
  fieldName = "amount",
): IdrAmount | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  return parseNonNegativeIdrString(raw, fieldName);
}

export function formatIdrToString(amount: IdrAmount): string {
  return amount.toString(10);
}

/**
 * Preserves null as null; missing values NEVER serialize as "0".
 */
export function formatNullableIdrToString(amount: IdrAmount | null): string | null {
  return amount === null ? null : amount.toString(10);
}

export function addIdr(a: IdrAmount, b: IdrAmount): IdrAmount {
  return assertPgBigIntRange(a + b, "sum");
}

export function subtractIdr(a: IdrAmount, b: IdrAmount): IdrAmount {
  return assertPgBigIntRange(a - b, "difference");
}

export function sumIdr(amounts: readonly IdrAmount[]): IdrAmount {
  let total = 0n;
  for (const amount of amounts) {
    total = addIdr(total, amount);
  }
  return total;
}

export function multiplyIdrByInt(amount: IdrAmount, multiplier: bigint): IdrAmount {
  return assertPgBigIntRange(amount * multiplier, "product");
}

/**
 * Exact BigInt division with explicit rounding policy (no floating point).
 */
export function divideBigInt(
  numerator: bigint,
  denominator: bigint,
  rounding: RoundingMode = "HALF_UP",
): bigint {
  if (denominator === 0n) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Pembagi tidak boleh bernilai nol.",
      details: [{ field: "denominator", issue: "division_by_zero" }],
    });
  }

  let num = numerator;
  let den = denominator;
  if (den < 0n) {
    num = -num;
    den = -den;
  }

  const quotient = num / den;
  const remainder = num % den;

  if (remainder === 0n) {
    return quotient;
  }

  switch (rounding) {
    case "TRUNC":
      return quotient;
    case "CEIL":
      return remainder > 0n ? quotient + 1n : quotient;
    case "FLOOR":
      return remainder < 0n ? quotient - 1n : quotient;
    case "HALF_UP": {
      const absRem = remainder < 0n ? -remainder : remainder;
      const shouldRoundAwayFromZero = absRem * 2n >= den;
      if (!shouldRoundAwayFromZero) {
        return quotient;
      }
      return num > 0n ? quotient + 1n : quotient - 1n;
    }
  }
}

export function divideIdr(
  numerator: IdrAmount,
  denominator: bigint,
  rounding: RoundingMode = "HALF_UP",
): IdrAmount {
  return assertPgBigIntRange(divideBigInt(numerator, denominator, rounding), "quotient");
}

/**
 * Rounds an integer Rupiah amount UP to the next multiple of `step` (default Rp1.000).
 * Implements BUSINESS_RULES.md §7.3: ceilStep(x, 1000) = 1000 * ceil(x / 1000).
 */
export function ceilIdrToStep(
  amount: IdrAmount,
  step: IdrAmount = DEFAULT_IDR_PRICE_STEP,
): IdrAmount {
  if (step <= 0n) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Price step harus bernilai positif.",
      details: [{ field: "step", issue: "must_be_positive" }],
    });
  }
  const quotient = divideBigInt(amount, step, "CEIL");
  return assertPgBigIntRange(quotient * step, "roundedPrice");
}

export function compareIdr(a: IdrAmount, b: IdrAmount): -1 | 0 | 1 {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

export function absIdr(amount: IdrAmount): IdrAmount {
  return amount < 0n ? assertPgBigIntRange(-amount, "abs") : amount;
}

export function minIdr(a: IdrAmount, b: IdrAmount): IdrAmount {
  return a <= b ? a : b;
}

export function maxIdr(a: IdrAmount, b: IdrAmount): IdrAmount {
  return a >= b ? a : b;
}

export function isMultipleOfStep(amount: IdrAmount, step: IdrAmount): boolean {
  if (step <= 0n) {
    return false;
  }
  return amount % step === 0n;
}

export const idrStringSchema = z
  .string()
  .regex(INTEGER_STRING_PATTERN, "Harus berupa string bilangan bulat Rupiah tanpa desimal.")
  .refine((val) => {
    if (!INTEGER_STRING_PATTERN.test(val)) {
      return false;
    }
    const parsed = BigInt(val);
    return parsed >= MIN_PG_BIGINT && parsed <= MAX_PG_BIGINT;
  }, "Nominal melebihi rentang BIGINT yang diizinkan.");

export const nonNegativeIdrStringSchema = z
  .string()
  .regex(
    NON_NEGATIVE_INTEGER_STRING_PATTERN,
    "Harus berupa string bilangan bulat Rupiah non-negatif.",
  )
  .refine(
    (val) => NON_NEGATIVE_INTEGER_STRING_PATTERN.test(val) && BigInt(val) <= MAX_PG_BIGINT,
    "Nominal melebihi rentang BIGINT yang diizinkan.",
  );

export const positiveIdrStringSchema = z
  .string()
  .regex(POSITIVE_INTEGER_STRING_PATTERN, "Harus berupa string bilangan bulat Rupiah positif.")
  .refine(
    (val) => POSITIVE_INTEGER_STRING_PATTERN.test(val) && BigInt(val) <= MAX_PG_BIGINT,
    "Nominal melebihi rentang BIGINT yang diizinkan.",
  );

export const nullableIdrStringSchema = idrStringSchema.nullable();
export const nullableNonNegativeIdrStringSchema = nonNegativeIdrStringSchema.nullable();
export const nullablePositiveIdrStringSchema = positiveIdrStringSchema.nullable();
