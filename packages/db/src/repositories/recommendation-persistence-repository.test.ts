import { Prisma, type PrismaClient } from "@prisma/client";
import {
  formatDecimalRate,
  parseDecimalRate,
  type CreatePriceRecommendationPersistenceInput,
} from "@carilaba/domain";
import { describe, expect, it, vi } from "vitest";

import { PrismaUnitOfWork } from "../unit-of-work";
import {
  parsePgNumericUnits,
  PrismaPriceRecommendationRepository,
} from "./recommendation-persistence-repository";

const WS_A = "20000000-0000-4000-8000-000000000001";
const PROD_A = "40000000-0000-4000-8000-000000000001";
const CONN_A = "30000000-0000-4000-8000-000000000001";
const LISTING_A = "50000000-0000-4000-8000-000000000001";
const REC_A = "70000000-0000-4000-8000-000000000001";
const NOW = new Date("2026-12-21T05:00:00.000Z");

describe("CORE-06 CP-04 — PrismaPriceRecommendationRepository Unit & Contract Tests", () => {
  it("loads tenant-scoped listing, product, connection, latest cost, and monthly sales stat contexts in batched queries", async () => {
    const queryRaw = vi
      .fn()
      // 1st raw query: latest product_costs
      .mockResolvedValueOnce([
        {
          id: "60000000-0000-4000-8000-000000000001",
          workspace_id: WS_A,
          product_id: PROD_A,
          version: 2,
          cogs: 65_000n,
          packaging: 6_000n,
          seller_discount: 0n,
          ads_per_unit: null,
          returns_per_unit: null,
          other_fixed_per_unit: null,
          completeness: "COMPLETE",
          source: { cogs: "OWNER_INPUT", packaging: "OWNER_INPUT", sellerDiscount: "OWNER_INPUT" },
          assumptions: {},
          currency_code: "IDR",
          created_by: "10000000-0000-4000-8000-000000000001",
          created_at: NOW,
        },
      ])
      // 2nd raw query: latest MONTH listing_sales_stats
      .mockResolvedValueOnce([
        {
          id: "80000000-0000-4000-8000-000000000001",
          workspace_id: WS_A,
          listing_id: LISTING_A,
          period_start: new Date("2026-11-01T00:00:00.000Z"),
          period_end: new Date("2026-11-30T00:00:00.000Z"),
          period_type: "MONTH",
          units: new Prisma.Decimal("30.000"),
          source: "PROVIDER_SYNC",
          source_reference: "sync-11",
          observed_at: NOW,
        },
      ]);

    const prisma = {
      marketplaceListing: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: LISTING_A,
            workspaceId: WS_A,
            connectionId: CONN_A,
            productId: PROD_A,
            externalListingId: "EXT-KAOS-01",
            externalVariantId: null,
            variantLabel: null,
            title: "Kaos Polos Hitam",
            price: 100_000n,
            currencyCode: "IDR",
            status: "ACTIVE",
            version: 1,
            freshness: "FRESH",
            observedAt: NOW,
            requiresReconciliation: false,
          },
        ]),
      },
      product: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: PROD_A,
            workspaceId: WS_A,
            name: "Kaos Polos Hitam",
            unit: "pcs",
            status: "ACTIVE",
          },
        ]),
      },
      marketplaceConnection: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: CONN_A,
            workspaceId: WS_A,
            provider: "simulator-a",
            displayName: "Toko Simulator A",
            isSimulator: true,
            status: "CONNECTED",
            feeRate: new Prisma.Decimal("0.190000"),
            capabilities: ["LIST_PRODUCTS", "GET_PRICE", "UPDATE_PRICE"],
          },
        ]),
      },
      listingReservation: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      $queryRaw: queryRaw,
    } as unknown as PrismaClient;

    const repo = new PrismaPriceRecommendationRepository(prisma);
    const map = await repo.loadListingContextsForRecommendation(WS_A, [LISTING_A]);

    expect(map.size).toBe(1);
    const ctx = map.get(LISTING_A)!;
    expect(ctx.listing.price).toBe(100_000n);
    expect(ctx.listing.requiresReconciliation).toBe(false);
    expect(ctx.activeExecutionReservation).toBeNull();
    expect(ctx.latestCost?.version).toBe(2);
    expect(ctx.latestCost?.cogs).toBe(65_000n);
    expect(ctx.latestCost?.adsPerUnit).toBeNull();
    expect(ctx.connection.feeRate?.scaled).toBe(190_000n);
    expect(ctx.latestMonthlySalesStat?.unitsScaled).toBe(30_000n);
    expect(ctx.latestMonthlySalesStat?.periodType).toBe("MONTH");
    expect(ctx.latestMonthlySalesStat?.isEstimated).toBe(false);
  });

  it("persists immutable snapshots with nullable expiresAt and updates status-only without touching calculation fields", async () => {
    const createMock = vi.fn().mockResolvedValue({
      id: REC_A,
      workspaceId: WS_A,
      listingId: LISTING_A,
      productId: PROD_A,
      agentRunId: null,
      mode: "TARGET_MARGIN",
      targetMarginPct: new Prisma.Decimal("0.150000"),
      explicitPrice: null,
      relativePricePct: null,
      expectedPrice: 100_000n,
      targetPrice: 108_000n,
      feeRate: new Prisma.Decimal("0.190000"),
      unitCost: 71_000n,
      currentContribution: 10_000n,
      targetContribution: 16_480n,
      currentMargin: new Prisma.Decimal("0.100000"),
      targetMargin: new Prisma.Decimal("0.152593"),
      monthlyUnits: new Prisma.Decimal("30.000"),
      monthlyDelta: 194_400n,
      costVersion: 1,
      snapshotVersion: 1,
      costCompleteness: "COMPLETE",
      currencyCode: "IDR",
      assumptions: { feeOwnership: "CONNECTION_LEVEL_ADR_007" },
      riskScenarios: [{ volumeDropRate: "0" }],
      inputProvenance: { source: "OWNER_FORM" },
      status: "READY",
      expiresAt: null,
      createdAt: NOW,
    });

    const updateManyMock = vi.fn().mockResolvedValue({ count: 1 });
    const queryRawMock = vi
      .fn()
      .mockResolvedValue([{ id: WS_A, reset_state: "ACTIVE", reset_epoch: 0n }]);

    const prisma = {
      priceRecommendation: {
        create: createMock,
        updateMany: updateManyMock,
      },
      $queryRaw: queryRawMock,
      $transaction: vi.fn(async (fn: (txClient: unknown) => Promise<unknown>) => fn(prisma)),
    } as unknown as PrismaClient;

    const uow = new PrismaUnitOfWork(prisma);
    const repo = new PrismaPriceRecommendationRepository(prisma);
    const input: CreatePriceRecommendationPersistenceInput = {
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
      monthlyUnitsScaled: 30_000n,
      monthlyDelta: 194_400n,
      costVersion: 1,
      snapshotVersion: 1,
      costCompleteness: "COMPLETE",
      currencyCode: "IDR",
      assumptions: { feeOwnership: "CONNECTION_LEVEL_ADR_007" },
      riskScenarios: [{ volumeDropRate: "0" }],
      inputProvenance: { source: "OWNER_FORM" },
      expiresAt: null,
    };

    const [created] = await uow.runInTransaction((tx) => repo.createRecommendations([input], tx));
    expect(createMock).toHaveBeenCalledTimes(1);
    const createCall = createMock.mock.calls[0]?.[0] as { data: Record<string, unknown> };
    expect(createCall.data["expiresAt"]).toBeNull();
    expect(createCall.data["feeRate"]).toBe("0.190000");
    expect(createCall.data["monthlyUnits"]).toBe("30.000");

    expect(created?.expiresAt).toBeNull();
    expect(created?.targetPrice).toBe(108_000n);
    expect(formatDecimalRate(created!.feeRate)).toBe("0.19");

    // Status-only transition READY -> STALE passes ONLY `{ status: "STALE" }` in data
    const changed = await repo.markRecommendationStatus(WS_A, REC_A, "STALE");
    expect(changed).toBe(true);
    expect(updateManyMock).toHaveBeenCalledWith({
      where: {
        workspaceId: WS_A,
        id: REC_A,
        status: "READY",
      },
      data: {
        status: "STALE",
      },
    });
  });

  it("CP06-F06: parses Prisma.Decimal and string NUMERIC(18,3) volumes safely via toFixed(3) without silent truncation or float drift", () => {
    expect(parsePgNumericUnits(new Prisma.Decimal("0"))).toBe(0n);
    expect(parsePgNumericUnits(new Prisma.Decimal("0.125"))).toBe(125n);
    expect(parsePgNumericUnits(new Prisma.Decimal("1.000"))).toBe(1_000n);
    expect(parsePgNumericUnits(new Prisma.Decimal("123.456"))).toBe(123_456n);
    expect(parsePgNumericUnits(new Prisma.Decimal("123456.789"))).toBe(123_456_789n);
    expect(parsePgNumericUnits("123456.789")).toBe(123_456_789n);
    expect(parsePgNumericUnits("0")).toBe(0n);

    // Negative values rejected
    expect(() => parsePgNumericUnits(new Prisma.Decimal("-0.125"))).toThrow();
    expect(() => parsePgNumericUnits("-1.000")).toThrow();

    // Values exceeding NUMERIC(18,3) integer range (>= 10^15) rejected
    expect(() => parsePgNumericUnits(new Prisma.Decimal("1000000000000000.000"))).toThrow();
    expect(() => parsePgNumericUnits("1000000000000000")).toThrow();

    // Unexpected > 3 decimal precision MUST be rejected (never silently sliced/rounded!)
    expect(() => parsePgNumericUnits(new Prisma.Decimal("1.2345"))).toThrow();
    expect(() => parsePgNumericUnits("1.2345")).toThrow();
    expect(() => parsePgNumericUnits(new Prisma.Decimal("0.0001"))).toThrow();
  });

  it("CORE-14 CP14-03: enforces transactional workspace active & epoch fencing inside createRecommendations", async () => {
    const baseInput: CreatePriceRecommendationPersistenceInput = {
      workspaceId: WS_A,
      listingId: LISTING_A,
      productId: PROD_A,
      agentRunId: null,
      mode: "EXPLICIT_PRICE",
      targetMarginPct: null,
      explicitPrice: 108_000n,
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
      assumptions: { feeOwnership: "CONNECTION_LEVEL_ADR_007" },
      riskScenarios: [],
      inputProvenance: { source: "OWNER_FORM" },
      expiresAt: null,
    };

    const makeMockPrisma = (reset_state: string, reset_epoch: bigint) => {
      const createMock = vi.fn();
      const prisma = {
        priceRecommendation: { create: createMock },
        $queryRaw: vi.fn().mockResolvedValue([{ id: WS_A, reset_state, reset_epoch }]),
        $transaction: vi.fn(async (fn: (txClient: unknown) => Promise<unknown>) => fn(prisma)),
      } as unknown as PrismaClient;
      return { prisma, createMock };
    };

    const resettingCase = makeMockPrisma("RESETTING", 1n);
    const repoResetting = new PrismaPriceRecommendationRepository(resettingCase.prisma);
    await expect(
      new PrismaUnitOfWork(resettingCase.prisma).runInTransaction((tx) =>
        repoResetting.createRecommendations([baseInput], tx, { expectedResetEpoch: 1n }),
      ),
    ).rejects.toMatchObject({ code: "RESET_BUSY", statusCode: 409 });
    expect(resettingCase.createMock).not.toHaveBeenCalled();

    const failedCase = makeMockPrisma("RESET_FAILED", 1n);
    const repoFailed = new PrismaPriceRecommendationRepository(failedCase.prisma);
    await expect(
      new PrismaUnitOfWork(failedCase.prisma).runInTransaction((tx) =>
        repoFailed.createRecommendations([baseInput], tx, { expectedResetEpoch: 1n }),
      ),
    ).rejects.toMatchObject({ code: "RESET_FAILED", statusCode: 503 });
    expect(failedCase.createMock).not.toHaveBeenCalled();

    const staleEpochCase = makeMockPrisma("ACTIVE", 2n);
    const repoStale = new PrismaPriceRecommendationRepository(staleEpochCase.prisma);
    await expect(
      new PrismaUnitOfWork(staleEpochCase.prisma).runInTransaction((tx) =>
        repoStale.createRecommendations([baseInput], tx, { expectedResetEpoch: 1n }),
      ),
    ).rejects.toMatchObject({ code: "RESET_EPOCH_MISMATCH", statusCode: 409 });
    expect(staleEpochCase.createMock).not.toHaveBeenCalled();
  });
});
