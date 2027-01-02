import { describe, expect, it } from "vitest";

import type { CatalogNestedListingRecord } from "../catalog/catalog-contracts";
import type { ProductCostRecord } from "../catalog/cost-dto";
import {
  computeMonthlyPerformance,
  monthlyPerformanceResponseDtoSchema,
  monthlyPerformanceWindow,
  toMonthlyPerformanceResponseDto,
  type MonthlyPerformanceListing,
} from "./monthly-performance";

const WORKSPACE = "20000000-0000-4000-8000-000000000001";
const PRODUCT = "40000000-0000-4000-8000-000000000001";

function makeEntry(
  months: readonly (readonly [month: string, units: number])[],
  overrides: {
    readonly listing?: Partial<CatalogNestedListingRecord>;
    readonly cost?: Partial<ProductCostRecord> | null;
    readonly feeRate?: string | null;
  } = {},
): MonthlyPerformanceListing {
  return {
    listing: {
      id: "50000000-0000-4000-8000-000000000001",
      workspaceId: WORKSPACE,
      connectionId: "30000000-0000-4000-8000-000000000001",
      productId: PRODUCT,
      provider: "simulator-a",
      externalListingId: "EXT-1",
      externalVariantId: null,
      variantLabel: null,
      providerSku: null,
      title: null,
      price: 100_000n,
      currencyCode: "IDR",
      stockSnapshot: null,
      status: "ACTIVE",
      freshness: "FRESH",
      observedAt: null,
      requiresReconciliation: false,
      ...overrides.listing,
    },
    latestCost:
      overrides.cost === null
        ? null
        : {
            id: "70000000-0000-4000-8000-000000000001",
            workspaceId: WORKSPACE,
            productId: PRODUCT,
            version: 1,
            cogs: 65_000n,
            packaging: 6_000n,
            sellerDiscount: null,
            adsPerUnit: null,
            returnsPerUnit: null,
            otherFixedPerUnit: null,
            completeness: "COMPLETE",
            source: {},
            assumptions: {},
            currencyCode: "IDR",
            createdBy: null,
            createdAt: new Date("2026-12-20T10:00:00.000Z"),
            ...overrides.cost,
          },
    feeRate: overrides.feeRate === undefined ? "0.19" : overrides.feeRate,
    months: months.map(([month, units]) => ({
      periodStart: `${month}-01`,
      periodEnd: `${month}-28`,
      unitsScaled: BigInt(Math.round(units * 1000)),
    })),
  };
}

describe("computeMonthlyPerformance (FR-CORE-005, §4.7 weighted aggregate)", () => {
  it("multiplies units by the current price and contribution, month by month", () => {
    // P = 100.000, C = 71.000, r = 19% -> contribution 10.000 per unit.
    const { points, includedListingCount, excludedListingCount } = computeMonthlyPerformance([
      makeEntry([
        ["2026-10", 30],
        ["2026-11", 50],
      ]),
    ]);
    expect(points).toEqual([
      expect.objectContaining({
        month: "2026-10",
        salesValue: 3_000_000n,
        contribution: 300_000n,
      }),
      expect.objectContaining({
        month: "2026-11",
        salesValue: 5_000_000n,
        contribution: 500_000n,
      }),
    ]);
    expect(includedListingCount).toBe(1);
    expect(excludedListingCount).toBe(0);
  });

  it("weights the margin by volume instead of averaging percentages", () => {
    const { points } = computeMonthlyPerformance([
      makeEntry([["2026-11", 10]]),
      // P = 200.000, C = 71.000, r = 19% -> contribution 91.000 per unit.
      makeEntry([["2026-11", 1]], { listing: { price: 200_000n } }),
    ]);
    const dto = toMonthlyPerformanceResponseDto(
      { points, includedListingCount: 2, excludedListingCount: 0 },
      new Date("2026-12-02T00:00:00.000Z"),
    );
    // (100.000 + 91.000) / (1.000.000 + 200.000)
    expect(dto.points[0]).toEqual({
      month: "2026-11",
      salesValue: "1200000",
      contribution: "191000",
      margin: "0.159167",
    });
    expect(monthlyPerformanceResponseDtoSchema.safeParse(dto).success).toBe(true);
  });

  it("leaves out listings without a usable cost, price or fee and reports how many", () => {
    const { points, includedListingCount, excludedListingCount } = computeMonthlyPerformance([
      makeEntry([["2026-11", 10]]),
      makeEntry([["2026-11", 10]], { cost: null }),
      makeEntry([["2026-11", 10]], { cost: { cogs: null, completeness: "INCOMPLETE" } }),
      makeEntry([["2026-11", 10]], { listing: { price: null } }),
      makeEntry([["2026-11", 10]], { feeRate: null }),
    ]);
    expect(points).toHaveLength(1);
    expect(points[0]?.salesValue).toBe(1_000_000n);
    expect(includedListingCount).toBe(1);
    expect(excludedListingCount).toBe(4);
  });

  it("keeps a month without data as null, never as zero", () => {
    const { points } = computeMonthlyPerformance([
      makeEntry([
        ["2026-12", 5],
        ["2027-02", 8],
      ]),
    ]);
    expect(points.map(({ month }) => month)).toEqual(["2026-12", "2027-01", "2027-02"]);
    expect(points[1]).toEqual({
      month: "2027-01",
      salesValue: null,
      contribution: null,
      margin: null,
    });
  });

  it("reports a loss as a negative contribution and ignores periods across two months", () => {
    const loss = makeEntry([["2026-11", 10]], { listing: { price: 80_000n } });
    const { points } = computeMonthlyPerformance([
      {
        ...loss,
        months: [
          ...loss.months,
          { periodStart: "2026-11-15", periodEnd: "2026-12-14", unitsScaled: 99_000n },
        ],
      },
    ]);
    // 80.000 * 0,81 - 71.000 = -6.200 per unit
    expect(points).toHaveLength(1);
    expect(points[0]?.contribution).toBe(-62_000n);
  });

  it("returns no points when nothing was sold or nothing can be computed", () => {
    expect(computeMonthlyPerformance([]).points).toEqual([]);
    expect(computeMonthlyPerformance([makeEntry([["2026-11", 3]], { cost: null })]).points).toEqual(
      [],
    );
  });
});

describe("monthlyPerformanceWindow", () => {
  it("covers the six months before the current one, also across a new year", () => {
    expect(monthlyPerformanceWindow(new Date("2027-01-02T03:00:00.000Z"))).toEqual({
      from: "2026-07-01",
      before: "2027-01-01",
    });
  });
});
