import { describe, expect, it } from "vitest";

import { marginReviewWorkflowInputSchema } from "../agent/agent-contracts";
import { AppError } from "../errors/app-error";
import { formatDecimalRate, parseDecimalRate } from "../money/decimal-rate";
import {
  evaluateListingPriceRecommendation,
  evaluateRecommendationStaleness,
} from "./pricing-guardrails";
import {
  parseRecommendationPricingInput,
  type ListingSalesStatSnapshot,
  type PersistedPriceRecommendationRecord,
  type RecommendationListingContext,
} from "./recommendation-contracts";
import {
  aggregateCompatibleMonthlyImpact,
  analyzeListingRiskSensitivity,
  RISK_SENSITIVITY_DISCLAIMER,
} from "./risk-analysis";

const WS_A = "20000000-0000-4000-8000-000000000001";
const CONN_A = "30000000-0000-4000-8000-000000000001";
const PROD_A = "40000000-0000-4000-8000-000000000001";
const LISTING_A = "50000000-0000-4000-8000-000000000001";
const REC_A = "60000000-0000-4000-8000-000000000001";
const EXEC_A = "70000000-0000-4000-8000-000000000001";
const NOW = new Date("2026-12-25T10:00:00.000Z");

function makeSalesStat(
  overrides: Partial<ListingSalesStatSnapshot> = {},
): ListingSalesStatSnapshot {
  return {
    id: "80000000-0000-4000-8000-000000000001",
    workspaceId: WS_A,
    listingId: LISTING_A,
    periodStart: "2026-11-01",
    periodEnd: "2026-11-30",
    periodType: "MONTH",
    unitsScaled: 12_500n, // 12.5 units
    source: "SIMULATOR_SYNTHETIC",
    sourceReference: null,
    observedAt: NOW,
    isEstimated: false,
    ...overrides,
  };
}

function makeContext(
  overrides: {
    price?: bigint;
    requiresReconciliation?: boolean;
    activeExecutionReservation?: RecommendationListingContext["activeExecutionReservation"];
    salesStat?: ListingSalesStatSnapshot | null;
  } = {},
): RecommendationListingContext {
  return {
    listing: {
      id: LISTING_A,
      workspaceId: WS_A,
      connectionId: CONN_A,
      productId: PROD_A,
      externalListingId: "EXT-KAOS-01",
      externalVariantId: null,
      variantLabel: "Hitam L",
      title: "Kaos Polos Hitam",
      price: overrides.price ?? 100_000n,
      currencyCode: "IDR",
      status: "ACTIVE",
      version: 1,
      freshness: "FRESH",
      observedAt: NOW,
      requiresReconciliation: overrides.requiresReconciliation ?? false,
    },
    product: {
      id: PROD_A,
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
      feeRate: parseDecimalRate("0.19", "feeRate"),
      capabilities: ["LIST_PRODUCTS", "GET_PRICE", "UPDATE_PRICE"],
    },
    latestCost: {
      id: "61000000-0000-4000-8000-000000000001",
      workspaceId: WS_A,
      productId: PROD_A,
      version: 1,
      cogs: 65_000n,
      packaging: 6_000n,
      sellerDiscount: 0n,
      adsPerUnit: null,
      returnsPerUnit: null,
      otherFixedPerUnit: null,
      completeness: "COMPLETE",
      source: { cogs: "OWNER_INPUT", packaging: "OWNER_INPUT", sellerDiscount: "OWNER_INPUT" },
      assumptions: {},
      currencyCode: "IDR",
      createdBy: "10000000-0000-4000-8000-000000000001",
      createdAt: NOW,
    },
    latestMonthlySalesStat:
      overrides.salesStat !== undefined ? overrides.salesStat : makeSalesStat(),
    activeExecutionReservation: overrides.activeExecutionReservation ?? null,
  };
}

function expectAppError(fn: () => unknown, code: AppError["code"], issue?: string): AppError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    const appError = error as AppError;
    expect(appError.code).toBe(code);
    if (issue) {
      expect(appError.details?.some((d) => d.issue === issue)).toBe(true);
    }
    return appError;
  }
  throw new Error(`Expected AppError(${code})`);
}

describe("Phase C — Guardrail #9, No-Op Modes, Risk Sensitivity & Workflow Inversion", () => {
  describe("PHC-01: Guardrail #9 — quarantined & execution-reserved listings", () => {
    it("rejects listing with requiresReconciliation=true with 409 LISTING_BUSY", () => {
      expectAppError(
        () =>
          evaluateListingPriceRecommendation({
            workspaceId: WS_A,
            context: makeContext({ requiresReconciliation: true }),
            pricing: parseRecommendationPricingInput({
              mode: "TARGET_MARGIN",
              targetMargin: "0.15",
            }),
            provenance: { source: "OWNER_FORM" },
            workspaceResetEpoch: 0n,
          }),
        "LISTING_BUSY",
        "listing_requires_reconciliation",
      );
    });

    it.each([
      "EXECUTION_ACTIVE",
      "FAILED_RETRYABLE",
      "UNKNOWN_RECONCILING",
      "UNVERIFIED_QUARANTINE",
    ] as const)(
      "rejects listing holding active EXECUTION reservation (%s) with 409 LISTING_BUSY",
      (reason) => {
        expectAppError(
          () =>
            evaluateListingPriceRecommendation({
              workspaceId: WS_A,
              context: makeContext({
                activeExecutionReservation: { reason, executionId: EXEC_A },
              }),
              pricing: parseRecommendationPricingInput({
                mode: "TARGET_MARGIN",
                targetMargin: "0.15",
              }),
              provenance: { source: "OWNER_FORM" },
              workspaceResetEpoch: 0n,
            }),
          "LISTING_BUSY",
          "listing_execution_reserved",
        );
      },
    );

    it("marks existing recommendation STALE when listing enters reconciliation quarantine or execution lock", () => {
      const rec: PersistedPriceRecommendationRecord = {
        id: REC_A,
        workspaceId: WS_A,
        listingId: LISTING_A,
        productId: PROD_A,
        agentRunId: null,
        mode: "TARGET_MARGIN",
        targetMarginPct: parseDecimalRate("0.15", "m"),
        explicitPrice: null,
        relativePricePct: null,
        expectedPrice: 100_000n,
        targetPrice: 108_000n,
        feeRate: parseDecimalRate("0.19", "r"),
        unitCost: 71_000n,
        currentContribution: 10_000n,
        targetContribution: 16_480n,
        currentMargin: parseDecimalRate("0.10", "cm"),
        targetMargin: parseDecimalRate("0.152593", "tm"),
        monthlyUnitsScaled: 12_500n,
        monthlyDelta: 81_000n,
        costVersion: 1,
        snapshotVersion: 1,
        costCompleteness: "COMPLETE",
        currencyCode: "IDR",
        assumptions: {},
        riskScenarios: [],
        inputProvenance: { source: "OWNER_FORM", resetEpoch: "0" },
        status: "READY",
        expiresAt: null,
        createdAt: NOW,
      };

      const assessment = evaluateRecommendationStaleness({
        recommendation: rec,
        currentContext: makeContext({
          requiresReconciliation: true,
          activeExecutionReservation: { reason: "UNVERIFIED_QUARANTINE", executionId: EXEC_A },
        }),
        currentWorkspaceResetEpoch: 0n,
        now: NOW,
      });

      expect(assessment.isStale).toBe(true);
      expect(assessment.reasons).toContain("listing_requires_reconciliation");
      expect(assessment.reasons).toContain("listing_execution_reserved");
    });
  });

  describe("PHC-03: Reject EXPLICIT_PRICE and post-rounding RELATIVE_PRICE no-ops while preserving TARGET_MARGIN targetAlreadyMet", () => {
    it("rejects EXPLICIT_PRICE === expectedPrice with VALIDATION_ERROR (noop_price_change)", () => {
      expectAppError(
        () =>
          evaluateListingPriceRecommendation({
            workspaceId: WS_A,
            context: makeContext({ price: 100_000n }),
            pricing: parseRecommendationPricingInput({
              mode: "EXPLICIT_PRICE",
              explicitPrice: "100000",
            }),
            provenance: { source: "OWNER_FORM" },
            workspaceResetEpoch: 0n,
          }),
        "VALIDATION_ERROR",
        "noop_price_change",
      );
    });

    it("rejects negative RELATIVE_PRICE that rounds up to expectedPrice (relative_price_rounded_to_noop)", () => {
      // P=100_000 * (1 - 0.005) = 99_500 -> ceilStep(99_500, 1000) = 100_000 (no-op)
      expectAppError(
        () =>
          evaluateListingPriceRecommendation({
            workspaceId: WS_A,
            context: makeContext({ price: 100_000n }),
            pricing: parseRecommendationPricingInput({
              mode: "RELATIVE_PRICE",
              relativePriceChange: "-0.005",
            }),
            provenance: { source: "OWNER_FORM" },
            workspaceResetEpoch: 0n,
          }),
        "VALIDATION_ERROR",
        "relative_price_rounded_to_noop",
      );

      // P=20_000 * (1 - 0.04) = 19_200 -> ceilStep(19_200, 1000) = 20_000 (no-op)
      expectAppError(
        () =>
          evaluateListingPriceRecommendation({
            workspaceId: WS_A,
            context: makeContext({ price: 20_000n }),
            pricing: parseRecommendationPricingInput({
              mode: "RELATIVE_PRICE",
              relativePriceChange: "-0.04",
            }),
            provenance: { source: "OWNER_FORM" },
            workspaceResetEpoch: 0n,
          }),
        "VALIDATION_ERROR",
        "relative_price_rounded_to_noop",
      );
    });

    it("preserves TARGET_MARGIN targetAlreadyMet=true without throwing when current margin >= target", () => {
      const rec = evaluateListingPriceRecommendation({
        workspaceId: WS_A,
        context: makeContext({ price: 120_000n }),
        pricing: parseRecommendationPricingInput({ mode: "TARGET_MARGIN", targetMargin: "0.15" }),
        provenance: { source: "FIXED_WORKFLOW" },
        workspaceResetEpoch: 0n,
      });
      expect(rec.targetAlreadyMet).toBe(true);
      expect(rec.targetPrice).toBe(120_000n);
    });
  });

  describe("PHC-06: Risk sensitivity & volume completeness invariants", () => {
    it("returns breakEvenDropRate=null on valid price decreases (targetContribution < currentContribution)", () => {
      const risk = analyzeListingRiskSensitivity({
        workspaceId: WS_A,
        listingId: LISTING_A,
        currencyCode: "IDR",
        currentContributionPerUnit: 10_000n,
        targetContributionPerUnit: 5_950n, // valid price cut to Rp95.000
        salesStat: makeSalesStat({ unitsScaled: 100_000n }),
      });

      expect(risk.available).toBe(true);
      expect(risk.monthlyDelta).toBe(-405_000n);
      expect(risk.breakEvenDropRate).toBeNull();
      expect(risk.isSensitivitySimulation).toBe(true);
      expect(risk.disclaimer).toBe(RISK_SENSITIVITY_DISCLAIMER);
      expect(risk.scenarios).toHaveLength(3);
    });

    it("computes exact fractional-unit sensitivity scenarios (12.5 units) and distinguishes measured 0 units from null", () => {
      const fractional = analyzeListingRiskSensitivity({
        workspaceId: WS_A,
        listingId: LISTING_A,
        currencyCode: "IDR",
        currentContributionPerUnit: 10_000n,
        targetContributionPerUnit: 16_480n,
        salesStat: makeSalesStat({ unitsScaled: 12_500n }), // 12.5 units
      });

      expect(fractional.available).toBe(true);
      expect(fractional.baselineMonthlyUnits).toBe("12.5");
      expect(fractional.currentMonthlyContribution).toBe(125_000n);
      expect(fractional.targetMonthlyContribution).toBe(206_000n);
      expect(fractional.monthlyDelta).toBe(81_000n);
      expect(formatDecimalRate(fractional.breakEvenDropRate!)).toBe("0.393204");
      // 0% -> 12.5 units, -20% -> 10 units, -40% -> 7.5 units
      expect(fractional.scenarios.map((s) => s.scenarioUnits)).toEqual(["12.5", "10", "7.5"]);
      expect(fractional.scenarios.map((s) => s.scenarioMonthlyContribution)).toEqual([
        206_000n,
        164_800n,
        123_600n,
      ]);

      // Measured zero volume (available=true, monthlyDelta=0n, breakEvenDropRate=null) != missing volume (available=false, monthlyDelta=null)
      const zeroUnits = analyzeListingRiskSensitivity({
        workspaceId: WS_A,
        listingId: LISTING_A,
        currencyCode: "IDR",
        currentContributionPerUnit: 10_000n,
        targetContributionPerUnit: 16_480n,
        salesStat: makeSalesStat({ unitsScaled: 0n }),
      });
      expect(zeroUnits.available).toBe(true);
      expect(zeroUnits.monthlyDelta).toBe(0n);
      expect(zeroUnits.breakEvenDropRate).toBeNull();

      const missing = analyzeListingRiskSensitivity({
        workspaceId: WS_A,
        listingId: LISTING_A,
        currencyCode: "IDR",
        currentContributionPerUnit: 10_000n,
        targetContributionPerUnit: 16_480n,
        salesStat: null,
      });
      expect(missing.available).toBe(false);
      expect(missing.monthlyDelta).toBeNull();

      // Non-MONTH (DAY), reversed date bounds, empty/UNKNOWN source -> available=false
      expect(
        analyzeListingRiskSensitivity({
          workspaceId: WS_A,
          listingId: LISTING_A,
          currencyCode: "IDR",
          currentContributionPerUnit: 10_000n,
          targetContributionPerUnit: 16_480n,
          salesStat: makeSalesStat({ periodType: "DAY" }),
        }).available,
      ).toBe(false);

      expect(
        analyzeListingRiskSensitivity({
          workspaceId: WS_A,
          listingId: LISTING_A,
          currencyCode: "IDR",
          currentContributionPerUnit: 10_000n,
          targetContributionPerUnit: 16_480n,
          salesStat: makeSalesStat({ periodStart: "2026-12-10", periodEnd: "2026-12-01" }),
        }).available,
      ).toBe(false);

      expect(
        analyzeListingRiskSensitivity({
          workspaceId: WS_A,
          listingId: LISTING_A,
          currencyCode: "IDR",
          currentContributionPerUnit: 10_000n,
          targetContributionPerUnit: 16_480n,
          salesStat: makeSalesStat({ source: "   " }),
        }).available,
      ).toBe(false);

      // aggregateCompatibleMonthlyImpact: empty -> null, mixed -> sum valid + count excluded
      const emptyAgg = aggregateCompatibleMonthlyImpact([]);
      expect(emptyAgg.totalMonthlyDelta).toBeNull();
      expect(emptyAgg.includedCount).toBe(0);

      const mixedAgg = aggregateCompatibleMonthlyImpact([fractional, missing]);
      expect(mixedAgg.includedCount).toBe(1);
      expect(mixedAgg.excludedWithoutValidVolumeCount).toBe(1);
      expect(mixedAgg.totalMonthlyDelta).toBe(81_000n);
    });
  });

  describe("PHC-07: marginReviewWorkflowInputSchema threshold/target default inversion guard", () => {
    it("rejects RECOMMEND/PROPOSE inversion against workflow defaults when listingIds is omitted", () => {
      // Explicit target 8% < default maxMarginPct 10%
      const r1 = marginReviewWorkflowInputSchema.safeParse({
        type: "margin_review",
        action: "RECOMMEND",
        targetMarginPct: "0.08",
      });
      expect(r1.success).toBe(false);

      // Explicit maxMarginPct 20% > default targetMarginPct 15%
      const r2 = marginReviewWorkflowInputSchema.safeParse({
        type: "margin_review",
        action: "PROPOSE",
        maxMarginPct: "0.20",
      });
      expect(r2.success).toBe(false);

      // ANALYSIS_ONLY with maxMarginPct 20% stays valid (no pricing target applied)
      const r3 = marginReviewWorkflowInputSchema.safeParse({
        type: "margin_review",
        action: "ANALYSIS_ONLY",
        maxMarginPct: "0.20",
      });
      expect(r3.success).toBe(true);

      // Explicit listingIds with targetMarginPct 8% stays valid (no threshold filter used)
      const r4 = marginReviewWorkflowInputSchema.safeParse({
        type: "margin_review",
        action: "RECOMMEND",
        listingIds: [LISTING_A],
        targetMarginPct: "0.08",
      });
      expect(r4.success).toBe(true);
    });
  });
});
