import { describe, expect, it } from "vitest";

import { AppError } from "../errors/app-error";
import { formatDecimalRate, parseDecimalRate } from "../money/decimal-rate";
import {
  evaluateBatchPriceRecommendations,
  evaluateListingPriceRecommendation,
  evaluateRecommendationStaleness,
} from "./pricing-guardrails";
import {
  parseRecommendationPricingInput,
  type PersistedPriceRecommendationRecord,
  type RecommendationListingContext,
} from "./recommendation-contracts";

const WS_A = "20000000-0000-4000-8000-000000000001";
const WS_B = "20000000-0000-4000-8000-000000000002";
const CONN_A = "30000000-0000-4000-8000-000000000001";
const PROD_A = "40000000-0000-4000-8000-000000000001";
const LISTING_A = "50000000-0000-4000-8000-000000000001";
const LISTING_B = "50000000-0000-4000-8000-000000000002";
const NOW = new Date("2026-12-21T05:00:00.000Z");

function makeContext(
  overrides: {
    listingId?: string;
    workspaceId?: string;
    price?: bigint | null;
    cogs?: bigint | null;
    packaging?: bigint | null;
    completeness?: "COMPLETE" | "ESTIMATED" | "INCOMPLETE";
    feeRate?: string | null;
    freshness?: "FRESH" | "STALE" | "UNKNOWN" | "CONFLICT";
    capabilities?: readonly ("LIST_PRODUCTS" | "GET_PRICE" | "UPDATE_PRICE")[];
    connectionStatus?: "CONNECTED" | "DISCONNECTED" | "ERROR";
    providerConstraints?: RecommendationListingContext["providerConstraints"];
    latestMonthlySalesStat?: RecommendationListingContext["latestMonthlySalesStat"];
  } = {},
): RecommendationListingContext {
  const ws = overrides.workspaceId ?? WS_A;
  const completeness = overrides.completeness ?? "COMPLETE";
  return {
    listing: {
      id: overrides.listingId ?? LISTING_A,
      workspaceId: ws,
      connectionId: CONN_A,
      productId: PROD_A,
      externalListingId: "EXT-KAOS-01",
      externalVariantId: null,
      variantLabel: null,
      title: "Kaos Polos Hitam",
      price: overrides.price !== undefined ? overrides.price : 100_000n,
      currencyCode: "IDR",
      status: "ACTIVE",
      version: 1,
      freshness: overrides.freshness ?? "FRESH",
      observedAt: NOW,
    },
    product: {
      id: PROD_A,
      workspaceId: ws,
      name: "Kaos Polos Hitam",
      unit: "pcs",
      status: "ACTIVE",
    },
    connection: {
      id: CONN_A,
      workspaceId: ws,
      provider: "simulator-a",
      displayName: "Toko Simulator A",
      isSimulator: true,
      status: overrides.connectionStatus ?? "CONNECTED",
      feeRate:
        overrides.feeRate === null
          ? null
          : parseDecimalRate(overrides.feeRate ?? "0.19", "feeRate"),
      capabilities: overrides.capabilities ?? ["LIST_PRODUCTS", "GET_PRICE", "UPDATE_PRICE"],
    },
    latestCost: {
      id: "60000000-0000-4000-8000-000000000001",
      workspaceId: ws,
      productId: PROD_A,
      version: 1,
      cogs: overrides.cogs !== undefined ? overrides.cogs : 65_000n,
      packaging: overrides.packaging !== undefined ? overrides.packaging : 6_000n,
      sellerDiscount: 0n,
      adsPerUnit: null,
      returnsPerUnit: null,
      otherFixedPerUnit: null,
      completeness,
      source:
        completeness === "ESTIMATED"
          ? { cogs: "OWNER_INPUT", packaging: "ESTIMATE", sellerDiscount: "OWNER_INPUT" }
          : { cogs: "OWNER_INPUT", packaging: "OWNER_INPUT", sellerDiscount: "OWNER_INPUT" },
      assumptions: completeness === "ESTIMATED" ? { packaging: "Estimasi polymailer" } : {},
      currencyCode: "IDR",
      createdBy: "10000000-0000-4000-8000-000000000001",
      createdAt: NOW,
    },
    latestMonthlySalesStat: overrides.latestMonthlySalesStat ?? null,
    providerConstraints: overrides.providerConstraints,
  };
}

function captureAppError(fn: () => unknown): AppError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(AppError);
    return err as AppError;
  }
  throw new Error("Expected AppError");
}

describe("CORE-06 CP-02 — Pricing Modes & Guardrails (A01, A04, A05, A06, V01–V08, EV-01)", () => {
  it("EV-01 & A01: TARGET_MARGIN computes Kaos baseline P=100000, r=0.19, C=71000, m=15% -> 108000 and preserves current price when target already met", () => {
    const rec = evaluateListingPriceRecommendation({
      workspaceId: WS_A,
      context: makeContext(),
      pricing: parseRecommendationPricingInput({ mode: "TARGET_MARGIN", targetMargin: "0.15" }),
      provenance: { source: "FIXED_WORKFLOW", workflowConfigId: "margin_review_15" },
      workspaceResetEpoch: 0n,
    });

    expect(rec.expectedPrice).toBe(100_000n);
    expect(rec.unitCost).toBe(71_000n);
    expect(rec.currentContribution).toBe(10_000n);
    expect(formatDecimalRate(rec.currentMargin)).toBe("0.1");
    expect(rec.rawComputedPrice).toBe(107_576n);
    expect(rec.targetPrice).toBe(108_000n);
    expect(rec.targetContribution).toBe(16_480n);
    expect(formatDecimalRate(rec.targetMargin)).toBe("0.152593");
    expect(rec.targetAlreadyMet).toBe(false);
    expect(formatDecimalRate(rec.changeRatio)).toBe("0.08");

    // When current price (120,000 -> margin 21.83%) ALREADY meets 15% target, do NOT force increase
    const alreadyMet = evaluateListingPriceRecommendation({
      workspaceId: WS_A,
      context: makeContext({ price: 120_000n }),
      pricing: parseRecommendationPricingInput({ mode: "TARGET_MARGIN", targetMargin: "0.15" }),
      provenance: { source: "FIXED_WORKFLOW" },
      workspaceResetEpoch: 0n,
    });
    expect(alreadyMet.targetAlreadyMet).toBe(true);
    expect(alreadyMet.targetPrice).toBe(120_000n);
    expect(formatDecimalRate(alreadyMet.changeRatio)).toBe("0");
  });

  it("A01 & A04: EXPLICIT_PRICE uses exact owner value without silent rounding and rejects provider step mismatch", () => {
    // 105,500 is NOT rounded up to 106,000 when no provider step conflict exists
    const rec = evaluateListingPriceRecommendation({
      workspaceId: WS_A,
      context: makeContext({
        providerConstraints: {
          minPrice: 1_000n,
          maxPrice: 100_000_000n,
          priceStep: 100n,
          currencyCode: "IDR",
          observedAt: NOW,
          source: "PROVIDER_ADAPTER",
        },
      }),
      pricing: parseRecommendationPricingInput({ mode: "EXPLICIT_PRICE", explicitPrice: "105500" }),
      provenance: { source: "OWNER_FORM", inputSpan: "105500" },
      workspaceResetEpoch: 0n,
    });

    expect(rec.targetPrice).toBe(105_500n);
    expect(rec.rawComputedPrice).toBeNull();
    // 105500 * 0.81 - 71000 = 85455 - 71000 = 14455
    expect(rec.targetContribution).toBe(14_455n);

    // When provider step is 1000, explicit 105,500 is REJECTED (never silently rounded to 106,000!)
    const stepErr = captureAppError(() =>
      evaluateListingPriceRecommendation({
        workspaceId: WS_A,
        context: makeContext({
          providerConstraints: {
            minPrice: 1_000n,
            maxPrice: 100_000_000n,
            priceStep: 1_000n,
            currencyCode: "IDR",
            observedAt: NOW,
            source: "PROVIDER_ADAPTER",
          },
        }),
        pricing: parseRecommendationPricingInput({
          mode: "EXPLICIT_PRICE",
          explicitPrice: "105500",
        }),
        provenance: { source: "OWNER_FORM" },
        workspaceResetEpoch: 0n,
      }),
    );
    expect(stepErr.code).toBe("PRICE_OUT_OF_RANGE");
    expect(stepErr.statusCode).toBe(422);
  });

  it("A01 & A04: RELATIVE_PRICE supports signed increase/decrease with Rp1.000 upward rounding and rejects post-rounding > +30% without clamping", () => {
    // +5% of 105,000 = 110,250 -> ceil Rp1.000 = 111,000
    const upRec = evaluateListingPriceRecommendation({
      workspaceId: WS_A,
      context: makeContext({ price: 105_000n }),
      pricing: parseRecommendationPricingInput({
        mode: "RELATIVE_PRICE",
        relativePriceChange: "0.05",
      }),
      provenance: { source: "OWNER_FORM" },
      workspaceResetEpoch: 0n,
    });
    expect(upRec.rawComputedPrice).toBe(110_250n);
    expect(upRec.targetPrice).toBe(111_000n);

    // -5% of 105,000 = 99,750 -> ceil Rp1.000 = 100,000 (still above break-even 87,655)
    const downRec = evaluateListingPriceRecommendation({
      workspaceId: WS_A,
      context: makeContext({ price: 105_000n }),
      pricing: parseRecommendationPricingInput({
        mode: "RELATIVE_PRICE",
        relativePriceChange: "-0.05",
      }),
      provenance: { source: "OWNER_FORM" },
      workspaceResetEpoch: 0n,
    });
    expect(downRec.rawComputedPrice).toBe(99_750n);
    expect(downRec.targetPrice).toBe(100_000n);

    // Post-rounding breach: P=100,500, +30% -> 130,650 -> ceil(1000)=131,000 (+30.35% > 30%) -> REJECTED, NEVER clamped!
    const postRoundErr = captureAppError(() =>
      evaluateListingPriceRecommendation({
        workspaceId: WS_A,
        context: makeContext({ price: 100_500n }),
        pricing: parseRecommendationPricingInput({
          mode: "RELATIVE_PRICE",
          relativePriceChange: "0.30",
        }),
        provenance: { source: "OWNER_FORM" },
        workspaceResetEpoch: 0n,
      }),
    );
    expect(postRoundErr.code).toBe("PRICE_BOUND");
    expect(postRoundErr.statusCode).toBe(422);
  });

  it("A04: enforces exact break-even equality vs below break-even, exact ±30% boundaries, no clamping, and provider min/max bounds", () => {
    // Exact break-even: C=71,000, r=0.19 -> breakEven = ceil(71000/0.81) = 87,655
    const atBreakEven = evaluateListingPriceRecommendation({
      workspaceId: WS_A,
      context: makeContext({ price: 100_000n }),
      pricing: parseRecommendationPricingInput({ mode: "EXPLICIT_PRICE", explicitPrice: "87655" }),
      provenance: { source: "OWNER_FORM" },
      workspaceResetEpoch: 0n,
    });
    expect(atBreakEven.targetPrice).toBe(87_655n);
    expect(atBreakEven.breakEvenPrice).toBe(87_655n);

    // 1 Rupiah below break-even (87,654) -> REJECTED 422 PRICE_BOUND
    const belowBeErr = captureAppError(() =>
      evaluateListingPriceRecommendation({
        workspaceId: WS_A,
        context: makeContext({ price: 100_000n }),
        pricing: parseRecommendationPricingInput({
          mode: "EXPLICIT_PRICE",
          explicitPrice: "87654",
        }),
        provenance: { source: "OWNER_FORM" },
        workspaceResetEpoch: 0n,
      }),
    );
    expect(belowBeErr.code).toBe("PRICE_BOUND");
    expect(belowBeErr.statusCode).toBe(422);

    // Exact +30% (130,000 on 100,000) -> PASS; 130,001 -> REJECTED 422 PRICE_BOUND (never clamped)
    expect(
      evaluateListingPriceRecommendation({
        workspaceId: WS_A,
        context: makeContext({ price: 100_000n }),
        pricing: parseRecommendationPricingInput({
          mode: "EXPLICIT_PRICE",
          explicitPrice: "130000",
        }),
        provenance: { source: "OWNER_FORM" },
        workspaceResetEpoch: 0n,
      }).targetPrice,
    ).toBe(130_000n);

    expect(
      captureAppError(() =>
        evaluateListingPriceRecommendation({
          workspaceId: WS_A,
          context: makeContext({ price: 100_000n }),
          pricing: parseRecommendationPricingInput({
            mode: "EXPLICIT_PRICE",
            explicitPrice: "130001",
          }),
          provenance: { source: "OWNER_FORM" },
          workspaceResetEpoch: 0n,
        }),
      ).code,
    ).toBe("PRICE_BOUND");

    // Exact -30% (140,000 on 200,000 where break-even is 87,655) -> PASS; 139,999 -> REJECTED
    expect(
      evaluateListingPriceRecommendation({
        workspaceId: WS_A,
        context: makeContext({ price: 200_000n }),
        pricing: parseRecommendationPricingInput({
          mode: "EXPLICIT_PRICE",
          explicitPrice: "140000",
        }),
        provenance: { source: "OWNER_FORM" },
        workspaceResetEpoch: 0n,
      }).targetPrice,
    ).toBe(140_000n);

    expect(
      captureAppError(() =>
        evaluateListingPriceRecommendation({
          workspaceId: WS_A,
          context: makeContext({ price: 200_000n }),
          pricing: parseRecommendationPricingInput({
            mode: "EXPLICIT_PRICE",
            explicitPrice: "139999",
          }),
          provenance: { source: "OWNER_FORM" },
          workspaceResetEpoch: 0n,
        }),
      ).code,
    ).toBe("PRICE_BOUND");

    // Provider minPrice / maxPrice rejected with 422 PRICE_OUT_OF_RANGE
    expect(
      captureAppError(() =>
        evaluateListingPriceRecommendation({
          workspaceId: WS_A,
          context: makeContext({
            providerConstraints: {
              minPrice: 110_000n,
              maxPrice: 200_000n,
              priceStep: 1_000n,
              currencyCode: "IDR",
              observedAt: NOW,
              source: "PROVIDER_ADAPTER",
            },
          }),
          pricing: parseRecommendationPricingInput({ mode: "TARGET_MARGIN", targetMargin: "0.15" }),
          provenance: { source: "OWNER_FORM" },
          workspaceResetEpoch: 0n,
        }),
      ).code,
    ).toBe("PRICE_OUT_OF_RANGE");
  });

  it("V04–V08 & A06: fails closed on INCOMPLETE cost, null fee, unsupported capability, stale listing, preserves ESTIMATED assumptions, and preserves per-listing batch outcomes", () => {
    // ESTIMATED preserves assumptions and flags isEstimatedCost=true
    const estimated = evaluateListingPriceRecommendation({
      workspaceId: WS_A,
      context: makeContext({ completeness: "ESTIMATED" }),
      pricing: parseRecommendationPricingInput({ mode: "TARGET_MARGIN", targetMargin: "0.15" }),
      provenance: { source: "OWNER_FORM" },
      workspaceResetEpoch: 0n,
    });
    expect(estimated.isEstimatedCost).toBe(true);
    expect(estimated.costCompleteness).toBe("ESTIMATED");
    expect(estimated.assumptions["costAssumptions"]).toEqual({
      packaging: "Estimasi polymailer",
    });

    // Batch with 1 valid listing (LISTING_A) and 1 INCOMPLETE listing (LISTING_B) -> preserves BOTH outcomes (A06)
    const contexts = new Map<string, RecommendationListingContext>([
      [LISTING_A, makeContext({ listingId: LISTING_A })],
      [LISTING_B, makeContext({ listingId: LISTING_B, completeness: "INCOMPLETE", cogs: null })],
    ]);

    const batch = evaluateBatchPriceRecommendations({
      workspaceId: WS_A,
      listingIds: [LISTING_A, LISTING_B],
      contextsByListingId: contexts,
      pricing: parseRecommendationPricingInput({ mode: "TARGET_MARGIN", targetMargin: "0.15" }),
      provenance: { source: "FIXED_WORKFLOW" },
      workspaceResetEpoch: 0n,
    });

    expect(batch).toHaveLength(2);
    expect(batch[0]?.outcome).toBe("READY");
    expect(batch[1]?.outcome).toBe("REJECTED");
    if (batch[1]?.outcome === "REJECTED") {
      expect(batch[1].errorCode).toBe("COST_INCOMPLETE");
    }

    // Null fee rate -> 422 COST_INCOMPLETE (ADR-007)
    expect(
      captureAppError(() =>
        evaluateListingPriceRecommendation({
          workspaceId: WS_A,
          context: makeContext({ feeRate: null }),
          pricing: parseRecommendationPricingInput({ mode: "TARGET_MARGIN", targetMargin: "0.15" }),
          provenance: { source: "OWNER_FORM" },
          workspaceResetEpoch: 0n,
        }),
      ).code,
    ).toBe("COST_INCOMPLETE");

    // Missing UPDATE_PRICE capability -> 422 CAPABILITY_UNAVAILABLE
    expect(
      captureAppError(() =>
        evaluateListingPriceRecommendation({
          workspaceId: WS_A,
          context: makeContext({ capabilities: ["LIST_PRODUCTS", "GET_PRICE"] }),
          pricing: parseRecommendationPricingInput({ mode: "TARGET_MARGIN", targetMargin: "0.15" }),
          provenance: { source: "OWNER_FORM" },
          workspaceResetEpoch: 0n,
        }),
      ).code,
    ).toBe("CAPABILITY_UNAVAILABLE");

    // STALE listing freshness -> 422 STALE_DATA
    expect(
      captureAppError(() =>
        evaluateListingPriceRecommendation({
          workspaceId: WS_A,
          context: makeContext({ freshness: "STALE" }),
          pricing: parseRecommendationPricingInput({ mode: "TARGET_MARGIN", targetMargin: "0.15" }),
          provenance: { source: "OWNER_FORM" },
          workspaceResetEpoch: 0n,
        }),
      ).code,
    ).toBe("STALE_DATA");

    // Cross-workspace context -> 404 NOT_FOUND
    expect(
      captureAppError(() =>
        evaluateListingPriceRecommendation({
          workspaceId: WS_A,
          context: makeContext({ workspaceId: WS_B }),
          pricing: parseRecommendationPricingInput({ mode: "TARGET_MARGIN", targetMargin: "0.15" }),
          provenance: { source: "OWNER_FORM" },
          workspaceResetEpoch: 0n,
        }),
      ).code,
    ).toBe("NOT_FOUND");
  });

  it("A05: evaluateRecommendationStaleness detects price, cost, fee, capability, resetEpoch, and optional expiry changes", () => {
    const baseCtx = makeContext();
    const persisted: PersistedPriceRecommendationRecord = {
      id: "70000000-0000-4000-8000-000000000001",
      workspaceId: WS_A,
      listingId: LISTING_A,
      productId: PROD_A,
      agentRunId: null,
      mode: "TARGET_MARGIN",
      targetMarginPct: parseDecimalRate("0.15"),
      explicitPrice: null,
      relativePricePct: null,
      expectedPrice: 100_000n,
      targetPrice: 108_000n,
      feeRate: parseDecimalRate("0.19"),
      unitCost: 71_000n,
      currentContribution: 10_000n,
      targetContribution: 16_480n,
      currentMargin: parseDecimalRate("0.10"),
      targetMargin: parseDecimalRate("0.152593"),
      monthlyUnitsScaled: null,
      monthlyDelta: null,
      costVersion: 1,
      snapshotVersion: 1,
      costCompleteness: "COMPLETE",
      currencyCode: "IDR",
      assumptions: {},
      riskScenarios: [],
      inputProvenance: { resetEpoch: "0" },
      status: "READY",
      expiresAt: null,
      createdAt: NOW,
    };

    // Fresh snapshot with null expiresAt -> NOT stale, NOT expired
    const fresh = evaluateRecommendationStaleness({
      recommendation: persisted,
      currentContext: baseCtx,
      currentWorkspaceResetEpoch: 0n,
      now: NOW,
    });
    expect(fresh.isStale).toBe(false);
    expect(fresh.isExpired).toBe(false);

    // Listing price moved -> stale
    const priceChanged = evaluateRecommendationStaleness({
      recommendation: persisted,
      currentContext: makeContext({ price: 102_000n }),
      currentWorkspaceResetEpoch: 0n,
      now: NOW,
    });
    expect(priceChanged.isStale).toBe(true);
    expect(priceChanged.reasons).toContain("listing_price_changed");

    // Connection fee changed -> stale
    const feeChanged = evaluateRecommendationStaleness({
      recommendation: persisted,
      currentContext: makeContext({ feeRate: "0.21" }),
      currentWorkspaceResetEpoch: 0n,
      now: NOW,
    });
    expect(feeChanged.isStale).toBe(true);
    expect(feeChanged.reasons).toContain("connection_fee_rate_changed");

    // Workspace reset epoch bumped -> stale
    const epochChanged = evaluateRecommendationStaleness({
      recommendation: persisted,
      currentContext: baseCtx,
      currentWorkspaceResetEpoch: 1n,
      now: NOW,
    });
    expect(epochChanged.isStale).toBe(true);
    expect(epochChanged.reasons).toContain("workspace_reset_epoch_changed");
  });

  it("CP06-F01: enforces FRESH allowlist across FRESH, STALE, UNKNOWN, and CONFLICT in both generation and staleness", () => {
    const pricing = parseRecommendationPricingInput({
      mode: "TARGET_MARGIN",
      targetMargin: "0.15",
    });

    // FRESH is accepted
    const freshRec = evaluateListingPriceRecommendation({
      workspaceId: WS_A,
      context: makeContext({ freshness: "FRESH" }),
      pricing,
      provenance: { source: "OWNER_FORM" },
      workspaceResetEpoch: 0n,
    });
    expect(freshRec.targetPrice).toBe(108_000n);

    // STALE, UNKNOWN, and CONFLICT MUST all be rejected with 422 STALE_DATA
    for (const nonFresh of ["STALE", "UNKNOWN", "CONFLICT"] as const) {
      const err = captureAppError(() =>
        evaluateListingPriceRecommendation({
          workspaceId: WS_A,
          context: makeContext({ freshness: nonFresh }),
          pricing,
          provenance: { source: "OWNER_FORM" },
          workspaceResetEpoch: 0n,
        }),
      );
      expect(err.code).toBe("STALE_DATA");
      expect(err.statusCode).toBe(422);
    }

    // Persisted READY recommendation MUST become stale when listing freshness changes to STALE, UNKNOWN, or CONFLICT
    const persisted: PersistedPriceRecommendationRecord = {
      id: "70000000-0000-4000-8000-000000000009",
      workspaceId: WS_A,
      listingId: LISTING_A,
      productId: PROD_A,
      agentRunId: null,
      mode: "TARGET_MARGIN",
      targetMarginPct: parseDecimalRate("0.15"),
      explicitPrice: null,
      relativePricePct: null,
      expectedPrice: 100_000n,
      targetPrice: 108_000n,
      feeRate: parseDecimalRate("0.19"),
      unitCost: 71_000n,
      currentContribution: 10_000n,
      targetContribution: 16_480n,
      currentMargin: parseDecimalRate("0.10"),
      targetMargin: parseDecimalRate("0.152593"),
      monthlyUnitsScaled: null,
      monthlyDelta: null,
      costVersion: 1,
      snapshotVersion: 1,
      costCompleteness: "COMPLETE",
      currencyCode: "IDR",
      assumptions: {},
      riskScenarios: [],
      inputProvenance: { resetEpoch: "0" },
      status: "READY",
      expiresAt: null,
      createdAt: NOW,
    };

    for (const nonFresh of ["STALE", "UNKNOWN", "CONFLICT"] as const) {
      const assessment = evaluateRecommendationStaleness({
        recommendation: persisted,
        currentContext: makeContext({ freshness: nonFresh }),
        currentWorkspaceResetEpoch: 0n,
        now: NOW,
      });
      expect(assessment.isStale).toBe(true);
      expect(assessment.reasons).toContain("listing_freshness_not_fresh");
    }
  });

  it("CP06-F04: retains breakEvenDropRate, monthly contributions, and volumeObservedAt in assumptions JSONB (or null when unavailable)", () => {
    const withSales = evaluateListingPriceRecommendation({
      workspaceId: WS_A,
      context: makeContext({
        latestMonthlySalesStat: {
          id: "90000000-0000-4000-8000-000000000001",
          workspaceId: WS_A,
          listingId: LISTING_A,
          periodStart: "2026-11-01",
          periodEnd: "2026-11-30",
          periodType: "MONTH",
          unitsScaled: 30_000n,
          source: "PROVIDER_SYNC",
          sourceReference: "sync-2026-11",
          observedAt: NOW,
          isEstimated: false,
        },
      }),
      pricing: parseRecommendationPricingInput({ mode: "TARGET_MARGIN", targetMargin: "0.15" }),
      provenance: { source: "OWNER_FORM" },
      workspaceResetEpoch: 0n,
    });

    // Must be JSON-serializable (no raw BigInt) with exact decimal-string representations
    expect(() => JSON.stringify(withSales.assumptions)).not.toThrow();
    expect(withSales.assumptions["breakEvenDropRate"]).toBe("0.393204");
    expect(withSales.assumptions["currentMonthlyContributionIdr"]).toBe("300000");
    expect(withSales.assumptions["targetMonthlyContributionIdr"]).toBe("494400");
    expect(withSales.assumptions["volumeObservedAt"]).toBe(NOW.toISOString());
    expect(typeof withSales.assumptions["riskDisclaimer"]).toBe("string");

    // Missing volume preserves explicit null (never fabricates "0")
    const withoutSales = evaluateListingPriceRecommendation({
      workspaceId: WS_A,
      context: makeContext({ latestMonthlySalesStat: null }),
      pricing: parseRecommendationPricingInput({ mode: "TARGET_MARGIN", targetMargin: "0.15" }),
      provenance: { source: "OWNER_FORM" },
      workspaceResetEpoch: 0n,
    });
    expect(() => JSON.stringify(withoutSales.assumptions)).not.toThrow();
    expect(withoutSales.assumptions["breakEvenDropRate"]).toBeNull();
    expect(withoutSales.assumptions["currentMonthlyContributionIdr"]).toBeNull();
    expect(withoutSales.assumptions["targetMonthlyContributionIdr"]).toBeNull();
    expect(withoutSales.assumptions["volumeObservedAt"]).toBeNull();
  });

  it("CP06-F05: validates provider bounds (min==max, min>max, zero/negative min/max/step, optional step) and flags invalid constraints in staleness", () => {
    const explicit108k = parseRecommendationPricingInput({
      mode: "EXPLICIT_PRICE",
      explicitPrice: "108000",
    });

    // Valid bounds with optional null step
    expect(
      evaluateListingPriceRecommendation({
        workspaceId: WS_A,
        context: makeContext({
          providerConstraints: {
            minPrice: 1_000n,
            maxPrice: 1_000_000n,
            priceStep: null,
            currencyCode: "IDR",
            observedAt: NOW,
            source: "EXPLICIT_CONSTRAINT",
          },
        }),
        pricing: explicit108k,
        provenance: { source: "OWNER_FORM" },
        workspaceResetEpoch: 0n,
      }).targetPrice,
    ).toBe(108_000n);

    // Valid exact single-point bound: min === max === targetPrice
    expect(
      evaluateListingPriceRecommendation({
        workspaceId: WS_A,
        context: makeContext({
          providerConstraints: {
            minPrice: 108_000n,
            maxPrice: 108_000n,
            priceStep: 1_000n,
            currencyCode: "IDR",
            observedAt: NOW,
            source: "EXPLICIT_CONSTRAINT",
          },
        }),
        pricing: explicit108k,
        provenance: { source: "OWNER_FORM" },
        workspaceResetEpoch: 0n,
      }).targetPrice,
    ).toBe(108_000n);

    // Malformed / contradictory provider constraints MUST fail closed with 422 CAPABILITY_UNAVAILABLE
    const invalidCases: readonly RecommendationListingContext["providerConstraints"][] = [
      {
        minPrice: 200_000n,
        maxPrice: 100_000n,
        priceStep: 1_000n,
        currencyCode: "IDR",
        observedAt: NOW,
        source: "EXPLICIT_CONSTRAINT",
      },
      {
        minPrice: 0n,
        maxPrice: 1_000_000n,
        priceStep: 1_000n,
        currencyCode: "IDR",
        observedAt: NOW,
        source: "EXPLICIT_CONSTRAINT",
      },
      {
        minPrice: -1_000n,
        maxPrice: 1_000_000n,
        priceStep: 1_000n,
        currencyCode: "IDR",
        observedAt: NOW,
        source: "EXPLICIT_CONSTRAINT",
      },
      {
        minPrice: 1_000n,
        maxPrice: 0n,
        priceStep: 1_000n,
        currencyCode: "IDR",
        observedAt: NOW,
        source: "EXPLICIT_CONSTRAINT",
      },
      {
        minPrice: 1_000n,
        maxPrice: -500n,
        priceStep: 1_000n,
        currencyCode: "IDR",
        observedAt: NOW,
        source: "EXPLICIT_CONSTRAINT",
      },
      {
        minPrice: 1_000n,
        maxPrice: 1_000_000n,
        priceStep: 0n,
        currencyCode: "IDR",
        observedAt: NOW,
        source: "EXPLICIT_CONSTRAINT",
      },
      {
        minPrice: 1_000n,
        maxPrice: 1_000_000n,
        priceStep: -100n,
        currencyCode: "IDR",
        observedAt: NOW,
        source: "EXPLICIT_CONSTRAINT",
      },
    ];

    for (const badConstraints of invalidCases) {
      const err = captureAppError(() =>
        evaluateListingPriceRecommendation({
          workspaceId: WS_A,
          context: makeContext({ providerConstraints: badConstraints }),
          pricing: explicit108k,
          provenance: { source: "OWNER_FORM" },
          workspaceResetEpoch: 0n,
        }),
      );
      expect(err.code).toBe("CAPABILITY_UNAVAILABLE");
      expect(err.statusCode).toBe(422);
    }

    // Staleness evaluation MUST NOT silently skip invalid step or invalid bounds
    const persisted: PersistedPriceRecommendationRecord = {
      id: "70000000-0000-4000-8000-000000000010",
      workspaceId: WS_A,
      listingId: LISTING_A,
      productId: PROD_A,
      agentRunId: null,
      mode: "TARGET_MARGIN",
      targetMarginPct: parseDecimalRate("0.15"),
      explicitPrice: null,
      relativePricePct: null,
      expectedPrice: 100_000n,
      targetPrice: 108_000n,
      feeRate: parseDecimalRate("0.19"),
      unitCost: 71_000n,
      currentContribution: 10_000n,
      targetContribution: 16_480n,
      currentMargin: parseDecimalRate("0.10"),
      targetMargin: parseDecimalRate("0.152593"),
      monthlyUnitsScaled: null,
      monthlyDelta: null,
      costVersion: 1,
      snapshotVersion: 1,
      costCompleteness: "COMPLETE",
      currencyCode: "IDR",
      assumptions: {},
      riskScenarios: [],
      inputProvenance: { resetEpoch: "0" },
      status: "READY",
      expiresAt: null,
      createdAt: NOW,
    };

    const invalidStepStale = evaluateRecommendationStaleness({
      recommendation: persisted,
      currentContext: makeContext({
        providerConstraints: {
          minPrice: 1_000n,
          maxPrice: 1_000_000n,
          priceStep: 0n,
          currencyCode: "IDR",
          observedAt: NOW,
          source: "EXPLICIT_CONSTRAINT",
        },
      }),
      currentWorkspaceResetEpoch: 0n,
      now: NOW,
    });
    expect(invalidStepStale.isStale).toBe(true);
    expect(invalidStepStale.reasons).toContain("provider_price_step_invalid");

    const invertedBoundsStale = evaluateRecommendationStaleness({
      recommendation: persisted,
      currentContext: makeContext({
        providerConstraints: {
          minPrice: 200_000n,
          maxPrice: 100_000n,
          priceStep: 1_000n,
          currencyCode: "IDR",
          observedAt: NOW,
          source: "EXPLICIT_CONSTRAINT",
        },
      }),
      currentWorkspaceResetEpoch: 0n,
      now: NOW,
    });
    expect(invertedBoundsStale.isStale).toBe(true);
    expect(invertedBoundsStale.reasons).toContain("provider_price_bounds_invalid");
  });
});
