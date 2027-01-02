import { z } from "zod";

import {
  computeCatalogListingProfitability,
  type CatalogNestedListingRecord,
} from "../catalog/catalog-contracts";
import type { ProductCostRecord } from "../catalog/cost-dto";
import {
  decimalRateStringSchema,
  formatDecimalRate,
  parseDecimalRate,
  type DecimalRate,
} from "../money/decimal-rate";
import { formatIdrToString, idrStringSchema, type IdrAmount } from "../money/money-idr";
import {
  computeWeightedAggregateMargin,
  evaluateListingProfitability,
  type WeightedAggregateMarginItem,
} from "./profitability";

/**
 * Monthly sales value and contribution for the Beranda chart (`FR-CORE-005`, `GET /api/summary/monthly`).
 *
 * Every month is a volume-weighted aggregate (`MVP_CORE_MAXIMIZATION.md §4.7`) of the units sold in
 * that month at the CURRENT price, cost and fee rate. Historic prices are not stored, so the figures
 * are estimates and must be labelled as such. Both sums always cover the same listings.
 */
export const MONTHLY_PERFORMANCE_MONTHS = 6;

export const MONTHLY_PERFORMANCE_DISCLAIMER =
  "Dihitung dari jumlah terjual tiap bulan dengan harga dan modal sekarang, jadi bukan uang yang sudah diterima.";

export const getMonthlyPerformanceQuerySchema = z
  .object({ connectionId: z.string().uuid().optional() })
  .strict();

export type GetMonthlyPerformanceQuery = z.infer<typeof getMonthlyPerformanceQuerySchema>;

export const monthlyPerformancePointDtoSchema = z
  .object({
    month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
    /** `null` when the month has no sales data. Missing data is never reported as zero. */
    salesValue: idrStringSchema.nullable(),
    contribution: idrStringSchema.nullable(),
    margin: decimalRateStringSchema.nullable(),
  })
  .strict();

export type MonthlyPerformancePointDto = z.infer<typeof monthlyPerformancePointDtoSchema>;

export const monthlyPerformanceResponseDtoSchema = z
  .object({
    currencyCode: z.literal("IDR"),
    period: z.literal("MONTH"),
    /** Oldest first, one entry per calendar month between the first and last month with data. */
    points: z.array(monthlyPerformancePointDtoSchema).max(MONTHLY_PERFORMANCE_MONTHS),
    includedListingCount: z.number().int().min(0),
    /** Listings with sales data whose contribution cannot be computed (cost, price or fee missing). */
    excludedListingCount: z.number().int().min(0),
    isEstimate: z.literal(true),
    disclaimer: z.string().min(1),
    asOf: z.string().datetime({ offset: true }),
  })
  .strict();

export type MonthlyPerformanceResponseDto = z.infer<typeof monthlyPerformanceResponseDtoSchema>;

export interface MonthlyUnitsRecord {
  /** `YYYY-MM-DD` */
  readonly periodStart: string;
  /** `YYYY-MM-DD` */
  readonly periodEnd: string;
  /** Units sold scaled by `10^3` (`NUMERIC(18,3)`). */
  readonly unitsScaled: bigint;
}

export interface MonthlyPerformanceListing {
  readonly listing: CatalogNestedListingRecord;
  readonly latestCost: ProductCostRecord | null;
  readonly feeRate: string | null;
  readonly months: readonly MonthlyUnitsRecord[];
}

export interface MonthlyPerformanceReadPort {
  /** Returns `null` when `connectionId` does not belong to the workspace. */
  loadMonthlyPerformance(
    workspaceId: string,
    input: {
      readonly connectionId: string | null;
      /** First day of the oldest month to read, `YYYY-MM-DD`. */
      readonly from: string;
      /** Only periods that ended before this day, `YYYY-MM-DD`. */
      readonly before: string;
    },
  ): Promise<readonly MonthlyPerformanceListing[] | null>;
}

/** The last `MONTHLY_PERFORMANCE_MONTHS` finished calendar months (UTC, like the stored periods). */
export function monthlyPerformanceWindow(now: Date): {
  readonly from: string;
  readonly before: string;
} {
  const from = new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - MONTHLY_PERFORMANCE_MONTHS, 1),
  );
  const before = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  return { from: from.toISOString().slice(0, 10), before: before.toISOString().slice(0, 10) };
}

function nextMonth(month: string): string {
  const [year = 0, index = 1] = month.split("-").map(Number);
  return new Date(Date.UTC(year, index, 1)).toISOString().slice(0, 7);
}

function exactContributionOf({
  listing,
  latestCost,
  feeRate,
}: MonthlyPerformanceListing): bigint | null {
  // Same eligibility as `GET /api/products`, so the chart and the catalog never disagree.
  const { eligible } = computeCatalogListingProfitability(listing, latestCost, feeRate);
  if (!eligible || !latestCost || listing.price === null || feeRate === null) return null;
  return evaluateListingProfitability({
    sellingPrice: listing.price,
    costRecord: latestCost,
    effectiveFeeRate: parseDecimalRate(feeRate, "connection.feeRate"),
    listingCurrencyCode: listing.currencyCode,
  }).current.exactContributionScaled;
}

export interface MonthlyPerformancePoint {
  readonly month: string;
  readonly salesValue: IdrAmount | null;
  readonly contribution: IdrAmount | null;
  readonly margin: DecimalRate | null;
}

export function computeMonthlyPerformance(listings: readonly MonthlyPerformanceListing[]): {
  readonly points: readonly MonthlyPerformancePoint[];
  readonly includedListingCount: number;
  readonly excludedListingCount: number;
} {
  const byMonth = new Map<string, WeightedAggregateMarginItem[]>();
  let includedListingCount = 0;
  let excludedListingCount = 0;

  for (const entry of listings) {
    // A period that spans two calendar months cannot be assigned to either of them.
    const months = entry.months.filter(
      ({ periodStart, periodEnd }) => periodStart.slice(0, 7) === periodEnd.slice(0, 7),
    );
    if (months.length === 0) continue;
    const exactContributionScaled = exactContributionOf(entry);
    if (exactContributionScaled === null || entry.listing.price === null) {
      excludedListingCount += 1;
      continue;
    }
    includedListingCount += 1;
    for (const { periodStart, unitsScaled } of months) {
      const month = periodStart.slice(0, 7);
      const items = byMonth.get(month) ?? [];
      items.push({
        listingId: entry.listing.id,
        sellingPrice: entry.listing.price,
        exactContributionScaled,
        unitsScaled,
        currencyCode: entry.listing.currencyCode,
        periodType: "MONTH",
      });
      byMonth.set(month, items);
    }
  }

  const known = [...byMonth.keys()].sort();
  const points: MonthlyPerformancePoint[] = [];
  const last = known.at(-1);
  for (let month = known[0]; month && last && month <= last; month = nextMonth(month)) {
    // Rupiah totals stay comparable across product units, so units need not match.
    const aggregate = computeWeightedAggregateMargin({
      items: byMonth.get(month) ?? [],
      requireCompatibleUnits: false,
    });
    points.push({
      month,
      salesValue: aggregate.aggregateSalesValue,
      contribution: aggregate.aggregateContribution,
      margin: aggregate.aggregateMargin,
    });
  }
  return { points, includedListingCount, excludedListingCount };
}

export function toMonthlyPerformanceResponseDto(
  result: ReturnType<typeof computeMonthlyPerformance>,
  now: Date,
): MonthlyPerformanceResponseDto {
  return {
    currencyCode: "IDR",
    period: "MONTH",
    points: result.points.map(({ month, salesValue, contribution, margin }) => ({
      month,
      salesValue: salesValue === null ? null : formatIdrToString(salesValue),
      contribution: contribution === null ? null : formatIdrToString(contribution),
      margin: margin === null ? null : formatDecimalRate(margin),
    })),
    includedListingCount: result.includedListingCount,
    excludedListingCount: result.excludedListingCount,
    isEstimate: true,
    disclaimer: MONTHLY_PERFORMANCE_DISCLAIMER,
    asOf: now.toISOString(),
  };
}
