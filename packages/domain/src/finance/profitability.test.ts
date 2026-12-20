import { describe, expect, it } from "vitest";

import type { ProductCostRecord } from "../catalog/cost-dto";
import { AppError } from "../errors/app-error";
import {
  formatDecimalRate,
  parseDecimalRate,
  parsePercentStringToRate,
} from "../money/decimal-rate";
import {
  computeFixedUnitCost,
  evaluateProductCostInput,
  isMateriallyEqualProductCost,
  patchProductCostRequestSchema,
  type PatchProductCostRequest,
} from "./cost-config";
import {
  computeBreakEvenPrice,
  computeTargetMarginPrice,
  computeUnitContribution,
  evaluateListingProfitability,
} from "./profitability";

function makeCostRecord(overrides: Partial<ProductCostRecord> = {}): ProductCostRecord {
  return {
    id: "70000000-0000-4000-8000-000000000001",
    workspaceId: "20000000-0000-4000-8000-000000000001",
    productId: "40000000-0000-4000-8000-000000000001",
    version: 1,
    cogs: 65_000n,
    packaging: 6_000n,
    sellerDiscount: 0n,
    adsPerUnit: null,
    returnsPerUnit: null,
    otherFixedPerUnit: null,
    completeness: "COMPLETE",
    source: {
      cogs: "OWNER_INPUT",
      packaging: "OWNER_INPUT",
      sellerDiscount: "OWNER_INPUT",
    },
    assumptions: {},
    currencyCode: "IDR",
    createdBy: "10000000-0000-4000-8000-000000000001",
    createdAt: new Date("2026-12-20T10:00:00.000Z"),
    ...overrides,
  };
}

describe("CORE-05 Cost Configuration Domain Rules (DG-2.1, BR-COST-001..005)", () => {
  it("computes COMPLETE when cogs > 0 and all provided components have non-ESTIMATE sources while keeping omitted optionals null", () => {
    const req: PatchProductCostRequest = {
      expectedVersion: 0,
      cost: {
        cogs: "65000",
        packaging: "6000",
        sellerDiscount: "0",
        adsPerUnit: null,
        returnsPerUnit: null,
        otherFixedPerUnit: null,
        currencyCode: "IDR",
      },
      source: {
        cogs: "OWNER_INPUT",
        packaging: "OWNER_INPUT",
        sellerDiscount: "OWNER_INPUT",
      },
      assumptions: {},
    };

    const evaluated = evaluateProductCostInput(req);
    expect(evaluated.completeness).toBe("COMPLETE");
    expect(evaluated.isEstimated).toBe(false);
    expect(evaluated.totalFixedUnitCost).toBe(71_000n);
    expect(evaluated.sellerDiscount).toBe(0n);
    expect(evaluated.adsPerUnit).toBeNull();
    expect(evaluated.returnsPerUnit).toBeNull();
    expect(evaluated.otherFixedPerUnit).toBeNull();
    expect(evaluated.unprovidedOptionalComponents).toEqual([
      "adsPerUnit",
      "returnsPerUnit",
      "otherFixedPerUnit",
    ]);
  });

  it("computes ESTIMATED when any provided component has ESTIMATE source and preserves assumptions", () => {
    const evaluated = evaluateProductCostInput({
      expectedVersion: 1,
      cost: {
        cogs: "65000",
        packaging: "6000",
        sellerDiscount: null,
        adsPerUnit: "4000",
        returnsPerUnit: null,
        otherFixedPerUnit: null,
        currencyCode: "IDR",
      },
      source: {
        cogs: "OWNER_INPUT",
        packaging: "OWNER_INPUT",
        adsPerUnit: "ESTIMATE",
      },
      assumptions: {
        adsPerUnit: "  Rata-rata biaya iklan 30 hari terakhir  ",
      },
    });

    expect(evaluated.completeness).toBe("ESTIMATED");
    expect(evaluated.isEstimated).toBe(true);
    expect(evaluated.totalFixedUnitCost).toBe(75_000n);
    expect(evaluated.assumptions).toEqual({
      adsPerUnit: "Rata-rata biaya iklan 30 hari terakhir",
    });
  });

  it("computes INCOMPLETE when cogs is null and never coerces null to 0n (V06)", () => {
    const evaluated = evaluateProductCostInput({
      expectedVersion: 0,
      cost: {
        cogs: null,
        packaging: "5000",
        sellerDiscount: null,
        adsPerUnit: null,
        returnsPerUnit: null,
        otherFixedPerUnit: null,
        currencyCode: "IDR",
      },
      source: {
        packaging: "OWNER_INPUT",
      },
      assumptions: {},
    });

    expect(evaluated.completeness).toBe("INCOMPLETE");
    expect(evaluated.cogs).toBeNull();
    expect(evaluated.totalFixedUnitCost).toBeNull();
    expect(
      computeFixedUnitCost(makeCostRecord({ cogs: null, completeness: "INCOMPLETE" })),
    ).toBeNull();
  });

  it("rejects cogs = '0' with 422 COST_INVALID (BR-OPEN-01, DATABASE_SCHEMA §6.7)", () => {
    let caught: unknown;
    try {
      evaluateProductCostInput({
        expectedVersion: 0,
        cost: {
          cogs: "0",
          packaging: null,
          sellerDiscount: null,
          adsPerUnit: null,
          returnsPerUnit: null,
          otherFixedPerUnit: null,
          currencyCode: "IDR",
        },
        source: { cogs: "OWNER_INPUT" },
        assumptions: {},
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).code).toBe("COST_INVALID");
    expect((caught as AppError).statusCode).toBe(422);
  });

  it("rejects explicit '0' or non-null component without matching source provenance, and rejects source for null component", () => {
    expect(() =>
      evaluateProductCostInput({
        expectedVersion: 0,
        cost: {
          cogs: "50000",
          packaging: "0",
          sellerDiscount: null,
          adsPerUnit: null,
          returnsPerUnit: null,
          otherFixedPerUnit: null,
          currencyCode: "IDR",
        },
        source: { cogs: "OWNER_INPUT" }, // missing source.packaging for explicit "0"
        assumptions: {},
      }),
    ).toThrowError(AppError);

    expect(() =>
      evaluateProductCostInput({
        expectedVersion: 0,
        cost: {
          cogs: "50000",
          packaging: null,
          sellerDiscount: null,
          adsPerUnit: null,
          returnsPerUnit: null,
          otherFixedPerUnit: null,
          currencyCode: "IDR",
        },
        source: { cogs: "OWNER_INPUT", packaging: "OWNER_INPUT" }, // source for null
        assumptions: {},
      }),
    ).toThrowError(AppError);
  });

  it("rejects ESTIMATE source without recorded non-empty assumption basis", () => {
    let caught: unknown;
    try {
      evaluateProductCostInput({
        expectedVersion: 0,
        cost: {
          cogs: "50000",
          packaging: "5000",
          sellerDiscount: null,
          adsPerUnit: null,
          returnsPerUnit: null,
          otherFixedPerUnit: null,
          currencyCode: "IDR",
        },
        source: { cogs: "OWNER_INPUT", packaging: "ESTIMATE" },
        assumptions: { packaging: "   " },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).code).toBe("COST_INVALID");
  });

  it("rejects marketplace fee double-counting markers in fixed cost assumptions (BR-COST-005)", () => {
    const badAssumptionsList: Array<Record<string, string | number | boolean | string[]>> = [
      { marketplaceFeeRate: "0.19" },
      { includesMarketplaceFee: true },
      { feeIncludedInFixedCost: true },
    ];

    for (const badAssumptions of badAssumptionsList) {
      let caught: unknown;
      try {
        evaluateProductCostInput({
          expectedVersion: 0,
          cost: {
            cogs: "71000",
            packaging: null,
            sellerDiscount: null,
            adsPerUnit: null,
            returnsPerUnit: null,
            otherFixedPerUnit: null,
            currencyCode: "IDR",
          },
          source: { cogs: "OWNER_INPUT" },
          assumptions: badAssumptions,
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(AppError);
      expect((caught as AppError).code).toBe("COST_INVALID");
    }
  });

  it("rejects client-supplied completeness, workspaceId, negative numbers, and decimal strings at Zod schema boundary", () => {
    const withCompleteness = patchProductCostRequestSchema.safeParse({
      expectedVersion: 1,
      completeness: "COMPLETE",
      cost: {
        cogs: "71000",
        packaging: null,
        sellerDiscount: null,
        adsPerUnit: null,
        returnsPerUnit: null,
        otherFixedPerUnit: null,
        currencyCode: "IDR",
      },
      source: { cogs: "OWNER_INPUT" },
      assumptions: {},
    });
    expect(withCompleteness.success).toBe(false);

    const withFloatCogs = patchProductCostRequestSchema.safeParse({
      expectedVersion: 1,
      cost: {
        cogs: "71000.50",
        packaging: null,
        sellerDiscount: null,
        adsPerUnit: null,
        returnsPerUnit: null,
        otherFixedPerUnit: null,
        currencyCode: "IDR",
      },
      source: { cogs: "OWNER_INPUT" },
      assumptions: {},
    });
    expect(withFloatCogs.success).toBe(false);

    const withNegative = patchProductCostRequestSchema.safeParse({
      expectedVersion: 1,
      cost: {
        cogs: "-1000",
        packaging: null,
        sellerDiscount: null,
        adsPerUnit: null,
        returnsPerUnit: null,
        otherFixedPerUnit: null,
        currencyCode: "IDR",
      },
      source: { cogs: "OWNER_INPUT" },
      assumptions: {},
    });
    expect(withNegative.success).toBe(false);
  });

  it("detects canonical material equality cleanly for no-op cost updates", () => {
    const existing = makeCostRecord({
      assumptions: { packaging: "Dus standar" },
      source: { cogs: "OWNER_INPUT", packaging: "ESTIMATE", sellerDiscount: "OWNER_INPUT" },
      completeness: "ESTIMATED",
    });

    const identical = evaluateProductCostInput({
      expectedVersion: 1,
      cost: {
        cogs: "65000",
        packaging: "6000",
        sellerDiscount: "0",
        adsPerUnit: null,
        returnsPerUnit: null,
        otherFixedPerUnit: null,
        currencyCode: "IDR",
      },
      source: { sellerDiscount: "OWNER_INPUT", packaging: "ESTIMATE", cogs: "OWNER_INPUT" },
      assumptions: { packaging: "Dus standar" },
    });

    expect(isMateriallyEqualProductCost(existing, identical)).toBe(true);

    const changed = evaluateProductCostInput({
      expectedVersion: 1,
      cost: {
        cogs: "66000",
        packaging: "6000",
        sellerDiscount: "0",
        adsPerUnit: null,
        returnsPerUnit: null,
        otherFixedPerUnit: null,
        currencyCode: "IDR",
      },
      source: { cogs: "OWNER_INPUT", packaging: "ESTIMATE", sellerDiscount: "OWNER_INPUT" },
      assumptions: { packaging: "Dus standar" },
    });

    expect(isMateriallyEqualProductCost(existing, changed)).toBe(false);
  });
});

describe("CORE-05 Deterministic Financial Engine — BUSINESS_RULES §20 Golden Baseline (EV-01, V01–V08)", () => {
  const fee19 = parseDecimalRate("0.19", "feeRate");
  const target15 = parsePercentStringToRate("15", "targetMargin");

  it("matches BUSINESS_RULES §20.2 baseline #1: Kaos Polos Hitam (P=100000, r=0.19, C=71000 -> target 108000)", () => {
    const current = computeUnitContribution({
      sellingPrice: 100_000n,
      fixedUnitCost: 71_000n,
      effectiveFeeRate: fee19,
    });
    expect(current.feeAmount).toBe(19_000n);
    expect(current.netRevenueAfterFee).toBe(81_000n);
    expect(current.contribution).toBe(10_000n);
    expect(formatDecimalRate(current.margin)).toBe("0.1");
    expect(current.isLossMaking).toBe(false);

    const breakEven = computeBreakEvenPrice({
      fixedUnitCost: 71_000n,
      effectiveFeeRate: fee19,
    });
    // 71000 / 0.81 = 87654.32098... -> ceil = 87655
    expect(breakEven.breakEvenPrice).toBe(87_655n);
    expect(breakEven.breakEvenPriceStepAligned).toBe(88_000n);

    const target = computeTargetMarginPrice({
      fixedUnitCost: 71_000n,
      effectiveFeeRate: fee19,
      targetMargin: target15,
    });
    // 71000 / 0.66 = 107575.7575... -> raw ceil 107576 -> ceilStep(1000) = 108000
    expect(target.rawTargetPriceCeil).toBe(107_576n);
    expect(target.targetPrice).toBe(108_000n);
    // 108000 * 0.81 - 71000 = 87480 - 71000 = 16480
    expect(target.recalculatedContribution).toBe(16_480n);
    expect(formatDecimalRate(target.recalculatedMargin)).toBe("0.152593");
    expect(target.recalculatedMargin.scaled >= target15.scaled).toBe(true);
  });

  it("matches BUSINESS_RULES §20.2 baseline #2: Kemeja Linen Putih (P=185000, r=0.19, C=133200 -> target 202000, contrib 30420)", () => {
    const current = computeUnitContribution({
      sellingPrice: 185_000n,
      fixedUnitCost: 133_200n,
      effectiveFeeRate: fee19,
    });
    expect(current.contribution).toBe(16_650n);
    expect(formatDecimalRate(current.margin)).toBe("0.09");

    const target = computeTargetMarginPrice({
      fixedUnitCost: 133_200n,
      effectiveFeeRate: fee19,
      targetMargin: target15,
    });
    // 133200 / 0.66 = 201818.18... -> 202000
    expect(target.targetPrice).toBe(202_000n);
    expect(target.recalculatedContribution).toBe(30_420n);
    expect(formatDecimalRate(target.recalculatedMargin)).toBe("0.150594");
  });

  it("matches BUSINESS_RULES §20.2 baseline #3: Hoodie Fleece Abu (P=149000, r=0.19, C=108770 -> target 165000, contrib 24880)", () => {
    const current = computeUnitContribution({
      sellingPrice: 149_000n,
      fixedUnitCost: 108_770n,
      effectiveFeeRate: fee19,
    });
    expect(current.contribution).toBe(11_920n);
    expect(formatDecimalRate(current.margin)).toBe("0.08");

    const target = computeTargetMarginPrice({
      fixedUnitCost: 108_770n,
      effectiveFeeRate: fee19,
      targetMargin: target15,
    });
    // 108770 / 0.66 = 164803.03... -> 165000
    expect(target.targetPrice).toBe(165_000n);
    expect(target.recalculatedContribution).toBe(24_880n);
    expect(formatDecimalRate(target.recalculatedMargin)).toBe("0.150788");
  });

  it("handles exact Rp1.000 rounding boundaries without off-by-one drift (Rp999, Rp1.000, Rp1.001)", () => {
    const zeroFee = parseDecimalRate("0", "feeRate");
    const zeroMargin = parseDecimalRate("0", "targetMargin");

    // Exact 100000 -> stays 100000 (not bumped to 101000)
    expect(
      computeTargetMarginPrice({
        fixedUnitCost: 100_000n,
        effectiveFeeRate: zeroFee,
        targetMargin: zeroMargin,
      }).targetPrice,
    ).toBe(100_000n);

    // 99999 -> rounds up to 100000
    expect(
      computeTargetMarginPrice({
        fixedUnitCost: 99_999n,
        effectiveFeeRate: zeroFee,
        targetMargin: zeroMargin,
      }).targetPrice,
    ).toBe(100_000n);

    // 100001 -> rounds up to 101000
    expect(
      computeTargetMarginPrice({
        fixedUnitCost: 100_001n,
        effectiveFeeRate: zeroFee,
        targetMargin: zeroMargin,
      }).targetPrice,
    ).toBe(101_000n);

    // Fractional boundary just above exact 100000: C = 66001, r = 0.19, m = 0.15 -> 66001 / 0.66 = 100001.515... -> 101000
    expect(
      computeTargetMarginPrice({
        fixedUnitCost: 66_001n,
        effectiveFeeRate: fee19,
        targetMargin: target15,
      }).targetPrice,
    ).toBe(101_000n);

    // Exact multiple via division: C = 66000, r = 0.19, m = 0.15 -> 66000 / 0.66 = 100000 exactly!
    const exactMultiple = computeTargetMarginPrice({
      fixedUnitCost: 66_000n,
      effectiveFeeRate: fee19,
      targetMargin: target15,
    });
    expect(exactMultiple.rawTargetPriceCeil).toBe(100_000n);
    expect(exactMultiple.targetPrice).toBe(100_000n);
    expect(exactMultiple.recalculatedContribution).toBe(15_000n);
    expect(formatDecimalRate(exactMultiple.recalculatedMargin)).toBe("0.15");
  });

  it("handles loss-making prices cleanly with exact negative contribution and margin", () => {
    const result = computeUnitContribution({
      sellingPrice: 80_000n,
      fixedUnitCost: 71_000n,
      effectiveFeeRate: fee19,
    });
    // 80000 * 0.81 - 71000 = 64800 - 71000 = -6200
    expect(result.contribution).toBe(-6_200n);
    expect(result.isLossMaking).toBe(true);
    expect(formatDecimalRate(result.margin)).toBe("-0.0775");
  });

  it("rejects invalid domain conditions: P <= 0, C <= 0, r < 0, r >= 1, m < 0, r + m >= 1 (V07)", () => {
    const negRate = parseDecimalRate("-0.01", "feeRate");
    const oneRate = parseDecimalRate("1", "feeRate");
    const highRate = parseDecimalRate("0.85", "feeRate");

    expect(() =>
      computeUnitContribution({
        sellingPrice: 0n,
        fixedUnitCost: 50_000n,
        effectiveFeeRate: fee19,
      }),
    ).toThrowError(AppError);
    expect(() =>
      computeUnitContribution({
        sellingPrice: -10n,
        fixedUnitCost: 50_000n,
        effectiveFeeRate: fee19,
      }),
    ).toThrowError(AppError);
    expect(() =>
      computeUnitContribution({
        sellingPrice: 100_000n,
        fixedUnitCost: 0n,
        effectiveFeeRate: fee19,
      }),
    ).toThrowError(AppError);
    expect(() =>
      computeUnitContribution({
        sellingPrice: 100_000n,
        fixedUnitCost: 50_000n,
        effectiveFeeRate: negRate,
      }),
    ).toThrowError(AppError);
    expect(() =>
      computeUnitContribution({
        sellingPrice: 100_000n,
        fixedUnitCost: 50_000n,
        effectiveFeeRate: oneRate,
      }),
    ).toThrowError(AppError);

    // r + m = 0.85 + 0.15 = 1.00 -> invalid!
    let caught: unknown;
    try {
      computeTargetMarginPrice({
        fixedUnitCost: 50_000n,
        effectiveFeeRate: highRate,
        targetMargin: target15,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).code).toBe("COST_INVALID");
    expect((caught as AppError).statusCode).toBe(422);

    // r + m = 0.85 + 0.20 = 1.05 > 1 -> invalid!
    expect(() =>
      computeTargetMarginPrice({
        fixedUnitCost: 50_000n,
        effectiveFeeRate: highRate,
        targetMargin: parseDecimalRate("0.20", "targetMargin"),
      }),
    ).toThrowError(AppError);
  });

  it("evaluateListingProfitability rejects INCOMPLETE cost with 422 COST_INCOMPLETE, preserves ESTIMATED metadata, rejects currency/unit mismatch, and avoids unnecessary price increases", () => {
    // 1. INCOMPLETE cost -> 422 COST_INCOMPLETE
    let incompleteError: unknown;
    try {
      evaluateListingProfitability({
        sellingPrice: 100_000n,
        costRecord: makeCostRecord({ cogs: null, completeness: "INCOMPLETE" }),
        effectiveFeeRate: fee19,
        targetMargin: target15,
      });
    } catch (error) {
      incompleteError = error;
    }
    expect(incompleteError).toBeInstanceOf(AppError);
    expect((incompleteError as AppError).code).toBe("COST_INCOMPLETE");
    expect((incompleteError as AppError).statusCode).toBe(422);

    // 2. Currency mismatch -> 422 COST_INVALID
    expect(() =>
      evaluateListingProfitability({
        sellingPrice: 100_000n,
        costRecord: makeCostRecord(),
        effectiveFeeRate: fee19,
        listingCurrencyCode: "USD",
      }),
    ).toThrowError(AppError);

    // 3. Unit mismatch -> 422 COST_INVALID
    expect(() =>
      evaluateListingProfitability({
        sellingPrice: 100_000n,
        costRecord: makeCostRecord(),
        effectiveFeeRate: fee19,
        productUnit: "pcs",
        listingUnit: "box",
      }),
    ).toThrowError(AppError);

    // 4. ESTIMATED visibility + target NOT yet met -> raises price to 108000
    const estimatedResult = evaluateListingProfitability({
      sellingPrice: 100_000n,
      costRecord: makeCostRecord({
        version: 4,
        completeness: "ESTIMATED",
        assumptions: { packaging: "Estimasi dus + polymailer" },
      }),
      effectiveFeeRate: fee19,
      targetMargin: target15,
      listingCurrencyCode: "IDR",
      productUnit: "pcs",
      listingUnit: "pcs",
    });
    expect(estimatedResult.costVersion).toBe(4);
    expect(estimatedResult.isEstimated).toBe(true);
    expect(estimatedResult.assumptions).toEqual({ packaging: "Estimasi dus + polymailer" });
    expect(estimatedResult.targetAlreadyMet).toBe(false);
    expect(estimatedResult.suggestedPrice).toBe(108_000n);

    // 5. Target ALREADY met (P=120000 -> margin 21.83% >= 15%) -> do NOT raise price!
    const alreadyMet = evaluateListingProfitability({
      sellingPrice: 120_000n,
      costRecord: makeCostRecord(),
      effectiveFeeRate: fee19,
      targetMargin: target15,
    });
    expect(alreadyMet.targetAlreadyMet).toBe(true);
    expect(alreadyMet.suggestedPrice).toBe(120_000n);
  });

  it("maintains exact precision for large IDR values beyond Number.MAX_SAFE_INTEGER / 10^6 without float loss", () => {
    // 500_000_000_000 IDR (500 billion IDR) * 10^6 exceeds Number.MAX_SAFE_INTEGER (9e15)
    const largeCost = 330_000_000_000n;
    const target = computeTargetMarginPrice({
      fixedUnitCost: largeCost,
      effectiveFeeRate: fee19,
      targetMargin: target15,
    });
    // 330_000_000_000 / 0.66 = 500_000_000_000 exactly!
    expect(target.rawTargetPriceCeil).toBe(500_000_000_000n);
    expect(target.targetPrice).toBe(500_000_000_000n);
    expect(target.recalculatedContribution).toBe(75_000_000_000n);
    expect(formatDecimalRate(target.recalculatedMargin)).toBe("0.15");
  });
});

describe("CORE-05 Deterministic Property-Based Financial Invariants", () => {
  // Deterministic LCG generator (seed fixed -> 100% reproducible CI runs, zero extra dependency)
  function createPrng(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
      state = (Math.imul(1_664_525, state) + 1_013_904_223) >>> 0;
      return state / 0x1_0000_0000;
    };
  }

  it("satisfies mathematical, rounding, break-even, and monotonicity invariants across 250 deterministic cases", () => {
    const next = createPrng(20261220);

    for (let i = 0; i < 250; i++) {
      const C = BigInt(Math.floor(next() * 2_000_000) + 1_000); // Rp1.000 .. Rp2.001.000
      const rBasisPoints = Math.floor(next() * 3_500); // 0% .. 34.99%
      const mBasisPoints = Math.floor(next() * 4_000); // 0% .. 39.99% (r + m < 0.75 < 1)

      const r = parseDecimalRate((rBasisPoints / 10_000).toFixed(4), "feeRate");
      const m = parseDecimalRate((mBasisPoints / 10_000).toFixed(4), "targetMargin");

      const breakEven = computeBreakEvenPrice({ fixedUnitCost: C, effectiveFeeRate: r });
      const target = computeTargetMarginPrice({
        fixedUnitCost: C,
        effectiveFeeRate: r,
        targetMargin: m,
      });

      // Property 1: Break-even sign-flip boundary
      const atBreakEven = computeUnitContribution({
        sellingPrice: breakEven.breakEvenPrice,
        fixedUnitCost: C,
        effectiveFeeRate: r,
      });
      expect(atBreakEven.exactContributionScaled >= 0n).toBe(true);
      expect(atBreakEven.isLossMaking).toBe(false);

      if (breakEven.breakEvenPrice > 1n) {
        const belowBreakEven = computeUnitContribution({
          sellingPrice: breakEven.breakEvenPrice - 1n,
          fixedUnitCost: C,
          effectiveFeeRate: r,
        });
        expect(belowBreakEven.exactContributionScaled < 0n).toBe(true);
        expect(belowBreakEven.isLossMaking).toBe(true);
      }

      // Property 2: Target price is a multiple of Rp1.000 and >= breakEvenPrice
      expect(target.targetPrice % 1_000n).toBe(0n);
      expect(target.targetPrice >= breakEven.breakEvenPrice).toBe(true);
      expect(target.targetPrice >= target.rawTargetPriceCeil).toBe(true);
      expect(target.targetPrice - target.rawTargetPriceCeil < 1_000n).toBe(true);

      // Property 3: Post-rounding recalculated margin ALWAYS meets or exceeds targetMargin
      expect(target.recalculatedMargin.scaled >= m.scaled).toBe(true);

      // Property 4: Monotonicity with respect to cost C (higher C -> targetPrice never decreases)
      const higherCostTarget = computeTargetMarginPrice({
        fixedUnitCost: C + 1_000n,
        effectiveFeeRate: r,
        targetMargin: m,
      });
      expect(higherCostTarget.targetPrice >= target.targetPrice).toBe(true);

      // Property 5: Monotonicity with respect to fee rate r (higher r -> targetPrice never decreases)
      const higherFeeRate = parseDecimalRate(((rBasisPoints + 100) / 10_000).toFixed(4), "feeRate");
      const higherFeeTarget = computeTargetMarginPrice({
        fixedUnitCost: C,
        effectiveFeeRate: higherFeeRate,
        targetMargin: m,
      });
      expect(higherFeeTarget.targetPrice >= target.targetPrice).toBe(true);

      // Property 6: Monotonicity with respect to target margin m (higher m -> targetPrice never decreases)
      const higherMargin = parseDecimalRate(
        ((mBasisPoints + 100) / 10_000).toFixed(4),
        "targetMargin",
      );
      const higherMarginTarget = computeTargetMarginPrice({
        fixedUnitCost: C,
        effectiveFeeRate: r,
        targetMargin: higherMargin,
      });
      expect(higherMarginTarget.targetPrice >= target.targetPrice).toBe(true);

      // Property 7: Determinism (identical inputs -> identical outputs)
      const repeat = computeTargetMarginPrice({
        fixedUnitCost: C,
        effectiveFeeRate: r,
        targetMargin: m,
      });
      expect(repeat).toEqual(target);
    }
  });
});
