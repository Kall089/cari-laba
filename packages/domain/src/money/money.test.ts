import { describe, expect, it } from "vitest";

import { AppError } from "../errors/app-error";
import {
  addRates,
  compareRates,
  divideIdrByRate,
  formatDecimalRate,
  formatNullableDecimalRate,
  multiplyIdrByRate,
  ONE_RATE,
  parseDecimalRate,
  parseNonNegativeDecimalRate,
  parseNullableDecimalRate,
  parsePercentStringToRate,
  parseUnitIntervalDecimalRate,
  ratioFromIdr,
  subtractRates,
  unitIntervalDecimalRateStringSchema,
  ZERO_RATE,
} from "./decimal-rate";
import {
  absIdr,
  addIdr,
  ceilIdrToStep,
  compareIdr,
  divideBigInt,
  formatIdrToString,
  formatNullableIdrToString,
  idrStringSchema,
  isMultipleOfStep,
  MAX_PG_BIGINT,
  MIN_PG_BIGINT,
  multiplyIdrByInt,
  nullableNonNegativeIdrStringSchema,
  parseIdrString,
  parseNonNegativeIdrString,
  parseNullableIdrString,
  parsePositiveIdrString,
  positiveIdrStringSchema,
  subtractIdr,
  sumIdr,
} from "./money-idr";

describe("MoneyIdr (BigInt Rupiah primitives)", () => {
  it("preserves lossless round-trip serialization across safe and >Number.MAX_SAFE_INTEGER values", () => {
    const samples: readonly bigint[] = [
      MIN_PG_BIGINT,
      -9_007_199_254_740_993n,
      -108_000n,
      -1n,
      0n,
      1n,
      1_000n,
      108_000n,
      100_000_000n,
      9_007_199_254_740_993n,
      MAX_PG_BIGINT,
    ];

    for (const value of samples) {
      const encoded = formatIdrToString(value);
      expect(parseIdrString(encoded)).toBe(value);
      expect(idrStringSchema.safeParse(encoded).success).toBe(true);
    }
  });

  it("preserves null as null and NEVER coerces missing values to 0", () => {
    expect(parseNullableIdrString(null)).toBeNull();
    expect(parseNullableIdrString(undefined)).toBeNull();
    expect(formatNullableIdrToString(null)).toBeNull();
    expect(nullableNonNegativeIdrStringSchema.parse(null)).toBeNull();
    expect(parseNullableIdrString("0")).toBe(0n);
    expect(formatNullableIdrToString(0n)).toBe("0");
  });

  it("rejects floats, scientific notation, leading zeros, whitespace, and out-of-range BIGINT", () => {
    const invalidInputs = [
      "",
      " ",
      "100.5",
      "100.0",
      "1e5",
      "0100",
      "-0",
      "+100",
      "100 000",
      "100,000",
      "Rp100000",
      "NaN",
      "Infinity",
      "9223372036854775808",
      "-9223372036854775809",
    ];

    for (const bad of invalidInputs) {
      expect(() => parseIdrString(bad)).toThrow(AppError);
      expect(idrStringSchema.safeParse(bad).success).toBe(false);
    }

    expect(() => parseNonNegativeIdrString("-1")).toThrow(AppError);
    expect(() => parsePositiveIdrString("0")).toThrow(AppError);
    expect(() => parsePositiveIdrString("-5000")).toThrow(AppError);
    expect(positiveIdrStringSchema.safeParse("0").success).toBe(false);
    expect(positiveIdrStringSchema.safeParse("108000").success).toBe(true);
  });

  it("satisfies algebraic properties: commutativity, associativity, identity, and subtraction inverse", () => {
    const triplets: readonly [bigint, bigint, bigint][] = [
      [0n, 1_000n, 2_500n],
      [75_000n, 12_500n, 33_000n],
      [9_007_199_254_740_993n, 1_000_000n, 500n],
      [-50_000n, 120_000n, -30_000n],
    ];

    for (const [a, b, c] of triplets) {
      expect(addIdr(a, b)).toBe(addIdr(b, a));
      expect(addIdr(addIdr(a, b), c)).toBe(addIdr(a, addIdr(b, c)));
      expect(addIdr(a, 0n)).toBe(a);
      expect(subtractIdr(addIdr(a, b), b)).toBe(a);
      expect(sumIdr([a, b, c])).toBe(a + b + c);
    }

    expect(multiplyIdrByInt(15_000n, 40n)).toBe(600_000n);
    expect(absIdr(-42_000n)).toBe(42_000n);
    expect(compareIdr(10n, 20n)).toBe(-1);
    expect(compareIdr(20n, 20n)).toBe(0);
    expect(compareIdr(30n, 20n)).toBe(1);
  });

  it("enforces exact BigInt division rounding modes and ceilIdrToStep invariants", () => {
    expect(divideBigInt(5n, 2n, "HALF_UP")).toBe(3n);
    expect(divideBigInt(4n, 2n, "HALF_UP")).toBe(2n);
    expect(divideBigInt(1n, 3n, "HALF_UP")).toBe(0n);
    expect(divideBigInt(2n, 3n, "HALF_UP")).toBe(1n);
    expect(divideBigInt(-5n, 2n, "HALF_UP")).toBe(-3n);
    expect(divideBigInt(5n, 2n, "CEIL")).toBe(3n);
    expect(divideBigInt(-5n, 2n, "CEIL")).toBe(-2n);
    expect(divideBigInt(5n, 2n, "FLOOR")).toBe(2n);
    expect(divideBigInt(-5n, 2n, "FLOOR")).toBe(-3n);
    expect(divideBigInt(5n, 2n, "TRUNC")).toBe(2n);
    expect(divideBigInt(-5n, 2n, "TRUNC")).toBe(-2n);
    expect(() => divideBigInt(10n, 0n)).toThrow(AppError);

    // BUSINESS_RULES.md §7.3: ceilStep(x, 1000) invariants
    const testPrices = [1n, 999n, 1_000n, 1_001n, 108_000n, 108_001n, 115_152n, 999_999n];
    for (const p of testPrices) {
      const rounded = ceilIdrToStep(p, 1_000n);
      expect(rounded >= p).toBe(true);
      expect(rounded - p < 1_000n).toBe(true);
      expect(isMultipleOfStep(rounded, 1_000n)).toBe(true);
      // Idempotence: f(f(x)) == f(x)
      expect(ceilIdrToStep(rounded, 1_000n)).toBe(rounded);
    }

    expect(ceilIdrToStep(108_000n)).toBe(108_000n);
    expect(ceilIdrToStep(108_001n)).toBe(109_000n);
    expect(() => ceilIdrToStep(108_000n, 0n)).toThrow(AppError);
  });
});

describe("DecimalRate (NUMERIC(9,6) fixed-point primitives)", () => {
  it("preserves exact parse/format round-trip and canonical decimal strings without floats", () => {
    const cases: readonly [string, bigint, string][] = [
      ["0", 0n, "0"],
      ["-0", 0n, "0"],
      ["-0.000000", 0n, "0"],
      ["0.15", 150_000n, "0.15"],
      ["0.125", 125_000n, "0.125"],
      ["0.000001", 1n, "0.000001"],
      ["-0.0525", -52_500n, "-0.0525"],
      ["1", 1_000_000n, "1"],
      ["999.999999", 999_999_999n, "999.999999"],
      ["-999.999999", -999_999_999n, "-999.999999"],
    ];

    for (const [raw, expectedScaled, canonical] of cases) {
      const parsed = parseDecimalRate(raw);
      expect(parsed.scaled).toBe(expectedScaled);
      const formatted = formatDecimalRate(parsed);
      expect(formatted).toBe(canonical);
      expect(parseDecimalRate(formatted).scaled).toBe(expectedScaled);
    }

    expect(formatDecimalRate(parseDecimalRate("0.15"), { minDecimals: 4 })).toBe("0.1500");
    expect(formatDecimalRate(parseDecimalRate("0.15"), { trimTrailingZeros: false })).toBe(
      "0.150000",
    );
  });

  it("preserves null as null and rejects invalid precision, scientific notation, and out-of-range rates", () => {
    expect(parseNullableDecimalRate(null)).toBeNull();
    expect(parseNullableDecimalRate(undefined)).toBeNull();
    expect(formatNullableDecimalRate(null)).toBeNull();

    const invalid = [
      "",
      "0.1234567", // >6 fractional digits
      "1000", // >3 integer digits (NUMERIC(9,6) overflow)
      "1000.0",
      "1e-2",
      "01.5",
      ".5",
      "1.",
      "NaN",
      " 0.15",
    ];
    for (const bad of invalid) {
      expect(() => parseDecimalRate(bad)).toThrow(AppError);
    }

    expect(() => parseNonNegativeDecimalRate("-0.01")).toThrow(AppError);
    expect(() => parseUnitIntervalDecimalRate("1")).toThrow(AppError);
    expect(() => parseUnitIntervalDecimalRate("1.000001")).toThrow(AppError);
    expect(unitIntervalDecimalRateStringSchema.safeParse("0.19").success).toBe(true);
    expect(unitIntervalDecimalRateStringSchema.safeParse("1").success).toBe(false);
    expect(unitIntervalDecimalRateStringSchema.safeParse("1e-2").success).toBe(false);
    expect(unitIntervalDecimalRateStringSchema.safeParse("not-a-number").success).toBe(false);
  });

  it("computes exact percentage conversion and financial primitives without IEEE-754 float drift", () => {
    // Classic JS float trap: 0.1 + 0.2 !== 0.3 in binary float, exact in fixed-point BigInt.
    const sum = addRates(parseDecimalRate("0.1"), parseDecimalRate("0.2"));
    expect(formatDecimalRate(sum)).toBe("0.3");
    expect(compareRates(sum, parseDecimalRate("0.3"))).toBe(0);

    // BUSINESS_RULES.md §6.3 + §7.3 exact example:
    // C = Rp76.000, r = 19% (0.19), m = 15% (0.15) => denom = 1 - 0.19 - 0.15 = 0.66
    // rawTarget = 76_000 / 0.66 = 115_151.5151... => CEIL = 115_152 => ceilStep(1000) = 116_000
    const cost = 76_000n;
    const feeRate = parsePercentStringToRate("19");
    const targetMargin = parsePercentStringToRate("15");
    expect(formatDecimalRate(feeRate)).toBe("0.19");
    expect(formatDecimalRate(targetMargin)).toBe("0.15");

    const denominator = subtractRates(subtractRates(ONE_RATE, feeRate), targetMargin);
    expect(formatDecimalRate(denominator)).toBe("0.66");

    const rawTarget = divideIdrByRate(cost, denominator, "CEIL");
    expect(rawTarget).toBe(115_152n);

    const targetPrice = ceilIdrToStep(rawTarget, 1_000n);
    expect(targetPrice).toBe(116_000n);

    // Recompute contribution & margin at targetPrice = Rp116.000:
    // fee = 116_000 * 0.19 = 22_040 => contribution = 116_000 - 22_040 - 76_000 = 17_960
    const feeAmount = multiplyIdrByRate(targetPrice, feeRate, "HALF_UP");
    expect(feeAmount).toBe(22_040n);
    const contribution = subtractIdr(subtractIdr(targetPrice, feeAmount), cost);
    expect(contribution).toBe(17_960n);

    const actualMargin = ratioFromIdr(contribution, targetPrice, "HALF_UP");
    // 17960 / 116000 = 0.154827586... => 0.154828
    expect(formatDecimalRate(actualMargin)).toBe("0.154828");
    expect(compareRates(actualMargin, targetMargin)).toBe(1);

    expect(() => divideIdrByRate(10_000n, ZERO_RATE)).toThrow(AppError);
    expect(() => ratioFromIdr(10_000n, 0n)).toThrow(AppError);
  });
});
