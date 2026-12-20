import {
  createPrismaClient,
  PrismaAuditLogRepository,
  PrismaCatalogRepository,
  PrismaProductCostRepository,
  PrismaUnitOfWork,
} from "@carilaba/db";
import {
  AppError,
  evaluateListingProfitability,
  parseDecimalRate,
  parsePercentStringToRate,
  patchProductCostResponseDtoSchema,
  type ActorContext,
} from "@carilaba/domain";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { CatalogService } from "@/lib/catalog/catalog-service";
import { ProductCostService } from "@/lib/catalog/product-cost-service";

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

describePg(
  "CORE-05 Live PostgreSQL 16 Cost Versioning & Financial Integration Tests (carilaba_test)",
  () => {
    let prisma: ReturnType<typeof createPrismaClient>;
    let productCostRepo: PrismaProductCostRepository;
    let catalogRepo: PrismaCatalogRepository;
    let auditRepo: PrismaAuditLogRepository;
    let uow: PrismaUnitOfWork;
    let costService: ProductCostService;
    let catalogService: CatalogService;
    let originalDatabaseUrl: string | undefined;

    beforeAll(() => {
      assertSafeTestDatabaseUrl(TEST_DATABASE_URL);
      originalDatabaseUrl = process.env.DATABASE_URL;
      process.env.DATABASE_URL = TEST_DATABASE_URL;
      prisma = createPrismaClient(TEST_DATABASE_URL);
      productCostRepo = new PrismaProductCostRepository(prisma);
      catalogRepo = new PrismaCatalogRepository(prisma);
      auditRepo = new PrismaAuditLogRepository(prisma);
      uow = new PrismaUnitOfWork(prisma);
      costService = new ProductCostService({
        productCostRepo,
        auditLogRepo: auditRepo,
        unitOfWork: uow,
      });
      catalogService = new CatalogService({
        catalogRepo,
        auditLogRepo: auditRepo,
        unitOfWork: uow,
        catalogSyncPort: null,
      });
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

    it("creates initial version (0 -> 1) and immutable subsequent versions (1 -> 2 -> 3), preserves null vs explicit 0, and surfaces latest cost via GET /api/products", async () => {
      await seedDemoAuthWorkspaces();
      const catalog = await seedDemoCatalogFixtures(prisma);
      const actorA = makeActor(catalog.workspaceAId, catalog.ownerAId);

      // Create fresh product with NO prior cost version (currentVersion = 0)
      const freshProduct = await prisma.product.create({
        data: {
          workspaceId: catalog.workspaceAId,
          name: "Kaos Polos Hitam Test",
          sku: "KAOS-HITAM-01",
          category: "Fashion",
          unit: "pcs",
        },
      });

      // Version 0 -> 1 (COMPLETE, null vs explicit "0")
      const v1 = await costService.updateProductCost(
        actorA,
        freshProduct.id,
        {
          expectedVersion: 0,
          cost: {
            cogs: "65000",
            packaging: "6000",
            sellerDiscount: "0",
            adsPerUnit: null,
            returnsPerUnit: null,
            otherFixedPerUnit: null,
            currencyCode: "IDR",
          },
          source: {
            cogs: "OWNER_INPUT",
            packaging: "OWNER_INPUT",
            sellerDiscount: "OWNER_INPUT",
          },
          assumptions: {},
        },
        { correlationId: "90000000-0000-4000-8000-000000000001" },
      );

      const parsedV1 = patchProductCostResponseDtoSchema.parse(v1);
      expect(parsedV1.cost.version).toBe(1);
      expect(parsedV1.cost.completeness).toBe("COMPLETE");
      expect(parsedV1.cost.sellerDiscount).toBe("0");
      expect(parsedV1.cost.adsPerUnit).toBeNull();

      // Version 1 -> 2 (ESTIMATED with assumptions)
      const v2 = await costService.updateProductCost(
        actorA,
        freshProduct.id,
        {
          expectedVersion: 1,
          cost: {
            cogs: "68000",
            packaging: "6000",
            sellerDiscount: "0",
            adsPerUnit: "4000",
            returnsPerUnit: null,
            otherFixedPerUnit: null,
            currencyCode: "IDR",
          },
          source: {
            cogs: "OWNER_INPUT",
            packaging: "OWNER_INPUT",
            sellerDiscount: "OWNER_INPUT",
            adsPerUnit: "ESTIMATE",
          },
          assumptions: {
            adsPerUnit: "Estimasi CPC rata-rata 30 hari",
          },
        },
        { correlationId: "90000000-0000-4000-8000-000000000002" },
      );
      expect(v2.cost.version).toBe(2);
      expect(v2.cost.completeness).toBe("ESTIMATED");

      // Version 2 -> 3 (INCOMPLETE with null cogs)
      const v3 = await costService.updateProductCost(
        actorA,
        freshProduct.id,
        {
          expectedVersion: 2,
          cost: {
            cogs: null,
            packaging: "6000",
            sellerDiscount: null,
            adsPerUnit: null,
            returnsPerUnit: null,
            otherFixedPerUnit: null,
            currencyCode: "IDR",
          },
          source: { packaging: "OWNER_INPUT" },
          assumptions: {},
        },
        { correlationId: "90000000-0000-4000-8000-000000000003" },
      );
      expect(v3.cost.version).toBe(3);
      expect(v3.cost.completeness).toBe("INCOMPLETE");
      expect(v3.cost.cogs).toBeNull();

      // Verify ALL 3 historical rows exist and v1/v2 remain completely immutable in PostgreSQL
      const dbRows = await prisma.productCost.findMany({
        where: { workspaceId: catalog.workspaceAId, productId: freshProduct.id },
        orderBy: { version: "asc" },
      });
      expect(dbRows).toHaveLength(3);
      expect(dbRows[0]?.version).toBe(1);
      expect(dbRows[0]?.cogs).toBe(65_000n);
      expect(dbRows[0]?.sellerDiscount).toBe(0n);
      expect(dbRows[0]?.adsPerUnit).toBeNull();
      expect(dbRows[0]?.completeness).toBe("COMPLETE");

      expect(dbRows[1]?.version).toBe(2);
      expect(dbRows[1]?.cogs).toBe(68_000n);
      expect(dbRows[1]?.completeness).toBe("ESTIMATED");

      expect(dbRows[2]?.version).toBe(3);
      expect(dbRows[2]?.cogs).toBeNull();
      expect(dbRows[2]?.completeness).toBe("INCOMPLETE");

      // Verify GET /api/products (CatalogService.listProducts) returns latest version (v3) and filters correctly
      const listedIncomplete = await catalogService.listProducts(actorA, {
        q: "KAOS-HITAM-01",
        costCompleteness: "INCOMPLETE",
      });
      expect(listedIncomplete.items).toHaveLength(1);
      expect(listedIncomplete.items[0]?.cost?.version).toBe(3);
      expect(listedIncomplete.items[0]?.cost?.completeness).toBe("INCOMPLETE");

      // Verify financial engine evaluates persisted v1 record accurately against BUSINESS_RULES §20.2
      const persistedV1 = {
        id: dbRows[0]!.id,
        workspaceId: dbRows[0]!.workspaceId,
        productId: dbRows[0]!.productId,
        version: dbRows[0]!.version,
        cogs: dbRows[0]!.cogs,
        packaging: dbRows[0]!.packaging,
        sellerDiscount: dbRows[0]!.sellerDiscount,
        adsPerUnit: dbRows[0]!.adsPerUnit,
        returnsPerUnit: dbRows[0]!.returnsPerUnit,
        otherFixedPerUnit: dbRows[0]!.otherFixedPerUnit,
        completeness: dbRows[0]!.completeness,
        source: dbRows[0]!.source as Record<string, unknown>,
        assumptions: dbRows[0]!.assumptions as Record<string, unknown>,
        currencyCode: "IDR" as const,
        createdBy: dbRows[0]!.createdBy,
        createdAt: dbRows[0]!.createdAt,
      };

      const profit = evaluateListingProfitability({
        sellingPrice: 100_000n,
        costRecord: persistedV1,
        effectiveFeeRate: parseDecimalRate("0.19"),
        targetMargin: parsePercentStringToRate("15"),
      });
      expect(profit.fixedUnitCost).toBe(71_000n);
      expect(profit.current.contribution).toBe(10_000n);
      expect(profit.target?.targetPrice).toBe(108_000n);
    });

    it("serializes 6 concurrent PATCH requests via SELECT FOR UPDATE so exactly 1 wins and 5 get 409 VERSION_CONFLICT", async () => {
      await seedDemoAuthWorkspaces();
      const catalog = await seedDemoCatalogFixtures(prisma);
      const actorA = makeActor(catalog.workspaceAId, catalog.ownerAId);

      // productA1 starts at seeded version 1
      const latestBefore = await productCostRepo.findLatestProductCost(
        catalog.workspaceAId,
        catalog.productA1Id,
      );
      const startVersion = latestBefore?.version ?? 0;

      const outcomes = await Promise.allSettled(
        Array.from({ length: 6 }, (_, idx) =>
          costService.updateProductCost(
            actorA,
            catalog.productA1Id,
            {
              expectedVersion: startVersion,
              cost: {
                cogs: String(72_000 + idx * 1_000),
                packaging: "5000",
                sellerDiscount: "0",
                adsPerUnit: null,
                returnsPerUnit: null,
                otherFixedPerUnit: null,
                currencyCode: "IDR",
              },
              source: {
                cogs: "OWNER_INPUT",
                packaging: "OWNER_INPUT",
                sellerDiscount: "OWNER_INPUT",
              },
              assumptions: {},
            },
            { correlationId: `90000000-0000-4000-8000-00000000010${idx}` },
          ),
        ),
      );

      const fulfilled = outcomes.filter((o) => o.status === "fulfilled");
      const rejected = outcomes.filter((o) => o.status === "rejected") as PromiseRejectedResult[];

      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(5);

      for (const rej of rejected) {
        expect(rej.reason).toBeInstanceOf(AppError);
        expect((rej.reason as AppError).code).toBe("VERSION_CONFLICT");
        expect((rej.reason as AppError).statusCode).toBe(409);
      }

      const totalVersions = await prisma.productCost.count({
        where: { workspaceId: catalog.workspaceAId, productId: catalog.productA1Id },
      });
      expect(totalVersions).toBe(startVersion + 1);
    });

    it("atomically marks dependent READY price_recommendations STALE, leaves other statuses/products untouched, and appends redacted audit_logs", async () => {
      await seedDemoAuthWorkspaces();
      const catalog = await seedDemoCatalogFixtures(prisma);
      const actorA = makeActor(catalog.workspaceAId, catalog.ownerAId);

      const latestCost = await productCostRepo.findLatestProductCost(
        catalog.workspaceAId,
        catalog.productA1Id,
      );
      expect(latestCost).not.toBeNull();
      const currentVersion = latestCost!.version;

      // Seed 2 READY recommendations and 1 EXPIRED recommendation for productA1 on currentVersion
      const expiresAt = new Date(Date.now() + 3600_000);
      const recReady1 = await prisma.priceRecommendation.create({
        data: {
          workspaceId: catalog.workspaceAId,
          listingId: catalog.listingA1Id,
          productId: catalog.productA1Id,
          mode: "TARGET_MARGIN",
          targetMarginPct: "0.150000",
          expectedPrice: 100_000n,
          targetPrice: 108_000n,
          feeRate: "0.190000",
          unitCost: 71_000n,
          currentContribution: 10_000n,
          targetContribution: 16_480n,
          currentMargin: "0.100000",
          targetMargin: "0.152593",
          costVersion: currentVersion,
          snapshotVersion: 1,
          costCompleteness: "COMPLETE",
          status: "READY",
          expiresAt,
        },
      });
      const recReady2 = await prisma.priceRecommendation.create({
        data: {
          workspaceId: catalog.workspaceAId,
          listingId: catalog.listingA2Id,
          productId: catalog.productA1Id,
          mode: "TARGET_MARGIN",
          targetMarginPct: "0.150000",
          expectedPrice: 100_000n,
          targetPrice: 108_000n,
          feeRate: "0.190000",
          unitCost: 71_000n,
          currentContribution: 10_000n,
          targetContribution: 16_480n,
          currentMargin: "0.100000",
          targetMargin: "0.152593",
          costVersion: currentVersion,
          snapshotVersion: 1,
          costCompleteness: "COMPLETE",
          status: "READY",
          expiresAt,
        },
      });
      const recExpired = await prisma.priceRecommendation.create({
        data: {
          workspaceId: catalog.workspaceAId,
          listingId: catalog.listingA1Id,
          productId: catalog.productA1Id,
          mode: "TARGET_MARGIN",
          targetMarginPct: "0.150000",
          expectedPrice: 100_000n,
          targetPrice: 108_000n,
          feeRate: "0.190000",
          unitCost: 71_000n,
          currentContribution: 10_000n,
          targetContribution: 16_480n,
          currentMargin: "0.100000",
          targetMargin: "0.152593",
          costVersion: currentVersion,
          snapshotVersion: 1,
          costCompleteness: "COMPLETE",
          status: "EXPIRED",
          expiresAt,
        },
      });

      const updated = await costService.updateProductCost(
        actorA,
        catalog.productA1Id,
        {
          expectedVersion: currentVersion,
          cost: {
            cogs: "75000",
            packaging: "5000",
            sellerDiscount: "0",
            adsPerUnit: null,
            returnsPerUnit: null,
            otherFixedPerUnit: null,
            currencyCode: "IDR",
          },
          source: {
            cogs: "OWNER_INPUT",
            packaging: "OWNER_INPUT",
            sellerDiscount: "OWNER_INPUT",
          },
          assumptions: {},
        },
        {
          correlationId: "90000000-0000-4000-8000-000000000201",
          idempotencyKey: "cost-invalidation-test-1",
        },
      );

      expect(updated.cost.version).toBe(currentVersion + 1);
      expect(updated.invalidated).toEqual({
        recommendationCount: 2,
        proposalCount: 0,
      });

      const recsAfter = await prisma.priceRecommendation.findMany({
        where: { id: { in: [recReady1.id, recReady2.id, recExpired.id] } },
      });
      const statusById = new Map(recsAfter.map((r) => [r.id, r.status]));
      expect(statusById.get(recReady1.id)).toBe("STALE");
      expect(statusById.get(recReady2.id)).toBe("STALE");
      expect(statusById.get(recExpired.id)).toBe("EXPIRED");

      // Audit log recorded with non-PII operational metadata
      const audits = await prisma.auditLog.findMany({
        where: {
          workspaceId: catalog.workspaceAId,
          event: "PRODUCT_COST_UPDATED",
        },
      });
      expect(audits).toHaveLength(1);
      expect(audits[0]?.version).toBe(currentVersion + 1);
      expect(audits[0]?.payloadRedacted).toMatchObject({
        productId: catalog.productA1Id,
        previousVersion: currentVersion,
        newVersion: currentVersion + 1,
        invalidatedRecommendationCount: 2,
        invalidatedProposalCount: 0,
      });

      // Idempotent replay with same key + same payload returns exact cached response
      const replay = await costService.updateProductCost(
        actorA,
        catalog.productA1Id,
        {
          expectedVersion: currentVersion,
          cost: {
            cogs: "75000",
            packaging: "5000",
            sellerDiscount: "0",
            adsPerUnit: null,
            returnsPerUnit: null,
            otherFixedPerUnit: null,
            currencyCode: "IDR",
          },
          source: {
            cogs: "OWNER_INPUT",
            packaging: "OWNER_INPUT",
            sellerDiscount: "OWNER_INPUT",
          },
          assumptions: {},
        },
        {
          correlationId: "90000000-0000-4000-8000-000000000202",
          idempotencyKey: "cost-invalidation-test-1",
        },
      );
      expect(replay).toEqual(updated);
    });

    it("enforces strict cross-workspace tenant isolation (Workspace B owner gets 404 NOT_FOUND on Workspace A product)", async () => {
      await seedDemoAuthWorkspaces();
      const catalog = await seedDemoCatalogFixtures(prisma);
      const actorB = makeActor(catalog.workspaceBId, catalog.ownerBId);

      const beforeCount = await prisma.productCost.count({
        where: { workspaceId: catalog.workspaceAId, productId: catalog.productA1Id },
      });

      let caught: unknown;
      try {
        await costService.updateProductCost(
          actorB,
          catalog.productA1Id,
          {
            expectedVersion: 1,
            cost: {
              cogs: "99999",
              packaging: null,
              sellerDiscount: null,
              adsPerUnit: null,
              returnsPerUnit: null,
              otherFixedPerUnit: null,
              currencyCode: "IDR",
            },
            source: { cogs: "OWNER_INPUT" },
            assumptions: {},
          },
          { correlationId: "90000000-0000-4000-8000-000000000301" },
        );
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(AppError);
      expect((caught as AppError).code).toBe("NOT_FOUND");
      expect((caught as AppError).statusCode).toBe(404);

      const afterCount = await prisma.productCost.count({
        where: { workspaceId: catalog.workspaceAId, productId: catalog.productA1Id },
      });
      expect(afterCount).toBe(beforeCount);
    });
  },
);
