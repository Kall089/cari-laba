import { describe, expect, it } from "vitest";

import type { ProductCostRecord } from "../catalog/cost-dto";
import { AppError } from "../errors/app-error";
import {
  DECIMAL_RATE_ONE_SCALED,
  DECIMAL_RATE_SCALE,
  formatDecimalRate,
  parseDecimalRate,
  parseUnitIntervalDecimalRate,
} from "../money/decimal-rate";
import {
  ceilIdrToStep,
  divideBigInt,
  formatIdrToString,
  parseIdrString,
  parsePositiveIdrString,
} from "../money/money-idr";
import { assertApprovedPriceGuardrailsOnSnapshot } from "../executions/approval-execution-contracts";
import { evaluateRecommendationStaleness } from "../recommendations/pricing-guardrails";
import {
  computeFixedUnitCost,
  evaluateProductCostInput,
  type PatchProductCostRequest,
} from "./cost-config";
import { resolveAuthoritativeConnectionFeeRate } from "./fee-ownership";
import {
  computeBreakEvenPrice,
  computeTargetMarginPrice,
  computeUnitContribution,
  computeWeightedAggregateMargin,
  evaluateListingProfitability,
  isMarginAtOrBelowThreshold,
  isMarginBelowThreshold,
} from "./profitability";
import { assertProposalItemsSnapshotsCurrent } from "./proposal-snapshot-guard";

const WS_A = "20000000-0000-4000-8000-000000000001";
const WS_B = "20000000-0000-4000-8000-000000000002";
const USER_A = "10000000-0000-4000-8000-000000000001";
const PROD_1 = "40000000-0000-4000-8000-000000000001";
const CONN_A = "30000000-0000-4000-8000-000000000001";
const LISTING_1 = "50000000-0000-4000-8000-000000000001";
const REC_1 = "60000000-0000-4000-8000-000000000001";

function makeCost(overrides: Partial<ProductCostRecord> = {}): ProductCostRecord {
  return {
    id: "70000000-0000-4000-8000-000000000001",
    workspaceId: WS_A,
    productId: PROD_1,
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
    createdBy: USER_A,
    createdAt: new Date("2026-12-20T10:00:00.000Z"),
    ...overrides,
  };
}

function expectAppErrorCode(fn: () => unknown, code: AppError["code"]): AppError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    const appError = error as AppError;
    expect(appError.code).toBe(code);
    return appError;
  }
  throw new Error(`Expected AppError(${code}) to be thrown.`);
}

describe("Phase B — Deterministic Financial Regression Vectors (MVP_CORE_MAXIMIZATION §4.9)", () => {
  describe("1. Council Fix baseline fixtures & deterministic repeatability", () => {
    it("reproduces exact Council Fix numbers across Kaos Polos Hitam, Kemeja Linen Putih, and Hoodie Fleece Abu", () => {
      const fixtures = [
        {
          name: "Kaos Polos Hitam (Sim A)",
          price: 100_000n,
          cost: makeCost({ cogs: 65_000n, packaging: 6_000n, sellerDiscount: 0n }),
          feeRate: parseDecimalRate("0.19", "r"),
          targetMargin: parseDecimalRate("0.15", "m"),
          expectedContribution: 10_000n,
          expectedMargin: "0.1",
          expectedBreakEven: 87_655n,
          expectedRawTargetCeil: 107_576n,
          expectedTargetPrice: 108_000n,
          expectedRecalcContribution: 16_480n,
          expectedRecalcMargin: "0.152593",
        },
        {
          name: "Kemeja Linen Putih (Sim A)",
          price: 180_000n,
          cost: makeCost({ cogs: 120_000n, packaging: 8_000n, sellerDiscount: 5_000n }),
          feeRate: parseDecimalRate("0.19", "r"),
          targetMargin: parseDecimalRate("0.15", "m"),
          expectedContribution: 12_800n,
          expectedMargin: "0.071111",
          expectedBreakEven: 164_198n,
          expectedRawTargetCeil: 201_516n,
          expectedTargetPrice: 202_000n,
          expectedRecalcContribution: 30_620n,
          expectedRecalcMargin: "0.151584",
        },
        {
          name: "Hoodie Fleece Abu (Sim B)",
          price: 210_000n,
          cost: makeCost({ cogs: 150_000n, packaging: 10_000n, sellerDiscount: 0n }),
          feeRate: parseDecimalRate("0.12", "r"),
          targetMargin: parseDecimalRate("0.15", "m"),
          expectedContribution: 24_800n,
          expectedMargin: "0.118095",
          expectedBreakEven: 181_819n,
          expectedRawTargetCeil: 219_179n,
          expectedTargetPrice: 220_000n,
          expectedRecalcContribution: 33_600n,
          expectedRecalcMargin: "0.152727",
        },
      ] as const;

      for (const f of fixtures) {
        const first = evaluateListingProfitability({
          sellingPrice: f.price,
          costRecord: f.cost,
          effectiveFeeRate: f.feeRate,
          targetMargin: f.targetMargin,
          listingCurrencyCode: "IDR",
          productUnit: "pcs",
          listingUnit: "pcs",
        });

        // Deterministic repeatability on identical snapshot
        const second = evaluateListingProfitability({
          sellingPrice: f.price,
          costRecord: f.cost,
          effectiveFeeRate: f.feeRate,
          targetMargin: f.targetMargin,
          listingCurrencyCode: "IDR",
          productUnit: "pcs",
          listingUnit: "pcs",
        });

        expect(first).toEqual(second);
        expect(first.current.contribution).toBe(f.expectedContribution);
        expect(formatDecimalRate(first.current.margin)).toBe(f.expectedMargin);
        expect(first.breakEven.breakEvenPrice).toBe(f.expectedBreakEven);
        expect(first.target?.rawTargetPriceCeil).toBe(f.expectedRawTargetCeil);
        expect(first.target?.targetPrice).toBe(f.expectedTargetPrice);
        expect(first.target?.recalculatedContribution).toBe(f.expectedRecalcContribution);
        expect(formatDecimalRate(first.target!.recalculatedMargin)).toBe(f.expectedRecalcMargin);
        expect(first.targetAlreadyMet).toBe(false);
        expect(first.suggestedPrice).toBe(f.expectedTargetPrice);
      }
    });
  });

  describe("2. Zero, negative, missing, and invalid price / cost / fee vectors", () => {
    it("rejects zero, negative, fractional, and whitespace price strings", () => {
      expectAppErrorCode(() => parsePositiveIdrString("0", "price"), "VALIDATION_ERROR");
      expectAppErrorCode(() => parsePositiveIdrString("-1000", "price"), "VALIDATION_ERROR");
      expectAppErrorCode(() => parsePositiveIdrString("100000.5", "price"), "VALIDATION_ERROR");
      expectAppErrorCode(() => parsePositiveIdrString(" 100000 ", "price"), "VALIDATION_ERROR");
      expectAppErrorCode(() => parseIdrString("1e5", "price"), "VALIDATION_ERROR");

      expectAppErrorCode(
        () =>
          computeUnitContribution({
            sellingPrice: 0n,
            fixedUnitCost: 50_000n,
            effectiveFeeRate: parseDecimalRate("0.1", "r"),
          }),
        "COST_INVALID",
      );
      expectAppErrorCode(
        () =>
          computeUnitContribution({
            sellingPrice: -5_000n,
            fixedUnitCost: 50_000n,
            effectiveFeeRate: parseDecimalRate("0.1", "r"),
          }),
        "COST_INVALID",
      );
    });

    it("rejects cogs=0, negative cost components, missing source for explicit zero, and fabricated source for null", () => {
      const zeroCogs: PatchProductCostRequest = {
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
      };
      expectAppErrorCode(() => evaluateProductCostInput(zeroCogs), "COST_INVALID");

      const explicitZeroWithoutSource: PatchProductCostRequest = {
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
        source: { cogs: "OWNER_INPUT" },
        assumptions: {},
      };
      expectAppErrorCode(() => evaluateProductCostInput(explicitZeroWithoutSource), "COST_INVALID");

      const nullWithSource: PatchProductCostRequest = {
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
        source: { cogs: "OWNER_INPUT", packaging: "OWNER_INPUT" },
        assumptions: {},
      };
      expectAppErrorCode(() => evaluateProductCostInput(nullWithSource), "COST_INVALID");

      expectAppErrorCode(
        () =>
          computeUnitContribution({
            sellingPrice: 100_000n,
            fixedUnitCost: 0n,
            effectiveFeeRate: parseDecimalRate("0.1", "r"),
          }),
        "COST_INVALID",
      );

      // REV-07: COMPLETE/ESTIMATED record with cogs <= 0n must fail as COST_INVALID, never COST_INCOMPLETE
      expectAppErrorCode(
        () => computeFixedUnitCost(makeCost({ completeness: "COMPLETE", cogs: 0n })),
        "COST_INVALID",
      );
      expectAppErrorCode(
        () => computeFixedUnitCost(makeCost({ completeness: "ESTIMATED", cogs: -5_000n })),
        "COST_INVALID",
      );
      expect(computeFixedUnitCost(makeCost({ completeness: "INCOMPLETE", cogs: null }))).toBeNull();
      expectAppErrorCode(
        () =>
          evaluateListingProfitability({
            sellingPrice: 100_000n,
            costRecord: makeCost({ completeness: "COMPLETE", cogs: 0n }),
            effectiveFeeRate: parseDecimalRate("0.1", "r"),
          }),
        "COST_INVALID",
      );

      // OBS-04: assertApprovedPriceGuardrailsOnSnapshot fails closed on expectedPrice <= 0n
      expectAppErrorCode(
        () =>
          assertApprovedPriceGuardrailsOnSnapshot({
            expectedPrice: 0n,
            targetPrice: 100_000n,
            fixedUnitCost: 70_000n,
            effectiveFeeRate: parseDecimalRate("0.1", "r"),
            currencyCode: "IDR",
            inputProvenance: { source: "OWNER_FORM" },
          }),
        "COST_INVALID",
      );
    });

    it("allows zero fee rate (r=0) and rejects missing (null), negative, >= 1, and cross-workspace fee rates", () => {
      const zeroFee = resolveAuthoritativeConnectionFeeRate(
        { id: CONN_A, workspaceId: WS_A, feeRate: parseDecimalRate("0", "r") },
        WS_A,
      );
      expect(zeroFee.scaled).toBe(0n);

      const zeroFeeEval = computeUnitContribution({
        sellingPrice: 100_000n,
        fixedUnitCost: 70_000n,
        effectiveFeeRate: zeroFee,
      });
      expect(zeroFeeEval.feeAmount).toBe(0n);
      expect(zeroFeeEval.contribution).toBe(30_000n);
      expect(formatDecimalRate(zeroFeeEval.margin)).toBe("0.3");

      // Missing fee -> COST_INCOMPLETE
      expectAppErrorCode(
        () =>
          resolveAuthoritativeConnectionFeeRate(
            { id: CONN_A, workspaceId: WS_A, feeRate: null },
            WS_A,
          ),
        "COST_INCOMPLETE",
      );

      // Wrong workspace -> 404 NOT_FOUND (ADR-002 tenant isolation)
      expectAppErrorCode(
        () =>
          resolveAuthoritativeConnectionFeeRate(
            { id: CONN_A, workspaceId: WS_B, feeRate: parseDecimalRate("0.1", "r") },
            WS_A,
          ),
        "NOT_FOUND",
      );

      // Negative & >= 1 fee rates -> COST_INVALID
      expectAppErrorCode(
        () =>
          resolveAuthoritativeConnectionFeeRate(
            { id: CONN_A, workspaceId: WS_A, feeRate: parseDecimalRate("-0.01", "r") },
            WS_A,
          ),
        "COST_INVALID",
      );
      expectAppErrorCode(
        () =>
          resolveAuthoritativeConnectionFeeRate(
            { id: CONN_A, workspaceId: WS_A, feeRate: parseDecimalRate("1", "r") },
            WS_A,
          ),
        "COST_INVALID",
      );
      expectAppErrorCode(
        () => parseUnitIntervalDecimalRate("1.000001", "feeRate"),
        "VALIDATION_ERROR",
      );
    });
  });

  describe("3. Fee double-counting prevention across camelCase, snake_case, kebab-case, and dotted keys (Finding B-1)", () => {
    it.each([
      ["feeRate", "0.19"],
      ["fee_rate", "0.19"],
      ["fee-rate", "0.19"],
      ["fee.rate", "0.19"],
      ["marketplace_fee_rate", "0.19"],
      ["marketplace-fee-rate", "0.19"],
      ["commission_rate", "0.12"],
      ["provider_fee_rate", "0.15"],
      ["admin_fee_rate", "0.05"],
      ["platform_fee_rate", "0.08"],
    ])("rejects proportional fee assumption key %s=%s with COST_INVALID", (key, val) => {
      expectAppErrorCode(
        () =>
          evaluateProductCostInput({
            expectedVersion: 1,
            cost: {
              cogs: "65000",
              packaging: "6000",
              sellerDiscount: null,
              adsPerUnit: null,
              returnsPerUnit: null,
              otherFixedPerUnit: null,
              currencyCode: "IDR",
            },
            source: { cogs: "OWNER_INPUT", packaging: "OWNER_INPUT" },
            assumptions: { [key]: val },
          }),
        "COST_INVALID",
      );
    });

    it.each([
      "includesMarketplaceFee",
      "includes_marketplace_fee",
      "includes-marketplace-fee",
      "fee_included_in_fixed_cost",
      "includes_commission_rate",
      "double_count_marketplace_fee",
    ])("rejects boolean fee double-count flag %s=true while allowing explicit false", (key) => {
      expectAppErrorCode(
        () =>
          evaluateProductCostInput({
            expectedVersion: 1,
            cost: {
              cogs: "65000",
              packaging: "6000",
              sellerDiscount: null,
              adsPerUnit: null,
              returnsPerUnit: null,
              otherFixedPerUnit: null,
              currencyCode: "IDR",
            },
            source: { cogs: "OWNER_INPUT", packaging: "OWNER_INPUT" },
            assumptions: { [key]: true },
          }),
        "COST_INVALID",
      );

      const allowedFalse = evaluateProductCostInput({
        expectedVersion: 1,
        cost: {
          cogs: "65000",
          packaging: "6000",
          sellerDiscount: null,
          adsPerUnit: null,
          returnsPerUnit: null,
          otherFixedPerUnit: null,
          currencyCode: "IDR",
        },
        source: { cogs: "OWNER_INPUT", packaging: "OWNER_INPUT" },
        assumptions: { [key]: false },
      });
      expect(allowedFalse.completeness).toBe("COMPLETE");
    });
  });

  describe("4. ESTIMATED vs INCOMPLETE cost completeness & version staleness / approval guard", () => {
    it("rejects INCOMPLETE cost and preserves ESTIMATED provenance + assumptions", () => {
      expectAppErrorCode(
        () =>
          evaluateListingProfitability({
            sellingPrice: 100_000n,
            costRecord: makeCost({ cogs: null, completeness: "INCOMPLETE", source: {} }),
            effectiveFeeRate: parseDecimalRate("0.19", "r"),
          }),
        "COST_INCOMPLETE",
      );

      const estimated = evaluateListingProfitability({
        sellingPrice: 100_000n,
        costRecord: makeCost({
          completeness: "ESTIMATED",
          adsPerUnit: 4_000n,
          source: {
            cogs: "OWNER_INPUT",
            packaging: "OWNER_INPUT",
            sellerDiscount: "OWNER_INPUT",
            adsPerUnit: "ESTIMATE",
          },
          assumptions: { adsPerUnit: "Rata-rata ROAS 30 hari terakhir" },
        }),
        effectiveFeeRate: parseDecimalRate("0.19", "r"),
      });
      expect(estimated.isEstimated).toBe(true);
      expect(estimated.costCompleteness).toBe("ESTIMATED");
      expect(estimated.fixedUnitCost).toBe(75_000n);
      expect(estimated.assumptions).toEqual({ adsPerUnit: "Rata-rata ROAS 30 hari terakhir" });
    });

    it("detects cost version mutation, connection fee drift, and price drift in staleness & approval snapshot guard", () => {
      const now = new Date("2026-12-21T10:00:00.000Z");
      const staleness = evaluateRecommendationStaleness({
        recommendation: {
          id: REC_1,
          workspaceId: WS_A,
          agentRunId: null,
          productId: PROD_1,
          listingId: LISTING_1,
          mode: "TARGET_MARGIN",
          targetMarginPct: parseDecimalRate("0.15", "m"),
          explicitPrice: null,
          relativePricePct: null,
          expectedPrice: 100_000n,
          targetPrice: 108_000n,
          currentMargin: parseDecimalRate("0.10", "cm"),
          targetMargin: parseDecimalRate("0.152593", "tm"),
          currentContribution: 10_000n,
          targetContribution: 16_480n,
          unitCost: 71_000n,
          feeRate: parseDecimalRate("0.19", "r"),
          currencyCode: "IDR",
          costVersion: 1,
          snapshotVersion: 1,
          costCompleteness: "COMPLETE",
          monthlyUnitsScaled: null,
          monthlyDelta: null,
          riskScenarios: [],
          assumptions: {},
          inputProvenance: { source: "OWNER_FORM", resetEpoch: "1" },
          status: "READY",
          expiresAt: new Date("2026-12-21T10:15:00.000Z"),
          createdAt: new Date("2026-12-21T09:59:00.000Z"),
        },
        currentContext: {
          listing: {
            id: LISTING_1,
            workspaceId: WS_A,
            productId: PROD_1,
            connectionId: CONN_A,
            externalListingId: "sim-a-kaos",
            externalVariantId: null,
            variantLabel: null,
            title: "Kaos Polos Hitam",
            price: 102_000n, // drifted price
            currencyCode: "IDR",
            status: "ACTIVE",
            version: 2, // drifted snapshot version
            freshness: "FRESH",
            observedAt: now,
          },
          product: {
            id: PROD_1,
            workspaceId: WS_A,
            name: "Kaos Polos Hitam",
            unit: "pcs",
            status: "ACTIVE",
          },
          connection: {
            id: CONN_A,
            workspaceId: WS_A,
            provider: "simulator-a",
            displayName: "Toko Sim A",
            isSimulator: true,
            status: "CONNECTED",
            feeRate: parseDecimalRate("0.20", "r"), // drifted fee
            capabilities: ["LIST_PRODUCTS", "GET_PRICE", "UPDATE_PRICE"],
          },
          latestCost: makeCost({ version: 2 }), // drifted cost version
          latestMonthlySalesStat: null,
        },
        currentWorkspaceResetEpoch: 1n,
        now,
      });
      expect(staleness.isStale).toBe(true);
      expect(staleness.reasons).toContain("cost_version_or_completeness_changed");
      expect(staleness.reasons).toContain("connection_fee_rate_changed");
      expect(staleness.reasons).toContain("listing_price_changed");
      expect(staleness.reasons).toContain("listing_snapshot_version_changed");

      expectAppErrorCode(
        () =>
          assertProposalItemsSnapshotsCurrent({
            workspaceId: WS_A,
            now,
            expectedProposalVersion: 1,
            currentWorkspaceResetEpoch: 1n,
            proposal: {
              id: "80000000-0000-4000-8000-000000000001",
              workspaceId: WS_A,
              version: 1,
              status: "PENDING",
              resetEpoch: 1n,
              expiresAt: new Date("2026-12-21T10:15:00.000Z"),
            },
            selectedItems: [
              {
                item: {
                  id: "81000000-0000-4000-8000-000000000001",
                  workspaceId: WS_A,
                  proposalId: "80000000-0000-4000-8000-000000000001",
                  listingId: LISTING_1,
                  recommendationId: REC_1,
                  expectedPrice: 100_000n,
                  targetPrice: 108_000n,
                  costVersion: 1,
                  snapshotVersion: 1,
                  effectiveFeeRate: parseDecimalRate("0.19", "r"),
                  createdAt: new Date("2026-12-21T09:59:00.000Z"),
                },
                recommendation: {
                  id: REC_1,
                  workspaceId: WS_A,
                  listingId: LISTING_1,
                  status: "READY",
                  costVersion: 1,
                  snapshotVersion: 1,
                  effectiveFeeRate: parseDecimalRate("0.19", "r"),
                  expiresAt: new Date("2026-12-21T10:15:00.000Z"),
                },
                listing: {
                  id: LISTING_1,
                  workspaceId: WS_A,
                  productId: PROD_1,
                  connectionId: CONN_A,
                  price: 100_000n,
                  version: 1,
                  status: "ACTIVE",
                  freshness: "FRESH",
                },
                connection: {
                  id: CONN_A,
                  workspaceId: WS_A,
                  status: "CONNECTED",
                  feeRate: parseDecimalRate("0.20", "r"), // drifted from 0.19
                },
                latestCost: makeCost({ version: 1 }),
              },
            ],
          }),
        "STALE_DATA",
      );
    });
  });

  describe("5. Decimal precision, rounding boundaries, break-even ±Rp1, target margin extremes & exact unrounded thresholds", () => {
    it("enforces HALF_UP symmetry on exact .5 positive/negative and exact Rp999/Rp1000/Rp1001 step ceiling", () => {
      expect(divideBigInt(5n, 2n, "HALF_UP")).toBe(3n);
      expect(divideBigInt(-5n, 2n, "HALF_UP")).toBe(-3n);
      expect(divideBigInt(1n, 2n, "HALF_UP")).toBe(1n);
      expect(divideBigInt(-1n, 2n, "HALF_UP")).toBe(-1n);
      expect(ceilIdrToStep(999n, 1_000n)).toBe(1_000n);
      expect(ceilIdrToStep(1_000n, 1_000n)).toBe(1_000n);
      expect(ceilIdrToStep(1_001n, 1_000n)).toBe(2_000n);
    });

    it("maintains exact BigInt precision above Number.MAX_SAFE_INTEGER / 10^6 without float drift", () => {
      const largePrice = 50_000_000_000n; // Rp50 miliar
      const largeCost = 35_000_000_001n;
      const feeRate = parseDecimalRate("0.123456", "r");
      const res = computeUnitContribution({
        sellingPrice: largePrice,
        fixedUnitCost: largeCost,
        effectiveFeeRate: feeRate,
      });

      // Exact: 50_000_000_000 * (1 - 0.123456) - 35_000_000_001
      // = 50_000_000_000 * 0.876544 - 35_000_000_001
      // = 43_827_200_000 - 35_000_000_001 = 8_827_199_999
      expect(res.feeAmount).toBe(6_172_800_000n);
      expect(res.netRevenueAfterFee).toBe(43_827_200_000n);
      expect(res.contribution).toBe(8_827_199_999n);
      expect(formatIdrToString(res.contribution)).toBe("8827199999");
      expect(res.isLossMaking).toBe(false);
    });

    it("verifies break-even price and exact ±Rp1 boundary invariant", () => {
      const feeRate = parseDecimalRate("0.19", "r");
      const cost = 71_000n;
      const be = computeBreakEvenPrice({ fixedUnitCost: cost, effectiveFeeRate: feeRate });
      expect(be.breakEvenPrice).toBe(87_655n);

      const atBe = computeUnitContribution({
        sellingPrice: be.breakEvenPrice,
        fixedUnitCost: cost,
        effectiveFeeRate: feeRate,
      });
      const belowBe = computeUnitContribution({
        sellingPrice: be.breakEvenPrice - 1n,
        fixedUnitCost: cost,
        effectiveFeeRate: feeRate,
      });
      const aboveBe = computeUnitContribution({
        sellingPrice: be.breakEvenPrice + 1n,
        fixedUnitCost: cost,
        effectiveFeeRate: feeRate,
      });

      expect(atBe.exactContributionScaled).toBeGreaterThanOrEqual(0n);
      expect(atBe.isLossMaking).toBe(false);
      expect(belowBe.exactContributionScaled).toBeLessThan(0n);
      expect(belowBe.isLossMaking).toBe(true);
      expect(aboveBe.exactContributionScaled).toBeGreaterThan(0n);
      expect(aboveBe.isLossMaking).toBe(false);
    });

    it("handles target margin near 0%, near (1 - r), exact r + m = 1, and r + m > 1", () => {
      const feeRate = parseDecimalRate("0.19", "r");

      // m = 0 (break-even target)
      const zeroTarget = computeTargetMarginPrice({
        fixedUnitCost: 71_000n,
        effectiveFeeRate: feeRate,
        targetMargin: parseDecimalRate("0", "m"),
      });
      expect(zeroTarget.rawTargetPriceCeil).toBe(87_655n);
      expect(zeroTarget.targetPrice).toBe(88_000n);
      expect(zeroTarget.recalculatedMargin.scaled).toBeGreaterThanOrEqual(0n);

      // r + m = 0.999999 (valid extreme near 1 - r)
      const nearOne = computeTargetMarginPrice({
        fixedUnitCost: 1_000n,
        effectiveFeeRate: parseDecimalRate("0.19", "r"),
        targetMargin: parseDecimalRate("0.809999", "m"),
      });
      expect(nearOne.rawTargetPriceCeil).toBe(1_000_000_000n);
      expect(nearOne.targetPrice).toBe(1_000_000_000n);
      expect(nearOne.recalculatedMargin.scaled).toBeGreaterThanOrEqual(809_999n);

      // r + m = 1 -> COST_INVALID
      expectAppErrorCode(
        () =>
          computeTargetMarginPrice({
            fixedUnitCost: 71_000n,
            effectiveFeeRate: parseDecimalRate("0.20", "r"),
            targetMargin: parseDecimalRate("0.80", "m"),
          }),
        "COST_INVALID",
      );

      // r + m > 1 -> COST_INVALID
      expectAppErrorCode(
        () =>
          computeTargetMarginPrice({
            fixedUnitCost: 71_000n,
            effectiveFeeRate: parseDecimalRate("0.25", "r"),
            targetMargin: parseDecimalRate("0.80", "m"),
          }),
        "COST_INVALID",
      );
    });

    it("never raises price when current exact margin already equals or exceeds targetMargin", () => {
      // Exact equality: P=100_000, C=71_000, r=0.19 => margin = exactly 0.10
      const exactEq = evaluateListingProfitability({
        sellingPrice: 100_000n,
        costRecord: makeCost({ cogs: 65_000n, packaging: 6_000n, sellerDiscount: 0n }),
        effectiveFeeRate: parseDecimalRate("0.19", "r"),
        targetMargin: parseDecimalRate("0.10", "m"),
      });
      expect(exactEq.targetAlreadyMet).toBe(true);
      expect(exactEq.suggestedPrice).toBe(100_000n);

      // Strictly above target: P=120_000
      const above = evaluateListingProfitability({
        sellingPrice: 120_000n,
        costRecord: makeCost({ cogs: 65_000n, packaging: 6_000n, sellerDiscount: 0n }),
        effectiveFeeRate: parseDecimalRate("0.19", "r"),
        targetMargin: parseDecimalRate("0.15", "m"),
      });
      expect(above.targetAlreadyMet).toBe(true);
      expect(above.suggestedPrice).toBe(120_000n);
    });

    it("avoids intermediate NUMERIC(9,6) rounding misclassification on exact threshold boundaries (Finding B-2)", () => {
      // Choose P=3_000_000, r=0, C=2_699_999 => exact margin = 300_001 / 3_000_000 = 0.100000333...
      // Rounded NUMERIC(9,6) margin is 0.100000 (looks equal to 10%!),
      // yet exact margin is strictly ABOVE 10%!
      const aboveTiny = computeUnitContribution({
        sellingPrice: 3_000_000n,
        fixedUnitCost: 2_699_999n,
        effectiveFeeRate: parseDecimalRate("0", "r"),
      });
      const tenPct = parseDecimalRate("0.10", "threshold");

      expect(formatDecimalRate(aboveTiny.margin)).toBe("0.1"); // rounded looks like 10%!
      expect(
        isMarginAtOrBelowThreshold(aboveTiny.exactContributionScaled, 3_000_000n, tenPct),
      ).toBe(false);
      expect(isMarginBelowThreshold(aboveTiny.exactContributionScaled, 3_000_000n, tenPct)).toBe(
        false,
      );

      // Conversely, P=3_000_000, r=0, C=2_700_001 => exact margin = 299_999 / 3_000_000 = 0.099999666...
      // Rounded NUMERIC(9,6) margin is ALSO 0.100000, yet exact margin is strictly BELOW 10%!
      const belowTiny = computeUnitContribution({
        sellingPrice: 3_000_000n,
        fixedUnitCost: 2_700_001n,
        effectiveFeeRate: parseDecimalRate("0", "r"),
      });
      expect(formatDecimalRate(belowTiny.margin)).toBe("0.1"); // rounded looks like 10%!
      expect(
        isMarginAtOrBelowThreshold(belowTiny.exactContributionScaled, 3_000_000n, tenPct),
      ).toBe(true);
      expect(isMarginBelowThreshold(belowTiny.exactContributionScaled, 3_000_000n, tenPct)).toBe(
        true,
      );

      // Exact 10% (Kaos Polos Hitam): <= 10% is true, < 10% is false
      const exactTen = computeUnitContribution({
        sellingPrice: 100_000n,
        fixedUnitCost: 71_000n,
        effectiveFeeRate: parseDecimalRate("0.19", "r"),
      });
      expect(isMarginAtOrBelowThreshold(exactTen.exactContributionScaled, 100_000n, tenPct)).toBe(
        true,
      );
      expect(isMarginBelowThreshold(exactTen.exactContributionScaled, 100_000n, tenPct)).toBe(
        false,
      );
    });

    it("satisfies monotonic target price and margin invariant across a deterministic parameter grid", () => {
      const costs = [25_000n, 71_000n, 133_000n, 250_000n];
      const fees = ["0", "0.075", "0.12", "0.19"];
      const margins = ["0.05", "0.10", "0.15", "0.25"];

      for (const c of costs) {
        for (const rStr of fees) {
          const r = parseDecimalRate(rStr, "r");
          const be = computeBreakEvenPrice({ fixedUnitCost: c, effectiveFeeRate: r });
          let prevTargetPrice = 0n;
          for (const mStr of margins) {
            const m = parseDecimalRate(mStr, "m");
            const res = computeTargetMarginPrice({
              fixedUnitCost: c,
              effectiveFeeRate: r,
              targetMargin: m,
            });
            expect(res.targetPrice).toBeGreaterThanOrEqual(be.breakEvenPrice);
            expect(res.targetPrice).toBeGreaterThanOrEqual(prevTargetPrice);
            expect(res.targetPrice % 1_000n).toBe(0n);
            expect(
              isMarginBelowThreshold(
                computeUnitContribution({
                  sellingPrice: res.targetPrice,
                  fixedUnitCost: c,
                  effectiveFeeRate: r,
                }).exactContributionScaled,
                res.targetPrice,
                m,
              ),
            ).toBe(false);
            prevTargetPrice = res.targetPrice;
          }
        }
      }
    });
  });

  describe("6. Weighted aggregate contribution margin & incompatible currency/unit/period guards (MVP_CORE_MAXIMIZATION §4.7)", () => {
    it("computes volume-weighted aggregate margin (NOT simple arithmetic mean) and excludes missing volume without coercing to 0", () => {
      const lowVol = computeUnitContribution({
        sellingPrice: 100_000n,
        fixedUnitCost: 71_000n,
        effectiveFeeRate: parseDecimalRate("0.19", "r"),
      }); // contribution 10_000, margin 10%
      const highVol = computeUnitContribution({
        sellingPrice: 200_000n,
        fixedUnitCost: 100_000n,
        effectiveFeeRate: parseDecimalRate("0.10", "r"),
      }); // contribution 80_000, margin 40%
      const missingVol = computeUnitContribution({
        sellingPrice: 150_000n,
        fixedUnitCost: 120_000n,
        effectiveFeeRate: parseDecimalRate("0.10", "r"),
      }); // no volume -> excluded

      const agg = computeWeightedAggregateMargin({
        items: [
          {
            listingId: LISTING_1,
            sellingPrice: lowVol.sellingPrice,
            exactContributionScaled: lowVol.exactContributionScaled,
            unitsScaled: 10_000n, // 10 units
            currencyCode: "IDR",
            unit: "pcs",
            periodType: "MONTH",
          },
          {
            listingId: "50000000-0000-4000-8000-000000000002",
            sellingPrice: highVol.sellingPrice,
            exactContributionScaled: highVol.exactContributionScaled,
            unitsScaled: 100_000n, // 100 units
            currencyCode: "IDR",
            unit: "PCS", // case-insensitive compatible
            periodType: "MONTH",
          },
          {
            listingId: "50000000-0000-4000-8000-000000000003",
            sellingPrice: missingVol.sellingPrice,
            exactContributionScaled: missingVol.exactContributionScaled,
            unitsScaled: null,
            currencyCode: "IDR",
            unit: "pcs",
            periodType: null,
          },
        ],
      });

      // Weighted: contrib = 10*10_000 + 100*80_000 = 8_100_000; sales = 10*100_000 + 100*200_000 = 21_000_000
      // Weighted margin = 8_100_000 / 21_000_000 = 0.385714 (NOT simple average 0.25!)
      expect(agg.includedCount).toBe(2);
      expect(agg.excludedWithoutValidVolumeCount).toBe(1);
      expect(agg.excludedListingIds).toEqual(["50000000-0000-4000-8000-000000000003"]);
      expect(agg.aggregateContribution).toBe(8_100_000n);
      expect(agg.aggregateSalesValue).toBe(21_000_000n);
      expect(formatDecimalRate(agg.aggregateMargin!)).toBe("0.385714");
      expect(formatDecimalRate(agg.aggregateMargin!)).not.toBe("0.25");
    });

    it("returns null aggregate values when all items lack sales volume or have zero total sales", () => {
      const item = computeUnitContribution({
        sellingPrice: 100_000n,
        fixedUnitCost: 71_000n,
        effectiveFeeRate: parseDecimalRate("0.19", "r"),
      });

      const allMissing = computeWeightedAggregateMargin({
        items: [
          {
            listingId: LISTING_1,
            sellingPrice: item.sellingPrice,
            exactContributionScaled: item.exactContributionScaled,
            unitsScaled: null,
          },
        ],
      });
      expect(allMissing.includedCount).toBe(0);
      expect(allMissing.excludedWithoutValidVolumeCount).toBe(1);
      expect(allMissing.aggregateContribution).toBeNull();
      expect(allMissing.aggregateSalesValue).toBeNull();
      expect(allMissing.aggregateMargin).toBeNull();

      const allZeroVolume = computeWeightedAggregateMargin({
        items: [
          {
            listingId: LISTING_1,
            sellingPrice: item.sellingPrice,
            exactContributionScaled: item.exactContributionScaled,
            unitsScaled: 0n,
            unit: "pcs",
            periodType: "MONTH",
          },
        ],
      });
      expect(allZeroVolume.includedCount).toBe(1);
      expect(allZeroVolume.aggregateContribution).toBe(0n);
      expect(allZeroVolume.aggregateSalesValue).toBe(0n);
      expect(allZeroVolume.aggregateMargin).toBeNull();
    });

    it("handles negative aggregate contribution, fractional NUMERIC(18,3) volume, and explicit unit-agnostic opt-out (REV-01)", () => {
      const lossItem = computeUnitContribution({
        sellingPrice: 100_000n,
        fixedUnitCost: 90_000n,
        effectiveFeeRate: parseDecimalRate("0.19", "r"),
      }); // exactContribution = -9_000
      const profitItem = computeUnitContribution({
        sellingPrice: 200_000n,
        fixedUnitCost: 150_000n,
        effectiveFeeRate: parseDecimalRate("0.10", "r"),
      }); // exactContribution = +30_000

      // 12.5 units * (-9_000) + 2.5 units * 30_000 = -112_500 + 75_000 = -37_500
      // sales = 12.5 * 100_000 + 2.5 * 200_000 = 1_250_000 + 500_000 = 1_750_000
      // margin = -37_500 / 1_750_000 = -0.02142857... -> -0.021429
      const negAgg = computeWeightedAggregateMargin({
        requireCompatibleUnits: false,
        items: [
          {
            listingId: LISTING_1,
            sellingPrice: lossItem.sellingPrice,
            exactContributionScaled: lossItem.exactContributionScaled,
            unitsScaled: 12_500n, // 12.5 units
            unit: "pcs",
            periodType: "MONTH",
          },
          {
            listingId: "50000000-0000-4000-8000-000000000002",
            sellingPrice: profitItem.sellingPrice,
            exactContributionScaled: profitItem.exactContributionScaled,
            unitsScaled: 2_500n, // 2.5 units
            unit: "kg",
            periodType: "MONTH",
          },
        ],
      });
      expect(negAgg.includedCount).toBe(2);
      expect(negAgg.aggregateContribution).toBe(-37_500n);
      expect(negAgg.aggregateSalesValue).toBe(1_750_000n);
      expect(formatDecimalRate(negAgg.aggregateMargin!)).toBe("-0.021429");
    });

    it("rejects incompatible or missing currency, unit, periodType, blank expectedPeriodType, and negative volume (REV-01)", () => {
      // Single-listing currency & unit mismatch
      expectAppErrorCode(
        () =>
          evaluateListingProfitability({
            sellingPrice: 100_000n,
            costRecord: makeCost(),
            effectiveFeeRate: parseDecimalRate("0.19", "r"),
            listingCurrencyCode: "USD",
          }),
        "COST_INVALID",
      );
      expectAppErrorCode(
        () =>
          evaluateListingProfitability({
            sellingPrice: 100_000n,
            costRecord: makeCost(),
            effectiveFeeRate: parseDecimalRate("0.19", "r"),
            listingCurrencyCode: "IDR",
            productUnit: "pcs",
            listingUnit: "box",
          }),
        "COST_INVALID",
      );

      // Blank expectedPeriodType
      expectAppErrorCode(
        () =>
          computeWeightedAggregateMargin({
            expectedPeriodType: "   ",
            items: [],
          }),
        "COST_INVALID",
      );

      // Included row with null/undefined/blank periodType must fail closed
      expectAppErrorCode(
        () =>
          computeWeightedAggregateMargin({
            items: [
              {
                sellingPrice: 100_000n,
                exactContributionScaled: 10_000n * DECIMAL_RATE_ONE_SCALED,
                unitsScaled: 10_000n,
                unit: "pcs",
                periodType: null,
              },
            ],
          }),
        "COST_INVALID",
      );
      expectAppErrorCode(
        () =>
          computeWeightedAggregateMargin({
            items: [
              {
                sellingPrice: 100_000n,
                exactContributionScaled: 10_000n * DECIMAL_RATE_ONE_SCALED,
                unitsScaled: 10_000n,
                unit: "pcs",
              },
            ],
          }),
        "COST_INVALID",
      );

      // Included row with missing/blank unit under default requireCompatibleUnits=true must fail closed
      expectAppErrorCode(
        () =>
          computeWeightedAggregateMargin({
            items: [
              {
                sellingPrice: 100_000n,
                exactContributionScaled: 10_000n * DECIMAL_RATE_ONE_SCALED,
                unitsScaled: 10_000n,
                unit: "pcs",
                periodType: "MONTH",
              },
              {
                sellingPrice: 200_000n,
                exactContributionScaled: 40_000n * DECIMAL_RATE_ONE_SCALED,
                unitsScaled: 5_000n,
                unit: "   ",
                periodType: "MONTH",
              },
            ],
          }),
        "COST_INVALID",
      );

      // Weighted aggregate currency, period, unit, negative volume mismatches
      expectAppErrorCode(
        () =>
          computeWeightedAggregateMargin({
            items: [
              {
                sellingPrice: 100_000n,
                exactContributionScaled: 10_000n * DECIMAL_RATE_ONE_SCALED,
                unitsScaled: 10_000n,
                unit: "pcs",
                periodType: "MONTH",
                currencyCode: "USD" as "IDR",
              },
            ],
          }),
        "COST_INVALID",
      );

      expectAppErrorCode(
        () =>
          computeWeightedAggregateMargin({
            items: [
              {
                sellingPrice: 100_000n,
                exactContributionScaled: 10_000n * DECIMAL_RATE_ONE_SCALED,
                unitsScaled: 10_000n,
                unit: "pcs",
                periodType: "WEEK",
              },
            ],
            expectedPeriodType: "MONTH",
          }),
        "COST_INVALID",
      );

      expectAppErrorCode(
        () =>
          computeWeightedAggregateMargin({
            items: [
              {
                sellingPrice: 100_000n,
                exactContributionScaled: 10_000n * DECIMAL_RATE_ONE_SCALED,
                unitsScaled: 10_000n,
                unit: "pcs",
                periodType: "MONTH",
              },
              {
                sellingPrice: 200_000n,
                exactContributionScaled: 40_000n * DECIMAL_RATE_ONE_SCALED,
                unitsScaled: 5_000n,
                unit: "kg",
                periodType: "MONTH",
              },
            ],
          }),
        "COST_INVALID",
      );

      expectAppErrorCode(
        () =>
          computeWeightedAggregateMargin({
            items: [
              {
                sellingPrice: 100_000n,
                exactContributionScaled: 10_000n * DECIMAL_RATE_ONE_SCALED,
                unitsScaled: -1_000n,
                unit: "pcs",
                periodType: "MONTH",
              },
            ],
          }),
        "COST_INVALID",
      );
    });

    it("validates DecimalRate scale invariants on threshold predicates", () => {
      expectAppErrorCode(
        () =>
          isMarginAtOrBelowThreshold(10_000n, 100_000n, {
            scaled: 100_000n,
            scale: (DECIMAL_RATE_SCALE + 1) as typeof DECIMAL_RATE_SCALE,
          }),
        "VALIDATION_ERROR",
      );
    });
  });
});
