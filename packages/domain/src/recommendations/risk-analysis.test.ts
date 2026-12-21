import { describe, expect, it } from "vitest";

import { formatDecimalRate } from "../money/decimal-rate";
import { aggregateCompatibleMonthlyImpact, analyzeListingRiskSensitivity } from "./risk-analysis";
import { parseSalesUnitsToScaled, type ListingSalesStatSnapshot } from "./recommendation-contracts";

const WS_A = "20000000-0000-4000-8000-000000000001";
const WS_B = "20000000-0000-4000-8000-000000000002";
const L_KAOS_A = "50000000-0000-4000-8000-000000000001";
const L_KAOS_B = "50000000-0000-4000-8000-000000000002";
const L_KEMEJA_A = "50000000-0000-4000-8000-000000000003";
const L_HOODIE_B = "50000000-0000-4000-8000-000000000004";
const OBS_AT = new Date("2026-12-20T00:00:00.000Z");

function makeMonthlyStat(
  listingId: string,
  units: string,
  overrides: Partial<ListingSalesStatSnapshot> = {},
): ListingSalesStatSnapshot {
  return {
    id: `90000000-0000-4000-8000-${listingId.slice(-12)}`,
    workspaceId: WS_A,
    listingId,
    periodStart: "2026-11-01",
    periodEnd: "2026-11-30",
    periodType: "MONTH",
    unitsScaled: parseSalesUnitsToScaled(units),
    source: "PROVIDER_SYNC",
    sourceReference: "sync-2026-11",
    observedAt: OBS_AT,
    isEstimated: false,
    ...overrides,
  };
}

describe("CORE-06 CP-03 — Deterministic Risk Sensitivity Analysis (BUSINESS_RULES §10–11)", () => {
  it("matches BUSINESS_RULES §11.1–11.2 synthetic dataset exactly (Kaos A/B, Kemeja A, Hoodie B -> Total Rp526.500)", () => {
    const kaosA = analyzeListingRiskSensitivity({
      workspaceId: WS_A,
      listingId: L_KAOS_A,
      currencyCode: "IDR",
      currentContributionPerUnit: 10_000n,
      targetContributionPerUnit: 16_480n,
      salesStat: makeMonthlyStat(L_KAOS_A, "30"),
    });
    expect(kaosA.available).toBe(true);
    expect(kaosA.isSensitivitySimulation).toBe(true);
    expect(kaosA.currentMonthlyContribution).toBe(300_000n);
    expect(kaosA.targetMonthlyContribution).toBe(494_400n);
    expect(kaosA.monthlyDelta).toBe(194_400n);
    // 1 - (10000 / 16480) = 0.393204 (39.32% volume drop break-even)
    expect(kaosA.breakEvenDropRate).not.toBeNull();
    expect(formatDecimalRate(kaosA.breakEvenDropRate!)).toBe("0.393204");

    // Verify 0%, -20%, -40% sensitivity scenarios on Kaos A
    expect(kaosA.scenarios).toHaveLength(3);
    // 0% drop: 30 units * 16480 = 494400, delta = +194400
    expect(kaosA.scenarios[0]?.scenarioUnits).toBe("30");
    expect(kaosA.scenarios[0]?.scenarioMonthlyContribution).toBe(494_400n);
    expect(kaosA.scenarios[0]?.scenarioMonthlyDelta).toBe(194_400n);
    // -20% drop: 24 units * 16480 = 395520, delta = +95520
    expect(kaosA.scenarios[1]?.scenarioUnits).toBe("24");
    expect(kaosA.scenarios[1]?.scenarioMonthlyContribution).toBe(395_520n);
    expect(kaosA.scenarios[1]?.scenarioMonthlyDelta).toBe(95_520n);
    // -40% drop: 18 units * 16480 = 296640, delta = -3360 (just past 39.32% break-even!)
    expect(kaosA.scenarios[2]?.scenarioUnits).toBe("18");
    expect(kaosA.scenarios[2]?.scenarioMonthlyContribution).toBe(296_640n);
    expect(kaosA.scenarios[2]?.scenarioMonthlyDelta).toBe(-3_360n);
    expect(kaosA.scenarios[2]?.isSensitivitySimulation).toBe(true);

    const kaosB = analyzeListingRiskSensitivity({
      workspaceId: WS_A,
      listingId: L_KAOS_B,
      currencyCode: "IDR",
      currentContributionPerUnit: 10_000n,
      targetContributionPerUnit: 16_480n,
      salesStat: makeMonthlyStat(L_KAOS_B, "20"),
    });
    expect(kaosB.monthlyDelta).toBe(129_600n);

    const kemejaA = analyzeListingRiskSensitivity({
      workspaceId: WS_A,
      listingId: L_KEMEJA_A,
      currencyCode: "IDR",
      currentContributionPerUnit: 16_650n,
      targetContributionPerUnit: 30_420n,
      salesStat: makeMonthlyStat(L_KEMEJA_A, "10"),
    });
    expect(kemejaA.monthlyDelta).toBe(137_700n);

    const hoodieB = analyzeListingRiskSensitivity({
      workspaceId: WS_A,
      listingId: L_HOODIE_B,
      currencyCode: "IDR",
      currentContributionPerUnit: 11_920n,
      targetContributionPerUnit: 24_880n,
      salesStat: makeMonthlyStat(L_HOODIE_B, "5"),
    });
    expect(hoodieB.monthlyDelta).toBe(64_800n);

    // Aggregate all 4 compatible monthly listings -> Total Rp526.500
    const agg = aggregateCompatibleMonthlyImpact([kaosA, kaosB, kemejaA, hoodieB]);
    expect(agg.includedCount).toBe(4);
    expect(agg.excludedWithoutValidVolumeCount).toBe(0);
    expect(agg.totalMonthlyDelta).toBe(526_500n);
    expect(agg.isSensitivitySimulation).toBe(true);
  });

  it("never treats missing volume as zero and refuses silent DAY/WEEK conversion or unknown sources", () => {
    const missing = analyzeListingRiskSensitivity({
      workspaceId: WS_A,
      listingId: L_KAOS_A,
      currencyCode: "IDR",
      currentContributionPerUnit: 10_000n,
      targetContributionPerUnit: 16_480n,
      salesStat: null,
    });
    expect(missing.available).toBe(false);
    expect(missing.monthlyDelta).toBeNull();
    expect(missing.baselineMonthlyUnits).toBeNull();
    expect(missing.scenarios).toHaveLength(0);

    const weekly = analyzeListingRiskSensitivity({
      workspaceId: WS_A,
      listingId: L_KAOS_A,
      currencyCode: "IDR",
      currentContributionPerUnit: 10_000n,
      targetContributionPerUnit: 16_480n,
      salesStat: makeMonthlyStat(L_KAOS_A, "7", { periodType: "WEEK" }),
    });
    expect(weekly.available).toBe(false);
    expect(weekly.monthlyDelta).toBeNull();

    const unknownSource = analyzeListingRiskSensitivity({
      workspaceId: WS_A,
      listingId: L_KAOS_A,
      currencyCode: "IDR",
      currentContributionPerUnit: 10_000n,
      targetContributionPerUnit: 16_480n,
      salesStat: makeMonthlyStat(L_KAOS_A, "30", { source: "UNKNOWN" }),
    });
    expect(unknownSource.available).toBe(false);

    const crossTenant = analyzeListingRiskSensitivity({
      workspaceId: WS_A,
      listingId: L_KAOS_A,
      currencyCode: "IDR",
      currentContributionPerUnit: 10_000n,
      targetContributionPerUnit: 16_480n,
      salesStat: makeMonthlyStat(L_KAOS_A, "30", { workspaceId: WS_B }),
    });
    expect(crossTenant.available).toBe(false);

    // Aggregation excludes unavailable listings explicitly instead of inventing 0
    const agg = aggregateCompatibleMonthlyImpact([missing, weekly]);
    expect(agg.includedCount).toBe(0);
    expect(agg.excludedWithoutValidVolumeCount).toBe(2);
    expect(agg.totalMonthlyDelta).toBeNull();
  });

  it("handles zero/non-positive contribution denominator safely by returning breakEvenDropRate = null", () => {
    // At exact break-even targetContribution = 0 -> denominator is 0, must NOT divide by zero
    const atBreakEven = analyzeListingRiskSensitivity({
      workspaceId: WS_A,
      listingId: L_KAOS_A,
      currencyCode: "IDR",
      currentContributionPerUnit: 10_000n,
      targetContributionPerUnit: 0n,
      salesStat: makeMonthlyStat(L_KAOS_A, "30"),
    });
    expect(atBreakEven.available).toBe(true);
    expect(atBreakEven.breakEvenDropRate).toBeNull();
    expect(atBreakEven.monthlyDelta).toBe(-300_000n);

    // Loss-making baseline (currentContribution < 0) -> breakEvenDropRate = null
    const lossBaseline = analyzeListingRiskSensitivity({
      workspaceId: WS_A,
      listingId: L_KAOS_A,
      currencyCode: "IDR",
      currentContributionPerUnit: -5_000n,
      targetContributionPerUnit: 10_000n,
      salesStat: makeMonthlyStat(L_KAOS_A, "30", { isEstimated: true }),
    });
    expect(lossBaseline.available).toBe(true);
    expect(lossBaseline.isEstimatedVolume).toBe(true);
    expect(lossBaseline.breakEvenDropRate).toBeNull();
    expect(lossBaseline.monthlyDelta).toBe(450_000n);
  });
});
