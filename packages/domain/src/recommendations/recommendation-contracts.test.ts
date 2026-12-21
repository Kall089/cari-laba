import { describe, expect, it } from "vitest";

import { AppError } from "../errors/app-error";
import {
  assertUnambiguousListingSelection,
  createPriceRecommendationsRequestSchema,
  formatScaledSalesUnits,
  parseRecommendationPricingInput,
  parseSalesUnitsToScaled,
} from "./recommendation-contracts";

const L1 = "50000000-0000-4000-8000-000000000001";
const L2 = "50000000-0000-4000-8000-000000000002";

function makeListingIds(count: number): string[] {
  return Array.from({ length: count }, (_, idx) => {
    const suffix = String(idx + 1).padStart(12, "0");
    return `50000000-0000-4000-8000-${suffix}`;
  });
}

describe("CORE-06 CP-01 — Recommendation Domain Contracts & Strict XOR Mode Validation", () => {
  it("accepts each of the 3 pricing modes cleanly with strict XOR schema (A01)", () => {
    const targetReq = createPriceRecommendationsRequestSchema.parse({
      listingIds: [L1],
      pricing: { mode: "TARGET_MARGIN", targetMargin: "0.15" },
      provenance: { source: "OWNER_FORM" },
    });
    const parsedTarget = parseRecommendationPricingInput(targetReq.pricing);
    expect(parsedTarget.mode).toBe("TARGET_MARGIN");
    if (parsedTarget.mode === "TARGET_MARGIN") {
      expect(parsedTarget.targetMargin.scaled).toBe(150_000n);
    }

    const explicitReq = createPriceRecommendationsRequestSchema.parse({
      listingIds: [L1, L2],
      pricing: { mode: "EXPLICIT_PRICE", explicitPrice: "110000" },
      provenance: { source: "OWNER_FORM", inputSpan: "110000" },
    });
    const parsedExplicit = parseRecommendationPricingInput(explicitReq.pricing);
    expect(parsedExplicit.mode).toBe("EXPLICIT_PRICE");
    if (parsedExplicit.mode === "EXPLICIT_PRICE") {
      expect(parsedExplicit.explicitPrice).toBe(110_000n);
    }

    const relativeUpReq = createPriceRecommendationsRequestSchema.parse({
      listingIds: [L1],
      pricing: { mode: "RELATIVE_PRICE", relativePriceChange: "0.05" },
      provenance: { source: "FIXED_WORKFLOW", workflowConfigId: "wf-1" },
    });
    const parsedRelUp = parseRecommendationPricingInput(relativeUpReq.pricing);
    expect(parsedRelUp.mode).toBe("RELATIVE_PRICE");
    if (parsedRelUp.mode === "RELATIVE_PRICE") {
      expect(parsedRelUp.relativePriceChange.scaled).toBe(50_000n);
    }

    const relativeDownReq = createPriceRecommendationsRequestSchema.parse({
      listingIds: [L1],
      pricing: { mode: "RELATIVE_PRICE", relativePriceChange: "-0.05" },
      provenance: { source: "OWNER_FORM" },
    });
    const parsedRelDown = parseRecommendationPricingInput(relativeDownReq.pricing);
    expect(parsedRelDown.mode).toBe("RELATIVE_PRICE");
    if (parsedRelDown.mode === "RELATIVE_PRICE") {
      expect(parsedRelDown.relativePriceChange.scaled).toBe(-50_000n);
    }
  });

  it("rejects conflicting mode fields, missing mode, unknown fields (workspaceId), and invalid numeric strings (A01, V02)", () => {
    // Mixed fields across modes rejected by .strict()
    expect(
      createPriceRecommendationsRequestSchema.safeParse({
        listingIds: [L1],
        pricing: {
          mode: "TARGET_MARGIN",
          targetMargin: "0.15",
          explicitPrice: "110000",
        },
        provenance: { source: "OWNER_FORM" },
      }).success,
    ).toBe(false);

    // Missing mode
    expect(
      createPriceRecommendationsRequestSchema.safeParse({
        listingIds: [L1],
        pricing: { targetMargin: "0.15" },
        provenance: { source: "OWNER_FORM" },
      }).success,
    ).toBe(false);

    // Forged workspaceId rejected by .strict()
    expect(
      createPriceRecommendationsRequestSchema.safeParse({
        workspaceId: "20000000-0000-4000-8000-000000000001",
        listingIds: [L1],
        pricing: { mode: "TARGET_MARGIN", targetMargin: "0.15" },
        provenance: { source: "OWNER_FORM" },
      }).success,
    ).toBe(false);

    // Float explicitPrice rejected
    expect(
      createPriceRecommendationsRequestSchema.safeParse({
        listingIds: [L1],
        pricing: { mode: "EXPLICIT_PRICE", explicitPrice: "110000.50" },
        provenance: { source: "OWNER_FORM" },
      }).success,
    ).toBe(false);

    // Zero or negative explicitPrice rejected
    expect(
      createPriceRecommendationsRequestSchema.safeParse({
        listingIds: [L1],
        pricing: { mode: "EXPLICIT_PRICE", explicitPrice: "0" },
        provenance: { source: "OWNER_FORM" },
      }).success,
    ).toBe(false);
    expect(
      createPriceRecommendationsRequestSchema.safeParse({
        listingIds: [L1],
        pricing: { mode: "EXPLICIT_PRICE", explicitPrice: "-5000" },
        provenance: { source: "OWNER_FORM" },
      }).success,
    ).toBe(false);
  });

  it("rejects zero relative price change (no-op) and relative price change outside [-0.30, +0.30]", () => {
    let zeroErr: unknown;
    try {
      parseRecommendationPricingInput({ mode: "RELATIVE_PRICE", relativePriceChange: "0" });
    } catch (err) {
      zeroErr = err;
    }
    expect(zeroErr).toBeInstanceOf(AppError);
    expect((zeroErr as AppError).code).toBe("VALIDATION_ERROR");

    for (const outOfBound of ["0.300001", "0.35", "-0.300001", "-0.40"]) {
      let boundErr: unknown;
      try {
        parseRecommendationPricingInput({
          mode: "RELATIVE_PRICE",
          relativePriceChange: outOfBound,
        });
      } catch (err) {
        boundErr = err;
      }
      expect(boundErr).toBeInstanceOf(AppError);
      expect((boundErr as AppError).code).toBe("PRICE_BOUND");
      expect((boundErr as AppError).statusCode).toBe(422);
    }

    // Exact inclusive boundaries -0.30 and +0.30 are accepted at parse layer
    expect(
      parseRecommendationPricingInput({ mode: "RELATIVE_PRICE", relativePriceChange: "0.30" }).mode,
    ).toBe("RELATIVE_PRICE");
    expect(
      parseRecommendationPricingInput({ mode: "RELATIVE_PRICE", relativePriceChange: "-0.30" })
        .mode,
    ).toBe("RELATIVE_PRICE");
  });

  it("enforces listing scope bounds 1..10, rejects 0, rejects > 10 without dropping, and rejects duplicates (A03, V01)", () => {
    expect(
      createPriceRecommendationsRequestSchema.safeParse({
        listingIds: [],
        pricing: { mode: "TARGET_MARGIN", targetMargin: "0.15" },
        provenance: { source: "OWNER_FORM" },
      }).success,
    ).toBe(false);

    expect(
      createPriceRecommendationsRequestSchema.safeParse({
        listingIds: makeListingIds(10),
        pricing: { mode: "TARGET_MARGIN", targetMargin: "0.15" },
        provenance: { source: "OWNER_FORM" },
      }).success,
    ).toBe(true);

    expect(
      createPriceRecommendationsRequestSchema.safeParse({
        listingIds: makeListingIds(11),
        pricing: { mode: "TARGET_MARGIN", targetMargin: "0.15" },
        provenance: { source: "OWNER_FORM" },
      }).success,
    ).toBe(false);

    expect(
      createPriceRecommendationsRequestSchema.safeParse({
        listingIds: [L1, L1],
        pricing: { mode: "TARGET_MARGIN", targetMargin: "0.15" },
        provenance: { source: "OWNER_FORM" },
      }).success,
    ).toBe(false);
  });

  it("rejects ambiguous listing selection without explicit Owner disambiguation (A02)", () => {
    expect(() => assertUnambiguousListingSelection([])).toThrowError(AppError);
    expect(() => assertUnambiguousListingSelection([L1, L2], false)).toThrowError(AppError);
    expect(assertUnambiguousListingSelection([L1], false)).toEqual([L1]);
    expect(assertUnambiguousListingSelection([L1, L2], true)).toEqual([L1, L2]);
    expect(() => assertUnambiguousListingSelection(makeListingIds(11), true)).toThrowError(
      AppError,
    );
  });

  it("parses and formats NUMERIC(18,3) sales units without floating point", () => {
    expect(parseSalesUnitsToScaled("30")).toBe(30_000n);
    expect(parseSalesUnitsToScaled("12.5")).toBe(12_500n);
    expect(parseSalesUnitsToScaled("0.125")).toBe(125n);
    expect(formatScaledSalesUnits(30_000n)).toBe("30");
    expect(formatScaledSalesUnits(12_500n)).toBe("12.5");
    expect(formatScaledSalesUnits(125n)).toBe("0.125");
    expect(() => parseSalesUnitsToScaled("-5")).toThrowError(AppError);
    expect(() => parseSalesUnitsToScaled("10.1234")).toThrowError(AppError);
  });
});
