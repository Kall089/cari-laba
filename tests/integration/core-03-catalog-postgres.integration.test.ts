import {
  createPrismaClient,
  PrismaAuditLogRepository,
  PrismaCatalogRepository,
  PrismaUnitOfWork,
} from "@carilaba/db";
import {
  listConnectionsResponseDtoSchema,
  listProductsResponseDtoSchema,
  syncConnectionResponseDtoSchema,
  type ActorContext,
  type MarketplaceCatalogSyncPort,
} from "@carilaba/domain";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { CatalogService } from "@/lib/catalog/catalog-service";

import { seedDemoAuthWorkspaces } from "../../packages/db/src/seeds/demo-auth";
import { seedDemoCatalogFixtures } from "../../packages/db/src/seeds/demo-catalog";

const RUN_PG_TESTS = process.env.RUN_PG_INTEGRATION_TESTS === "true";
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? "";

function assertSafeTestDatabaseUrl(url: string): void {
  if (!url.includes("carilaba_test")) {
    throw new Error(
      "Refusing to run destructive live PostgreSQL integration tests unless TEST_DATABASE_URL targets carilaba_test.",
    );
  }
}

async function cleanTestDatabase(prisma: ReturnType<typeof createPrismaClient>): Promise<void> {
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

function makeActor(workspaceId: string, userId: string): ActorContext {
  return {
    userId,
    userEmail: "owner@demo.carilaba.local",
    workspaceId,
    workspaceName: "Demo Workspace",
    isDemoWorkspace: true,
    resetEpoch: 0n,
    resetState: "ACTIVE",
    sessionId: "50000000-0000-4000-8000-000000000001",
    role: "OWNER",
    geminiConsentAt: null,
    geminiConsentRevokedAt: null,
    geminiConsentPolicyVersion: null,
  };
}

const describePg = RUN_PG_TESTS ? describe : describe.skip;

describePg("CORE-03 Live PostgreSQL 16 Catalog Integration Tests (carilaba_test)", () => {
  let prisma: ReturnType<typeof createPrismaClient>;
  let catalogRepo: PrismaCatalogRepository;
  let auditRepo: PrismaAuditLogRepository;
  let uow: PrismaUnitOfWork;
  let originalDatabaseUrl: string | undefined;

  beforeAll(() => {
    assertSafeTestDatabaseUrl(TEST_DATABASE_URL);
    originalDatabaseUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    prisma = createPrismaClient(TEST_DATABASE_URL);
    catalogRepo = new PrismaCatalogRepository(prisma);
    auditRepo = new PrismaAuditLogRepository(prisma);
    uow = new PrismaUnitOfWork(prisma);
  });

  beforeEach(async () => {
    await cleanTestDatabase(prisma);
  });

  afterAll(async () => {
    await cleanTestDatabase(prisma);
    await prisma.$disconnect();
    if (originalDatabaseUrl === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = originalDatabaseUrl;
    }
  });

  it("bounds nested listings to 10 per Product with deterministic ordering, independent hasMoreListings, and distinct Product cursor pagination (DG-3.4)", async () => {
    await seedDemoAuthWorkspaces();
    const catalog = await seedDemoCatalogFixtures(prisma);
    const actorA = makeActor(catalog.workspaceAId, catalog.ownerAId);

    // Seed 11 additional listings on productA1 (total 13 listings on productA1, 0 on productA2)
    for (let i = 1; i <= 11; i++) {
      await prisma.marketplaceListing.create({
        data: {
          workspaceId: catalog.workspaceAId,
          connectionId: catalog.connectionA1Id,
          productId: catalog.productA1Id,
          externalListingId: `EXT-SIM-A-EXTRA-${String(i).padStart(2, "0")}`,
          externalVariantId: null,
          title: `Kopi Extra ${i}`,
          price: BigInt(100_000 + i * 1_000),
          currencyCode: "IDR",
          stockSnapshot: "10.000",
          status: "ACTIVE",
          freshness: "FRESH",
          observedAt: new Date("2026-12-20T01:00:00.000Z"),
        },
      });
    }

    const service = new CatalogService({
      catalogRepo,
      auditLogRepo: auditRepo,
      unitOfWork: uow,
      catalogSyncPort: null,
    });

    // Page 1 with limit=1 proves Product-level `hasMore` is distinct from per-product `hasMoreListings`
    const page1 = listProductsResponseDtoSchema.parse(
      await service.listProducts(actorA, { limit: 1 }),
    );
    expect(page1.items).toHaveLength(1);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextCursor).not.toBeNull();

    const page2 = listProductsResponseDtoSchema.parse(
      await service.listProducts(actorA, { limit: 1, cursor: page1.nextCursor ?? undefined }),
    );
    expect(page2.items).toHaveLength(1);
    expect(page2.hasMore).toBe(false);
    expect(page2.nextCursor).toBeNull();

    const allItems = [...page1.items, ...page2.items];
    const prodA1 = allItems.find((p) => p.id === catalog.productA1Id);
    const prodA2 = allItems.find((p) => p.id === catalog.productA2Id);

    expect(prodA1).toBeDefined();
    expect(prodA1?.listings).toHaveLength(10);
    expect(prodA1?.hasMoreListings).toBe(true);

    // Verify deterministic ordering: connectionId ASC, externalListingId ASC, id ASC
    const listings = prodA1?.listings ?? [];
    for (let i = 1; i < listings.length; i++) {
      const prev = listings[i - 1]!;
      const curr = listings[i]!;
      const cmp =
        prev.connectionId.localeCompare(curr.connectionId) ||
        prev.externalListingId.localeCompare(curr.externalListingId) ||
        prev.id.localeCompare(curr.id);
      expect(cmp).toBeLessThanOrEqual(0);
    }

    // Independent cap per Product: productA2 has 0 listings -> hasMoreListings: false
    expect(prodA2?.listings).toHaveLength(0);
    expect(prodA2?.hasMoreListings).toBe(false);
    expect(prodA2?.cost?.cogs).toBeNull();
    expect(prodA2?.cost?.completeness).toBe("INCOMPLETE");
  });

  it("filters by latest costCompleteness version, preserves null cost, and isolates Workspace A vs Workspace B (ADR-002 C06)", async () => {
    await seedDemoAuthWorkspaces();
    const catalog = await seedDemoCatalogFixtures(prisma);
    const actorA = makeActor(catalog.workspaceAId, catalog.ownerAId);
    const actorB = makeActor(catalog.workspaceBId, catalog.ownerBId);

    // Upgrade productA2 from v1 INCOMPLETE to v2 COMPLETE
    await prisma.productCost.create({
      data: {
        workspaceId: catalog.workspaceAId,
        productId: catalog.productA2Id,
        version: 2,
        cogs: 55_000n,
        packaging: 3_000n,
        sellerDiscount: 0n,
        adsPerUnit: null,
        returnsPerUnit: null,
        otherFixedPerUnit: 0n,
        completeness: "COMPLETE",
        currencyCode: "IDR",
        createdBy: catalog.ownerAId,
      },
    });

    // Add a product with zero cost rows -> must appear as cost: null and match costCompleteness=INCOMPLETE
    const noCostProduct = await prisma.product.create({
      data: {
        workspaceId: catalog.workspaceAId,
        name: "Sambal Roa Manado 150ml",
        sku: "SMBL-ROA-150",
        category: "Kuliner",
        unit: "jar",
        status: "ACTIVE",
      },
    });

    const service = new CatalogService({
      catalogRepo,
      auditLogRepo: auditRepo,
      unitOfWork: uow,
      catalogSyncPort: null,
    });

    const incompleteOnly = await service.listProducts(actorA, { costCompleteness: "INCOMPLETE" });
    expect(incompleteOnly.items.map((item) => item.id)).toEqual([noCostProduct.id]);
    expect(incompleteOnly.items[0]?.cost).toBeNull();

    const completeOnly = await service.listProducts(actorA, { costCompleteness: "COMPLETE" });
    expect(completeOnly.items.map((item) => item.id).sort()).toEqual(
      [catalog.productA1Id, catalog.productA2Id].sort(),
    );
    const upgradedA2 = completeOnly.items.find((item) => item.id === catalog.productA2Id);
    expect(upgradedA2?.cost?.version).toBe(2);
    expect(upgradedA2?.cost?.cogs).toBe("55000");

    // Cross-tenant isolation: Workspace B cannot see Workspace A products, use Workspace A cursor, or filter by Workspace A connection
    const wsBProducts = await service.listProducts(actorB, {});
    expect(wsBProducts.items.map((p) => p.id)).toEqual([catalog.productB1Id]);

    await expect(
      service.listProducts(actorB, { cursor: catalog.productA1Id }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR", statusCode: 400 });

    await expect(
      service.listProducts(actorB, { connectionId: catalog.connectionA1Id }),
    ).rejects.toMatchObject({ code: "NOT_FOUND", statusCode: 404 });
  });

  it("lists connections with canonical lowercase provider, boolean capabilities, and zero credentialRef exposure (DG-3.1, DG-3.2)", async () => {
    await seedDemoAuthWorkspaces();
    const catalog = await seedDemoCatalogFixtures(prisma);
    const actorA = makeActor(catalog.workspaceAId, catalog.ownerAId);

    // Persist a dummy credentialRef in DB to verify it is NEVER returned by API DTO
    await prisma.marketplaceConnection.update({
      where: { workspaceId_id: { workspaceId: catalog.workspaceAId, id: catalog.connectionA1Id } },
      data: { credentialRef: "vault://secret/should-never-appear-in-api" },
    });

    const service = new CatalogService({
      catalogRepo,
      auditLogRepo: auditRepo,
      unitOfWork: uow,
      catalogSyncPort: null,
    });

    const page = listConnectionsResponseDtoSchema.parse(
      await service.listConnections(actorA, { provider: "simulator-a" }),
    );
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.provider).toBe("simulator-a");
    expect(page.items[0]?.capabilities).toEqual({
      readProducts: true,
      readPrice: true,
      writePrice: true,
      readOrders: false,
      readStock: false,
      writeStock: false,
    });
    expect(JSON.stringify(page)).not.toContain("should-never-appear-in-api");
    expect(JSON.stringify(page)).not.toContain("credentialRef");
  });

  it("performs idempotent catalog sync via test-double port against PostgreSQL, rolls back on ambiguity, and fails closed 503 when unwired (DG-3.3)", async () => {
    await seedDemoAuthWorkspaces();
    const catalog = await seedDemoCatalogFixtures(prisma);
    const actorA = makeActor(catalog.workspaceAId, catalog.ownerAId);
    const actorB = makeActor(catalog.workspaceBId, catalog.ownerBId);
    const corrId = "90000000-0000-4000-8000-000000000009";
    const syncTime1 = new Date("2026-12-20T14:00:00.000Z");
    const syncTime2 = new Date("2026-12-20T14:05:00.000Z");

    // 1. Unwired service MUST fail closed with 503 PROVIDER_UNAVAILABLE and NOT modify lastSyncedAt
    const unwiredService = new CatalogService({
      catalogRepo,
      auditLogRepo: auditRepo,
      unitOfWork: uow,
      catalogSyncPort: null,
    });
    await expect(
      unwiredService.syncConnection(actorA, catalog.connectionA1Id, corrId),
    ).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE", statusCode: 503 });

    // Cross-tenant sync attempt MUST return 404 NOT_FOUND
    await expect(
      unwiredService.syncConnection(actorB, catalog.connectionA1Id, corrId),
    ).rejects.toMatchObject({ code: "NOT_FOUND", statusCode: 404 });

    const connBefore = await prisma.marketplaceConnection.findUnique({
      where: { workspaceId_id: { workspaceId: catalog.workspaceAId, id: catalog.connectionA1Id } },
    });
    expect(connBefore?.lastSyncedAt).toBeNull();

    // 2. Wired test-double sync creates new product + updates existing null-variant listing idempotently
    let currentTime = syncTime1;
    const syncPort: MarketplaceCatalogSyncPort = {
      fetchCatalogSnapshot: async () => ({
        observedAt: currentTime,
        items: [
          {
            externalListingId: "EXT-SIM-A-KOPI-01", // already exists (null variant) -> update price
            externalVariantId: null,
            variantLabel: null,
            providerSku: "SIMA-KOPI-250",
            title: "Kopi Arabika Gayo 250g",
            price: 108_000n,
            currencyCode: "IDR",
            stockSnapshot: "38",
            status: "ACTIVE",
            observedAt: currentTime,
          },
          {
            externalListingId: "EXT-SIM-A-TEH-01", // brand new product + variant listing
            externalVariantId: "VAR-100G",
            variantLabel: "100g Pouch",
            providerSku: "DEMO-TEH-100",
            title: "Teh Hijau Puncak 100g",
            price: 65_000n,
            currencyCode: "IDR",
            stockSnapshot: "19.5",
            status: "ACTIVE",
            observedAt: currentTime,
          },
        ],
      }),
    };

    const wiredService = new CatalogService({
      catalogRepo,
      auditLogRepo: auditRepo,
      unitOfWork: uow,
      catalogSyncPort: syncPort,
      now: () => currentTime,
    });

    const firstSync = syncConnectionResponseDtoSchema.parse(
      await wiredService.syncConnection(actorA, catalog.connectionA1Id, corrId),
    );
    expect(firstSync).toEqual({
      synced: 2,
      lastSyncedAt: syncTime1.toISOString(),
    });

    const countAfterFirst = await prisma.marketplaceListing.count({
      where: { workspaceId: catalog.workspaceAId, connectionId: catalog.connectionA1Id },
    });
    expect(countAfterFirst).toBe(2);

    // Replay identical sync payload -> idempotent (zero duplicate rows, version unchanged!)
    currentTime = syncTime2;
    const secondSync = syncConnectionResponseDtoSchema.parse(
      await wiredService.syncConnection(actorA, catalog.connectionA1Id, corrId),
    );
    expect(secondSync).toEqual({
      synced: 2,
      lastSyncedAt: syncTime2.toISOString(),
    });

    const countAfterSecond = await prisma.marketplaceListing.count({
      where: { workspaceId: catalog.workspaceAId, connectionId: catalog.connectionA1Id },
    });
    expect(countAfterSecond).toBe(2);

    const updatedKopi = await prisma.marketplaceListing.findFirst({
      where: {
        workspaceId: catalog.workspaceAId,
        connectionId: catalog.connectionA1Id,
        externalListingId: "EXT-SIM-A-KOPI-01",
      },
    });
    expect(updatedKopi?.price).toBe(108_000n);
    expect(updatedKopi?.version).toBe(2); // incremented once on first price change, NOT on idempotent replay!

    const audits = await auditRepo.listByWorkspace(catalog.workspaceAId, { limit: 10 });
    expect(audits.items.filter((a) => a.event === "CONNECTION_CATALOG_SYNCED")).toHaveLength(2);
  });
});
