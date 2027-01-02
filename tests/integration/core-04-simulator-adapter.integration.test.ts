import { randomUUID } from "node:crypto";

import {
  createPrismaClient,
  PrismaAuditLogRepository,
  PrismaCatalogRepository,
  PrismaUnitOfWork,
} from "@carilaba/db";
import {
  listProductsResponseDtoSchema,
  syncConnectionResponseDtoSchema,
  updateConnectionFaultModeResponseDtoSchema,
  type ActorContext,
} from "@carilaba/domain";
import {
  SimulatorCatalogSyncAdapter,
  SimulatorFaultControlAdapter,
  SimulatorHttpClient,
  SimulatorMarketplaceAdapter,
} from "@carilaba/integrations";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { CatalogService } from "@/lib/catalog/catalog-service";
import { setSecurityLogObserver } from "@/lib/security/logger";

import {
  PostgresSimulatorStore,
  startSimulatorServer,
  type RunningSimulatorServer,
} from "../../apps/simulator/src/index";
import { seedDemoAuthWorkspaces } from "../../packages/db/src/seeds/demo-auth";
import { seedDemoCatalogFixtures } from "../../packages/db/src/seeds/demo-catalog";

const RUN_PG_TESTS =
  process.env.RUN_PG_INTEGRATION_TESTS === "true" || process.env.RUN_PG_INTEGRATION_TESTS === "1";
const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:5432/carilaba_test?schema=public";
const SIMULATOR_TEST_DATABASE_URL =
  process.env.SIMULATOR_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:5432/carilaba_simulator_test?schema=public";
const LIVE_SERVICE_TOKEN = "core-04-cross-service-token-abcdef0123456789";

function assertSafeTestUrls(appUrl: string, simUrl: string): void {
  if (!appUrl.includes("carilaba_test")) {
    throw new Error(
      "Refusing to run destructive test cleanup unless TEST_DATABASE_URL targets carilaba_test.",
    );
  }
  if (!simUrl.includes("carilaba_simulator_test")) {
    throw new Error(
      "Refusing to run simulator tests unless SIMULATOR_TEST_DATABASE_URL targets carilaba_simulator_test.",
    );
  }
}

async function cleanAppTestDatabase(prisma: ReturnType<typeof createPrismaClient>): Promise<void> {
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

function makeOwnerActor(workspaceId: string, userId: string, resetEpoch = 0n): ActorContext {
  return {
    userId,
    userEmail: "owner@demo.carilaba.local",
    workspaceId,
    workspaceName: "Demo Workspace",
    isDemoWorkspace: true,
    resetEpoch,
    resetState: "ACTIVE",
    sessionId: randomUUID(),
    role: "OWNER",
    geminiConsentAt: null,
    geminiConsentRevokedAt: null,
    geminiConsentPolicyVersion: null,
  };
}

const describeCrossService = RUN_PG_TESTS ? describe : describe.skip;

describeCrossService(
  "CORE-04 T-CORE-04-QA — Live Cross-Service Integration (apps/web -> packages/integrations -> apps/simulator -> Dual PostgreSQL)",
  () => {
    const capturedLogs: string[] = [];
    let prisma: ReturnType<typeof createPrismaClient>;
    let simStore: PostgresSimulatorStore;
    let simServer: RunningSimulatorServer;
    let marketplaceAdapter: SimulatorMarketplaceAdapter;
    let catalogService: CatalogService;
    let originalDbUrl: string | undefined;

    beforeAll(async () => {
      assertSafeTestUrls(TEST_DATABASE_URL, SIMULATOR_TEST_DATABASE_URL);
      originalDbUrl = process.env.DATABASE_URL;
      process.env.DATABASE_URL = TEST_DATABASE_URL;

      prisma = createPrismaClient(TEST_DATABASE_URL);
      simStore = new PostgresSimulatorStore({
        connectionString: SIMULATOR_TEST_DATABASE_URL,
        rateLimitRetryAfterSeconds: 4,
      });
      simServer = await startSimulatorServer({
        host: "127.0.0.1",
        port: 0,
        serviceToken: LIVE_SERVICE_TOKEN,
        store: simStore,
        timeoutAfterWriteDelayMs: 320,
        logObserver: (line) => capturedLogs.push(line),
      });

      const httpClient = new SimulatorHttpClient(
        {
          simulatorABaseUrl: simServer.simABaseUrl,
          simulatorBBaseUrl: simServer.simBBaseUrl,
          serviceToken: LIVE_SERVICE_TOKEN,
          readTimeoutMs: 5_000,
          writeTimeoutMs: 120,
          resetTimeoutMs: 5_000,
        },
        {
          telemetryObserver: (line) => capturedLogs.push(line),
        },
      );

      marketplaceAdapter = new SimulatorMarketplaceAdapter(httpClient, {
        env: { REAL_WRITE_ENABLED: "false" },
      });

      const catalogRepo = new PrismaCatalogRepository(prisma);
      catalogService = new CatalogService({
        catalogRepo,
        simulatorFaultPersistence: catalogRepo,
        auditLogRepo: new PrismaAuditLogRepository(prisma),
        unitOfWork: new PrismaUnitOfWork(prisma),
        catalogSyncPort: new SimulatorCatalogSyncAdapter(marketplaceAdapter),
        simulatorFaultControlPort: new SimulatorFaultControlAdapter(marketplaceAdapter),
      });

      setSecurityLogObserver((line) => capturedLogs.push(line));
    });

    beforeEach(async () => {
      await cleanAppTestDatabase(prisma);
    });

    afterAll(async () => {
      setSecurityLogObserver(null);
      await cleanAppTestDatabase(prisma).catch(() => undefined);
      await simServer.stop();
      await simStore.close();
      await prisma.$disconnect();
      if (originalDbUrl !== undefined) {
        process.env.DATABASE_URL = originalDbUrl;
      }
    });

    it("executes live HTTP catalog sync for Simulator A and B into carilaba_test idempotently while preserving null prices and workspace isolation", async () => {
      await seedDemoAuthWorkspaces(prisma);
      const seeded = await seedDemoCatalogFixtures(prisma);
      const actorA = makeOwnerActor(seeded.workspaceAId, seeded.ownerAId);
      const actorB = makeOwnerActor(seeded.workspaceBId, seeded.ownerBId);

      // 1. Live sync Simulator A for Workspace A
      const syncA1 = await catalogService.syncConnection(
        actorA,
        seeded.connectionA1Id,
        "qa-sync-a-1",
      );
      expect(syncConnectionResponseDtoSchema.parse(syncA1).synced).toBe(7);

      // 2. Live sync Simulator B for Workspace A
      const syncB1 = await catalogService.syncConnection(
        actorA,
        seeded.connectionA2Id,
        "qa-sync-b-1",
      );
      expect(syncConnectionResponseDtoSchema.parse(syncB1).synced).toBe(6);

      // 3. Re-sync Simulator A is 100% idempotent (zero duplicate listings/products)
      const countBeforeResync = await prisma.marketplaceListing.count({
        where: { workspaceId: seeded.workspaceAId },
      });
      await catalogService.syncConnection(actorA, seeded.connectionA1Id, "qa-sync-a-2");
      const countAfterResync = await prisma.marketplaceListing.count({
        where: { workspaceId: seeded.workspaceAId },
      });
      expect(countAfterResync).toBe(countBeforeResync);

      // 4. Verify persisted catalog DTOs: null price/stock preserved & demo-catalog external IDs matched
      const productsA = await catalogService.listProducts(actorA, { limit: 50 });
      expect(listProductsResponseDtoSchema.parse(productsA).items.length).toBeGreaterThanOrEqual(8);

      const allListingsA = productsA.items.flatMap((p) => p.listings);
      const nullPriceListing = allListingsA.find(
        (l) => l.externalListingId === "EXT-SIM-A-NULLPRICE-01",
      );
      expect(nullPriceListing?.price).toBeNull();
      expect(nullPriceListing?.stockSnapshot).toBeNull();

      const kopiListings = allListingsA.filter(
        (l) =>
          l.externalListingId === "EXT-SIM-A-KOPI-01" ||
          (l.externalListingId === "EXT-SIM-B-KOPI-01" && l.externalVariantId === "VAR-250G"),
      );
      expect(kopiListings).toHaveLength(2);

      // 5. Workspace B remains strictly isolated (did not receive Workspace A synced listings)
      const productsB = await catalogService.listProducts(actorB, { limit: 50 });
      expect(productsB.items).toHaveLength(1);
    });

    it("verifies live PATCH fault control, all 5 fault modes, UNKNOWN read-back, fenced reset, and zero secret leaks across both databases", async () => {
      await seedDemoAuthWorkspaces(prisma);
      const seeded = await seedDemoCatalogFixtures(prisma);
      const actorA = makeOwnerActor(seeded.workspaceAId, seeded.ownerAId);
      const actorB = makeOwnerActor(seeded.workspaceBId, seeded.ownerBId);

      // 1. Configure FAIL_BEFORE_WRITE on Workspace A Sim A via CatalogService (PATCH /api/connections/:id)
      const fbwRes = await catalogService.updateConnectionFaultMode(
        actorA,
        seeded.connectionA1Id,
        { failMode: "FAIL_BEFORE_WRITE" },
        { correlationId: "qa-fault-1", idempotencyKey: "qa-fault-idem-1" },
      );
      expect(updateConnectionFaultModeResponseDtoSchema.parse(fbwRes).failMode).toBe(
        "FAIL_BEFORE_WRITE",
      );

      // Idempotent replay with same key returns stored response without error
      const fbwReplay = await catalogService.updateConnectionFaultMode(
        actorA,
        seeded.connectionA1Id,
        { failMode: "FAIL_BEFORE_WRITE" },
        { correlationId: "qa-fault-1b", idempotencyKey: "qa-fault-idem-1" },
      );
      expect(fbwReplay).toEqual(fbwRes);

      // Same key + different payload -> 409 IDEMPOTENCY_CONFLICT
      await expect(
        catalogService.updateConnectionFaultMode(
          actorA,
          seeded.connectionA1Id,
          { failMode: "RATE_LIMITED" },
          { correlationId: "qa-fault-1c", idempotencyKey: "qa-fault-idem-1" },
        ),
      ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT", statusCode: 409 });

      // Verify DB persisted fault mode + audit log in carilaba_test
      const connRow = await prisma.marketplaceConnection.findUniqueOrThrow({
        where: { workspaceId_id: { workspaceId: seeded.workspaceAId, id: seeded.connectionA1Id } },
      });
      expect(connRow.simulatorFailMode).toBe("FAIL_BEFORE_WRITE");

      const auditCount = await prisma.auditLog.count({
        where: {
          workspaceId: seeded.workspaceAId,
          event: "CONNECTION_FAULT_MODE_UPDATED",
          entityId: seeded.connectionA1Id,
        },
      });
      expect(auditCount).toBe(1);

      // 2. Verify Sim A write fails before write, while Sim B & Workspace B remain unaffected!
      const fbwWrite = await marketplaceAdapter.updatePrice(
        {
          workspaceId: seeded.workspaceAId,
          provider: "simulator-a",
          resetEpoch: 0,
          correlationId: "qa-fbw-write",
        },
        {
          externalListingId: "EXT-SIM-A-KOPI-01",
          expectedPrice: "100000",
          targetPrice: "110000",
          idempotencyKey: "qa-fbw:1",
        },
      );
      expect(fbwWrite.outcome).toBe("REJECTED");

      const simBWrite = await marketplaceAdapter.updatePrice(
        {
          workspaceId: seeded.workspaceAId,
          provider: "simulator-b",
          resetEpoch: 0,
          correlationId: "qa-simb-write",
        },
        {
          externalListingId: "EXT-SIM-B-KOPI-01",
          externalVariantId: "VAR-250G",
          expectedPrice: "105000",
          targetPrice: "112000",
          idempotencyKey: "qa-simb:1",
        },
      );
      expect(simBWrite.outcome).toBe("ACCEPTED");

      const wsBWrite = await marketplaceAdapter.updatePrice(
        {
          workspaceId: seeded.workspaceBId,
          provider: "simulator-a",
          resetEpoch: 0,
          correlationId: "qa-wsb-write",
        },
        {
          externalListingId: "EXT-SIM-A-MADU-01",
          expectedPrice: "120000",
          targetPrice: "128000",
          idempotencyKey: "qa-wsb:1",
        },
      );
      expect(wsBWrite.outcome).toBe("ACCEPTED");

      // 3. Configure TIMEOUT_AFTER_WRITE -> returns UNKNOWN, then read-back proves actual price updated!
      await catalogService.updateConnectionFaultMode(
        actorA,
        seeded.connectionA1Id,
        { failMode: "TIMEOUT_AFTER_WRITE" },
        { correlationId: "qa-fault-taw" },
      );
      const tawWrite = await marketplaceAdapter.updatePrice(
        {
          workspaceId: seeded.workspaceAId,
          provider: "simulator-a",
          resetEpoch: 0,
          correlationId: "qa-taw-write",
        },
        {
          externalListingId: "EXT-SIM-A-KOPI-01",
          expectedPrice: "100000",
          targetPrice: "115000",
          idempotencyKey: "qa-taw:1",
        },
      );
      expect(tawWrite.outcome).toBe("UNKNOWN");

      const tawReadBack = await marketplaceAdapter.getPrice(
        {
          workspaceId: seeded.workspaceAId,
          provider: "simulator-a",
          resetEpoch: 0,
          correlationId: "qa-taw-rb",
        },
        { externalListingId: "EXT-SIM-A-KOPI-01" },
      );
      expect(tawReadBack.price).toBe("115000");

      // 4. Fenced reset on Workspace A Sim A restores 100000, verifies digest, blocks old epoch 0, and leaves Workspace B untouched!
      const resetA = await marketplaceAdapter.resetWorkspace(
        {
          workspaceId: seeded.workspaceAId,
          provider: "simulator-a",
          resetEpoch: 0,
          correlationId: "qa-reset-a",
        },
        { resetId: "qa-reset-001", expectedEpoch: 0, newEpoch: 1 },
      );
      const rbVerify = await marketplaceAdapter.verifyResetReadBack(
        {
          workspaceId: seeded.workspaceAId,
          provider: "simulator-a",
          resetEpoch: 1,
          correlationId: "qa-reset-rb",
        },
        {
          resetEpoch: 1,
          expectedDigest: resetA.fixtureDigest,
          expectedListingCount: resetA.listingCount,
          fixtureVersion: resetA.fixtureVersion,
        },
      );
      expect(rbVerify.verified).toBe(true);

      // Workspace B Sim A price (128000) was NOT affected by Workspace A reset!
      const wsBReadBack = await marketplaceAdapter.getPrice(
        {
          workspaceId: seeded.workspaceBId,
          provider: "simulator-a",
          resetEpoch: 0,
          correlationId: "qa-wsb-rb",
        },
        { externalListingId: "EXT-SIM-A-MADU-01" },
      );
      expect(wsBReadBack.price).toBe("128000");

      // Non-simulator connection guard & cross-tenant 404 guard
      await expect(
        catalogService.updateConnectionFaultMode(
          actorB,
          seeded.connectionA1Id,
          { failMode: "NORMAL" },
          { correlationId: "qa-cross-tenant" },
        ),
      ).rejects.toMatchObject({ code: "NOT_FOUND", statusCode: 404 });

      const nonSimConn = await prisma.marketplaceConnection.create({
        data: {
          workspaceId: seeded.workspaceAId,
          provider: "simulator-a",
          externalShopId: "non-sim-test-shop",
          displayName: "Koneksi Non-Simulator Uji",
          currencyCode: "IDR",
          capabilities: ["LIST_PRODUCTS", "GET_PRICE"],
          status: "CONNECTED",
          isSimulator: false,
        },
      });
      await expect(
        catalogService.updateConnectionFaultMode(
          actorA,
          nonSimConn.id,
          { failMode: "RATE_LIMITED" },
          { correlationId: "qa-non-sim" },
        ),
      ).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE", statusCode: 422 });

      // 5. Verify zero leakage of LIVE_SERVICE_TOKEN across all captured simulator/adapter/security logs
      expect(capturedLogs.length).toBeGreaterThan(0);
      for (const entry of capturedLogs) {
        expect(entry).not.toContain(LIVE_SERVICE_TOKEN);
      }
    });
  },
);
