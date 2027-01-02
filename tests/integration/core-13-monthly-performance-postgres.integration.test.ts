import { createPrismaClient, PrismaMonthlyPerformanceRepository } from "@carilaba/db";
import { computeMonthlyPerformance, monthlyPerformanceWindow } from "@carilaba/domain";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { seedDemoAuthWorkspaces } from "../../packages/db/src/seeds/demo-auth";
import {
  seedDemoCatalogFixtures,
  type DemoCatalogSeedSummary,
} from "../../packages/db/src/seeds/demo-catalog";

const RUN_PG_TESTS = process.env.RUN_PG_INTEGRATION_TESTS === "true";
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? "";
const WINDOW = monthlyPerformanceWindow(new Date("2027-01-02T03:00:00.000Z"));

type Prisma = ReturnType<typeof createPrismaClient>;

async function cleanTestDatabase(prisma: Prisma): Promise<void> {
  await prisma.geminiBudgetLedger.deleteMany();
  await prisma.geminiBudgetPeriod.deleteMany();
  await prisma.idempotencyRecord.deleteMany();
  await prisma.rateLimit.deleteMany();
  await prisma.auditLog.deleteMany();
  await prisma.outboxEvent.deleteMany();
  await prisma.listingReservation.deleteMany();
  await prisma.executionAttempt.deleteMany();
  await prisma.execution.deleteMany();
  await prisma.approvalItem.deleteMany();
  await prisma.approval.deleteMany();
  await prisma.proposalItem.deleteMany();
  await prisma.proposal.deleteMany();
  await prisma.priceRecommendation.deleteMany();
  await prisma.agentEvent.deleteMany();
  await prisma.agentRun.deleteMany();
  await prisma.agentConversation.deleteMany();
  await prisma.listingSalesStat.deleteMany();
  await prisma.marketplaceListing.deleteMany();
  await prisma.productCost.deleteMany();
  await prisma.product.deleteMany();
  await prisma.marketplaceConnection.deleteMany();
  await prisma.loginRateLimit.deleteMany();
  await prisma.session.deleteMany();
  await prisma.workspaceMember.deleteMany();
  await prisma.workspace.deleteMany();
  await prisma.user.deleteMany();
}

const describePg = RUN_PG_TESTS ? describe : describe.skip;

describePg("FR-CORE-005 monthly performance on PostgreSQL 16 (carilaba_test)", () => {
  let prisma: Prisma;
  let repo: PrismaMonthlyPerformanceRepository;
  let catalog: DemoCatalogSeedSummary;
  let originalDatabaseUrl: string | undefined;

  async function sold(
    workspaceId: string,
    listingId: string,
    start: string,
    end: string,
    units: string,
    periodType = "MONTH",
  ) {
    await prisma.listingSalesStat.create({
      data: {
        workspaceId,
        listingId,
        periodStart: new Date(start),
        periodEnd: new Date(end),
        periodType,
        units,
        source: "TEST",
      },
    });
  }

  beforeAll(() => {
    if (!TEST_DATABASE_URL.includes("carilaba_test")) {
      throw new Error("Refusing to clean a database that is not carilaba_test.");
    }
    originalDatabaseUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    prisma = createPrismaClient(TEST_DATABASE_URL);
    repo = new PrismaMonthlyPerformanceRepository(prisma);
  });

  beforeEach(async () => {
    await cleanTestDatabase(prisma);
    await seedDemoAuthWorkspaces();
    catalog = await seedDemoCatalogFixtures(prisma);

    const { workspaceAId, listingA1Id, listingA2Id } = catalog;
    await sold(workspaceAId, listingA1Id, "2026-10-01", "2026-10-31", "10");
    await sold(workspaceAId, listingA1Id, "2026-12-01", "2026-12-31", "20");
    await sold(workspaceAId, listingA2Id, "2026-12-01", "2026-12-31", "4");
  });

  afterAll(async () => {
    await cleanTestDatabase(prisma);
    await prisma.$disconnect();
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
  });

  const load = async (workspaceId: string, connectionId: string | null = null) => {
    const listings = await repo.loadMonthlyPerformance(workspaceId, { connectionId, ...WINDOW });
    return listings && computeMonthlyPerformance(listings);
  };

  it("adds up both stores per month with the current price, cost and fee", async () => {
    // Modal 76.000. Toko A: 100.000 potong 19% = sisa 5.000. Toko B: 105.000 potong 15% = 13.250.
    const result = await load(catalog.workspaceAId);
    expect(result?.points).toMatchObject([
      { month: "2026-10", salesValue: 1_000_000n, contribution: 50_000n },
      { month: "2026-11", salesValue: null, contribution: null, margin: null },
      { month: "2026-12", salesValue: 2_420_000n, contribution: 153_000n },
    ]);
    expect(result).toMatchObject({ includedListingCount: 2, excludedListingCount: 0 });
  });

  it("filters by store and hides a store of another workspace", async () => {
    const onlyA = await load(catalog.workspaceAId, catalog.connectionA1Id);
    expect(onlyA?.points.at(-1)).toMatchObject({ salesValue: 2_000_000n, contribution: 100_000n });
    expect(onlyA?.includedListingCount).toBe(1);

    await expect(load(catalog.workspaceAId, catalog.connectionB1Id)).resolves.toBeNull();
  });

  it("ignores unfinished, older and weekly periods", async () => {
    const { workspaceAId, listingA1Id } = catalog;
    await sold(workspaceAId, listingA1Id, "2027-01-01", "2027-01-31", "500");
    await sold(workspaceAId, listingA1Id, "2026-06-01", "2026-06-30", "500");
    await sold(workspaceAId, listingA1Id, "2026-12-07", "2026-12-13", "500", "WEEK");

    const result = await load(workspaceAId);
    expect(result?.points.map(({ month }) => month)).toEqual(["2026-10", "2026-11", "2026-12"]);
    expect(result?.points.at(-1)?.salesValue).toBe(2_420_000n);
  });

  it("counts a product without a cost as left out, never as zero profit", async () => {
    const { workspaceAId, connectionA1Id, productA2Id } = catalog;
    const withoutCost = await prisma.marketplaceListing.create({
      data: {
        workspaceId: workspaceAId,
        connectionId: connectionA1Id,
        productId: productA2Id,
        externalListingId: "EXT-TEST-NO-COST",
        price: 90_000n,
        currencyCode: "IDR",
        status: "ACTIVE",
      },
    });
    await sold(workspaceAId, withoutCost.id, "2026-12-01", "2026-12-31", "50");

    const result = await load(workspaceAId);
    expect(result).toMatchObject({ includedListingCount: 2, excludedListingCount: 1 });
    expect(result?.points.at(-1)?.salesValue).toBe(2_420_000n);
  });

  it("never mixes sales of two workspaces", async () => {
    await sold(catalog.workspaceBId, catalog.listingB1Id, "2026-12-01", "2026-12-31", "7");

    const own = await load(catalog.workspaceAId);
    expect(own?.points.at(-1)?.salesValue).toBe(2_420_000n);
    const other = await repo.loadMonthlyPerformance(catalog.workspaceBId, {
      connectionId: null,
      ...WINDOW,
    });
    expect(other?.map(({ listing }) => listing.id)).toEqual([catalog.listingB1Id]);
  });
});
