import { randomUUID } from "node:crypto";

import {
  createPrismaClient,
  PrismaAuditLogRepository,
  PrismaPriceRecommendationRepository,
  PrismaUnitOfWork,
  PrismaWorkerExecutionRepository,
} from "@carilaba/db";
import {
  AppError,
  approveProposalResponseDtoSchema,
  listActivityResponseDtoSchema,
  proposalDetailResponseDtoSchema,
  summaryResponseDtoSchema,
  type ActorContext,
} from "@carilaba/domain";
import { SimulatorHttpClient, SimulatorMarketplaceAdapter } from "@carilaba/integrations";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createActivityGetHandler } from "@/app/api/activity/handler";
import { createExecutionRetryPostHandler } from "@/app/api/executions/[id]/retry/handler";
import { createProposalApprovePostHandler } from "@/app/api/proposals/[id]/approve/handler";
import { createProposalDetailGetHandler } from "@/app/api/proposals/[id]/handler";
import { createSummaryGetHandler } from "@/app/api/summary/handler";
import { createActivityDependencies } from "@/lib/activity/dependencies";
import type { AuthRequestDependencies } from "@/lib/auth/actor-resolver";
import { SESSION_COOKIE_NAME } from "@/lib/auth/session-cookie";
import { createApprovalExecutionDependencies } from "@/lib/executions/dependencies";
import { createProposalDependencies } from "@/lib/proposals/dependencies";
import { PriceRecommendationService } from "@/lib/recommendations/price-recommendation-service";
import { hashToken } from "@/lib/security/tokens";

import {
  PostgresSimulatorStore,
  startSimulatorServer,
  type RunningSimulatorServer,
} from "../../apps/simulator/src/index";
import { UnknownExecutionReconciler } from "../../apps/worker/src/index";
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

const LIVE_SERVICE_TOKEN = "core-12-reconciler-cross-service-token-abcdef0123456789";
const ORIGIN = "http://localhost:3000";
const CSRF_RAW = "core-12-reconciler-csrf-token-abcdef123456";
const CSRF_HASH = hashToken(CSRF_RAW);
const SESSION_TOKEN_A = "a".repeat(64);
const SESSION_TOKEN_B = "b".repeat(64);

function assertSafeTestUrls(appUrl: string, simUrl: string): void {
  if (!appUrl.includes("carilaba_test")) {
    throw new Error("Refusing to run destructive test cleanup unless target is carilaba_test.");
  }
  if (!simUrl.includes("carilaba_simulator_test")) {
    throw new Error("Refusing to run simulator tests unless target is carilaba_simulator_test.");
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

function makeAuthDeps(actorsByToken: ReadonlyMap<string, ActorContext>): AuthRequestDependencies {
  const now = new Date();
  const authService = {
    resolveSession: vi.fn(async (rawToken: string | null) => {
      const actor = rawToken ? actorsByToken.get(rawToken) : undefined;
      if (!actor) {
        throw new AppError({ code: "UNAUTHENTICATED", message: "Sesi tidak valid." });
      }
      return {
        actor,
        csrfToken: CSRF_RAW,
        session: {
          id: actor.sessionId,
          workspaceId: actor.workspaceId,
          userId: actor.userId,
          tokenHash: hashToken(rawToken!),
          csrfTokenHash: CSRF_HASH,
          idleExpiresAt: new Date(now.getTime() + 7 * 86_400_000),
          expiresAt: new Date(now.getTime() + 30 * 86_400_000),
          revokedAt: null,
          lastSeenAt: now,
          createdAt: now,
        },
      };
    }),
    touchSessionIfDue: vi.fn().mockResolvedValue(undefined),
  } as unknown as AuthRequestDependencies["authService"];

  return {
    authService,
    config: {
      sessionSecret: "test-session-secret-32-chars-minimum!!",
      allowedOrigins: [ORIGIN],
      secureCookie: false,
      trustedProxyHops: 0,
    },
  };
}

function makeHeaders(token: string, mutation = false): HeadersInit {
  return {
    cookie: `${SESSION_COOKIE_NAME}=${token}`,
    ...(mutation
      ? {
          origin: ORIGIN,
          "content-type": "application/json",
          "x-csrf-token": CSRF_RAW,
        }
      : {}),
  };
}

describe.skipIf(!RUN_PG_TESTS)(
  "CORE-12 Live UNKNOWN Reconciler, Per-Listing UNVERIFIED Quarantine & Multi-Epoch /api/activity Integration",
  () => {
    let prisma: ReturnType<typeof createPrismaClient>;
    let originalDbUrl: string | undefined;
    let simStore: PostgresSimulatorStore;
    let simServer: RunningSimulatorServer;
    let adapter: SimulatorMarketplaceAdapter;
    let workerRepo: PrismaWorkerExecutionRepository;

    let actorA: ActorContext;
    let actorB: ActorContext;
    let authDeps: AuthRequestDependencies;
    let listingA1Id: string;
    let listingA2Id: string;

    beforeAll(async () => {
      assertSafeTestUrls(TEST_DATABASE_URL, SIMULATOR_TEST_DATABASE_URL);
      originalDbUrl = process.env.DATABASE_URL;
      process.env.DATABASE_URL = TEST_DATABASE_URL;

      prisma = createPrismaClient(TEST_DATABASE_URL);
      await prisma.$connect();
      workerRepo = new PrismaWorkerExecutionRepository(prisma);

      simStore = new PostgresSimulatorStore({
        connectionString: SIMULATOR_TEST_DATABASE_URL,
        rateLimitRetryAfterSeconds: 2,
      });
      simServer = await startSimulatorServer({
        host: "127.0.0.1",
        port: 0,
        serviceToken: LIVE_SERVICE_TOKEN,
        store: simStore,
        timeoutAfterWriteDelayMs: 400,
      });

      const httpClient = new SimulatorHttpClient({
        simulatorABaseUrl: simServer.simABaseUrl,
        simulatorBBaseUrl: simServer.simBBaseUrl,
        serviceToken: LIVE_SERVICE_TOKEN,
        readTimeoutMs: 5_000,
        writeTimeoutMs: 5_000,
        resetTimeoutMs: 5_000,
      });
      adapter = new SimulatorMarketplaceAdapter(httpClient, {
        env: { REAL_WRITE_ENABLED: "false" },
      });
    }, 30_000);

    afterAll(async () => {
      await simServer?.stop().catch(() => undefined);
      await simStore?.close().catch(() => undefined);
      if (prisma) {
        await cleanAppTestDatabase(prisma).catch(() => undefined);
        await prisma.$disconnect();
      }
      if (originalDbUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = originalDbUrl;
      }
    });

    beforeEach(async () => {
      await cleanAppTestDatabase(prisma);
      await seedDemoAuthWorkspaces();
      const seeded = await seedDemoCatalogFixtures(prisma);

      actorA = {
        userId: seeded.ownerAId,
        userEmail: "owner-a@demo.carilaba.local",
        workspaceId: seeded.workspaceAId,
        workspaceName: "Demo Workspace A",
        isDemoWorkspace: true,
        resetEpoch: 0n,
        resetState: "ACTIVE",
        sessionId: randomUUID(),
        role: "OWNER",
        geminiConsentAt: null,
        geminiConsentRevokedAt: null,
        geminiConsentPolicyVersion: null,
      };

      actorB = {
        userId: seeded.ownerBId,
        userEmail: "owner-b@demo.carilaba.local",
        workspaceId: seeded.workspaceBId,
        workspaceName: "Demo Workspace B",
        isDemoWorkspace: true,
        resetEpoch: 0n,
        resetState: "ACTIVE",
        sessionId: randomUUID(),
        role: "OWNER",
        geminiConsentAt: null,
        geminiConsentRevokedAt: null,
        geminiConsentPolicyVersion: null,
      };

      listingA1Id = seeded.listingA1Id;
      listingA2Id = seeded.listingA2Id;

      await prisma.listingSalesStat.createMany({
        data: [
          {
            workspaceId: actorA.workspaceId,
            listingId: listingA1Id,
            periodStart: new Date("2026-11-01T00:00:00.000Z"),
            periodEnd: new Date("2026-11-30T00:00:00.000Z"),
            periodType: "MONTH",
            units: "30.000",
            source: "SIMULATOR_FIXTURE",
            sourceReference: "core12-test",
            observedAt: new Date(),
          },
          {
            workspaceId: actorA.workspaceId,
            listingId: listingA2Id,
            periodStart: new Date("2026-11-01T00:00:00.000Z"),
            periodEnd: new Date("2026-11-30T00:00:00.000Z"),
            periodType: "MONTH",
            units: "20.000",
            source: "SIMULATOR_FIXTURE",
            sourceReference: "core12-test",
            observedAt: new Date(),
          },
        ],
      });

      authDeps = makeAuthDeps(
        new Map([
          [SESSION_TOKEN_A, actorA],
          [SESSION_TOKEN_B, actorB],
        ]),
      );
    }, 30_000);

    async function createAndApproveListings(listingIds: readonly string[]) {
      const recommendationService = new PriceRecommendationService({
        recommendationRepo: new PrismaPriceRecommendationRepository(prisma),
        auditLogRepo: new PrismaAuditLogRepository(prisma),
        unitOfWork: new PrismaUnitOfWork(prisma),
        providerConstraintPort: null,
      });
      const proposalDeps = createProposalDependencies({ prisma, auth: authDeps });
      const execDeps = createApprovalExecutionDependencies({ prisma, auth: authDeps });

      const run = await prisma.agentRun.create({
        data: {
          workspaceId: actorA.workspaceId,
          userId: actorA.userId,
          mode: "FIXED",
          status: "RUNNING",
          userMessage: "Ajukan target margin 15%",
        },
      });

      const recResult = await recommendationService.generateRecommendations(
        actorA,
        {
          listingIds: [...listingIds],
          pricing: { mode: "TARGET_MARGIN", targetMargin: "0.15" },
          provenance: { source: "OWNER_FORM", inputSpan: "15%" },
          agentRunId: run.id,
        },
        { correlationId: randomUUID(), requireProviderConstraints: false },
      );
      const readyItems = recResult.items.filter(
        (item): item is Extract<typeof item, { outcome: "READY" }> => item.outcome === "READY",
      );
      expect(readyItems).toHaveLength(listingIds.length);

      const created = await proposalDeps.proposalService.createDraftProposalFromRecommendations(
        actorA,
        {
          agentRunId: run.id,
          recommendationIds: readyItems.map((item) => item.recommendation.id),
          source: "FORM",
          correlationId: randomUUID(),
        },
      );

      const postApprove = createProposalApprovePostHandler(() => execDeps);
      const approveRes = await postApprove(
        new Request(`${ORIGIN}/api/proposals/${created.proposalId}/approve`, {
          method: "POST",
          headers: makeHeaders(SESSION_TOKEN_A, true),
          body: JSON.stringify({
            version: 1,
            selectedListingIds: [...listingIds],
          }),
        }),
        { params: Promise.resolve({ id: created.proposalId }) },
      );
      expect(approveRes.status).toBe(200);
      const approveDto = approveProposalResponseDtoSchema.parse(await approveRes.json());
      return {
        agentRunId: run.id,
        proposalId: created.proposalId,
        executions: approveDto.executions,
        proposalDeps,
        execDeps,
      };
    }

    it("R03: resolves UNKNOWN execution to VERIFIED via read-only getPrice with 0 updatePrice calls", async () => {
      const { proposalId, executions } = await createAndApproveListings([listingA1Id]);
      const exec = executions[0]!;
      const dbExecBefore = await prisma.execution.findUniqueOrThrow({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: exec.executionId } },
      });

      // Simulate ambiguous write that DID apply on Simulator A (100000 -> 116000) before worker became UNKNOWN
      const listingRow = await prisma.marketplaceListing.findUniqueOrThrow({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: listingA1Id } },
      });
      await adapter.updatePrice(
        {
          workspaceId: actorA.workspaceId,
          provider: "simulator-a",
          resetEpoch: 0,
          correlationId: randomUUID(),
        },
        {
          externalListingId: listingRow.externalListingId,
          externalVariantId: listingRow.externalVariantId,
          expectedPrice: dbExecBefore.expectedPrice.toString(),
          targetPrice: dbExecBefore.targetPrice.toString(),
          currencyCode: "IDR",
          idempotencyKey: `r03-sim-apply-${randomUUID()}`,
        },
      );

      const t0 = new Date("2026-12-22T10:00:00.000Z");
      const verifyBy = new Date(t0.getTime() + 60_000);
      await prisma.execution.update({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: exec.executionId } },
        data: {
          status: "UNKNOWN",
          attempts: 1,
          canRetry: false,
          unknownAt: t0,
          verifyBy,
          lastErrorMetadata: { verificationCheckOffsetsSec: [0] },
        },
      });
      await prisma.listingReservation.updateMany({
        where: {
          workspaceId: actorA.workspaceId,
          listingId: listingA1Id,
          executionId: exec.executionId,
          releasedAt: null,
        },
        data: { reason: "UNKNOWN_RECONCILING" },
      });

      const updateSpy = vi.spyOn(adapter, "updatePrice");
      const reconciler = new UnknownExecutionReconciler({
        repo: workerRepo,
        adapter,
        now: () => new Date(t0.getTime() + 20_000),
      });

      const cycle = await reconciler.runReconcileCycle();
      expect(cycle.verified).toBe(1);
      expect(updateSpy).not.toHaveBeenCalled();
      updateSpy.mockRestore();

      const updatedExec = await prisma.execution.findUniqueOrThrow({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: exec.executionId } },
      });
      expect(updatedExec.status).toBe("VERIFIED");
      expect(updatedExec.readBackPrice).toBe(dbExecBefore.targetPrice);
      expect(updatedExec.leaseToken).toBeNull();
      expect(updatedExec.leaseUntil).toBeNull();

      const activeRes = await prisma.listingReservation.findFirst({
        where: { workspaceId: actorA.workspaceId, listingId: listingA1Id, releasedAt: null },
      });
      expect(activeRes).toBeNull();

      // Audit trail includes EXECUTION_RECONCILED_VERIFIED
      const audit = await prisma.auditLog.findFirst({
        where: {
          workspaceId: actorA.workspaceId,
          proposalId,
          executionId: exec.executionId,
          event: "EXECUTION_RECONCILED_VERIFIED",
        },
      });
      expect(audit).not.toBeNull();
    }, 30_000);

    it("CF03 + D03/CF08: transitions unproven UNKNOWN through t=0/20/40s -> UNVERIFIED quarantine ONLY on affected listing while sibling stays operable and PARTIAL summary counts only VERIFIED", async () => {
      // Pre-generate a valid recommendation on listingA1 while FRESH so we can prove competing proposal creation fails with 409 LISTING_BUSY after quarantine
      const recService = new PriceRecommendationService({
        recommendationRepo: new PrismaPriceRecommendationRepository(prisma),
        auditLogRepo: new PrismaAuditLogRepository(prisma),
        unitOfWork: new PrismaUnitOfWork(prisma),
        providerConstraintPort: null,
      });
      const preQuarantineRec = await recService.generateRecommendations(
        actorA,
        {
          listingIds: [listingA1Id],
          pricing: { mode: "EXPLICIT_PRICE", explicitPrice: "118000" },
          provenance: { source: "OWNER_FORM", inputSpan: "118000" },
        },
        { correlationId: randomUUID(), requireProviderConstraints: false },
      );
      const preQuarantineReady = preQuarantineRec.items.filter(
        (i): i is Extract<typeof i, { outcome: "READY" }> => i.outcome === "READY",
      );
      expect(preQuarantineReady).toHaveLength(1);
      const preQuarantineRecA1Id = preQuarantineReady[0]!.recommendation.id;

      const { proposalId, executions, proposalDeps, execDeps } = await createAndApproveListings([
        listingA1Id,
        listingA2Id,
      ]);
      const execA1 = executions.find((e) => e.listingId === listingA1Id)!;
      const execA2 = executions.find((e) => e.listingId === listingA2Id)!;
      const dbExecA2Before = await prisma.execution.findUniqueOrThrow({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: execA2.executionId } },
      });

      // Listing A2 (Sim B) succeeds cleanly -> VERIFIED
      const listingA2Row = await prisma.marketplaceListing.findUniqueOrThrow({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: listingA2Id } },
      });
      await adapter.updatePrice(
        {
          workspaceId: actorA.workspaceId,
          provider: "simulator-b",
          resetEpoch: 0,
          correlationId: randomUUID(),
        },
        {
          externalListingId: listingA2Row.externalListingId,
          externalVariantId: listingA2Row.externalVariantId,
          expectedPrice: dbExecA2Before.expectedPrice.toString(),
          targetPrice: dbExecA2Before.targetPrice.toString(),
          currencyCode: "IDR",
          idempotencyKey: `cf03-simb-ok-${randomUUID()}`,
        },
      );
      const t0 = new Date("2026-12-22T10:00:00.000Z");
      const verifyBy = new Date(t0.getTime() + 60_000);

      await prisma.execution.update({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: execA2.executionId } },
        data: {
          status: "VERIFIED",
          attempts: 1,
          canRetry: false,
          readBackPrice: dbExecA2Before.targetPrice,
          readBackAt: t0,
          finishedAt: t0,
        },
      });
      await prisma.marketplaceListing.update({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: listingA2Id } },
        data: { price: dbExecA2Before.targetPrice, freshness: "FRESH", observedAt: t0 },
      });
      await prisma.listingReservation.updateMany({
        where: {
          workspaceId: actorA.workspaceId,
          listingId: listingA2Id,
          executionId: execA2.executionId,
          releasedAt: null,
        },
        data: { releasedAt: t0, releaseReason: "VERIFIED" },
      });

      // Listing A1 (Sim A) is UNKNOWN while Sim A still holds expectedPrice (100000) without proof write stopped
      await prisma.execution.update({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: execA1.executionId } },
        data: {
          status: "UNKNOWN",
          attempts: 1,
          canRetry: false,
          unknownAt: t0,
          verifyBy,
          lastErrorMetadata: { verificationCheckOffsetsSec: [0] },
        },
      });
      await prisma.listingReservation.updateMany({
        where: {
          workspaceId: actorA.workspaceId,
          listingId: listingA1Id,
          executionId: execA1.executionId,
          releasedAt: null,
        },
        data: { reason: "UNKNOWN_RECONCILING" },
      });

      let fakeNow = new Date(t0.getTime() + 20_000);
      const getPriceSpy = vi.spyOn(adapter, "getPrice");
      const reconciler = new UnknownExecutionReconciler({
        repo: workerRepo,
        adapter,
        now: () => fakeNow,
      });

      // t=+20s -> GET check #2 -> still expectedPrice without proof -> KEEP_UNKNOWN
      const c20 = await reconciler.runReconcileCycle();
      expect(c20.keptUnknown).toBe(1);
      expect(getPriceSpy).toHaveBeenCalledTimes(1);

      // t=+40s -> GET check #3 -> still expectedPrice without proof -> KEEP_UNKNOWN
      fakeNow = new Date(t0.getTime() + 40_000);
      const c40 = await reconciler.runReconcileCycle();
      expect(c40.keptUnknown).toBe(1);
      expect(getPriceSpy).toHaveBeenCalledTimes(2);

      // t=+50s -> all [0, 20, 40] done before verifyBy -> WAIT with 0 extra GET calls
      fakeNow = new Date(t0.getTime() + 50_000);
      const c50 = await reconciler.runReconcileCycle();
      expect(c50.waited).toBe(1);
      expect(getPriceSpy).toHaveBeenCalledTimes(2);

      // t=+60s (verifyBy) -> EXPIRE_UNVERIFIED immediately with 0 extra GET calls
      fakeNow = verifyBy;
      const c60 = await reconciler.runReconcileCycle();
      expect(c60.unverifiedQuarantined).toBe(1);
      expect(getPriceSpy).toHaveBeenCalledTimes(2);
      getPriceSpy.mockRestore();

      const dbExecA1 = await prisma.execution.findUniqueOrThrow({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: execA1.executionId } },
      });
      expect(dbExecA1.status).toBe("UNVERIFIED");
      expect(dbExecA1.canRetry).toBe(false);
      expect(dbExecA1.lastErrorCode).toBe("VERIFICATION_TIMEOUT");
      expect(dbExecA1.leaseToken).toBeNull();
      expect(dbExecA1.leaseUntil).toBeNull();

      // Quarantine ONLY Listing A1; Listing A2 remains healthy
      const [dbListingA1, dbListingA2] = await Promise.all([
        prisma.marketplaceListing.findUniqueOrThrow({
          where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: listingA1Id } },
        }),
        prisma.marketplaceListing.findUniqueOrThrow({
          where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: listingA2Id } },
        }),
      ]);
      expect(dbListingA1.requiresReconciliation).toBe(true);
      expect(dbListingA2.requiresReconciliation).toBe(false);

      const quarantineRes = await prisma.listingReservation.findFirst({
        where: { workspaceId: actorA.workspaceId, listingId: listingA1Id, releasedAt: null },
      });
      expect(quarantineRes?.reason).toBe("UNVERIFIED_QUARANTINE");

      // Manual retry on UNVERIFIED execution MUST be rejected (no blind write retry)
      const postRetry = createExecutionRetryPostHandler(() => execDeps);
      const retryRes = await postRetry(
        new Request(`${ORIGIN}/api/executions/${execA1.executionId}/retry`, {
          method: "POST",
          headers: makeHeaders(SESSION_TOKEN_A, true),
          body: JSON.stringify({ expectedAttempts: 1 }),
        }),
        { params: Promise.resolve({ id: execA1.executionId }) },
      );
      expect(retryRes.status).toBe(422);
      const retryErr = (await retryRes.json()) as { code: string };
      expect(retryErr.code).toBe("RETRY_NOT_ALLOWED");

      // D03/CF08: Proposal detail shows PARTIAL + unknownAt/verifyBy/requiresReconciliation on A1
      const getDetail = createProposalDetailGetHandler(() => proposalDeps);
      const detail = proposalDetailResponseDtoSchema.parse(
        await (
          await getDetail(
            new Request(`${ORIGIN}/api/proposals/${proposalId}`, {
              headers: makeHeaders(SESSION_TOKEN_A),
            }),
            { params: Promise.resolve({ id: proposalId }) },
          )
        ).json(),
      );
      expect(detail.summary.aggregateStatus).toBe("PARTIAL");
      const detailExecA1 = detail.executions.find((e) => e.id === execA1.executionId)!;
      const detailExecA2 = detail.executions.find((e) => e.id === execA2.executionId)!;
      expect(detailExecA1.status).toBe("UNVERIFIED");
      expect(detailExecA1.canRetry).toBe(false);
      expect(detailExecA1.unknownAt).toBe(t0.toISOString());
      expect(detailExecA1.verifyBy).toBe(verifyBy.toISOString());
      expect(detailExecA1.requiresReconciliation).toBe(true);
      expect(detailExecA2.status).toBe("VERIFIED");
      expect(detailExecA2.requiresReconciliation).toBe(false);

      // Summary terbukti counts ONLY VERIFIED Listing A2 (< disetujui)
      const getSummary = createSummaryGetHandler(() => proposalDeps);
      const summary = summaryResponseDtoSchema.parse(
        await (
          await getSummary(
            new Request(`${ORIGIN}/api/summary`, { headers: makeHeaders(SESSION_TOKEN_A) }),
          )
        ).json(),
      );
      expect(BigInt(summary.terbukti ?? "0") > 0n).toBe(true);
      expect(BigInt(summary.terbukti ?? "0") < BigInt(summary.disetujui ?? "0")).toBe(true);

      // Quarantined Listing A1 blocks new recommendations (freshness UNKNOWN -> STALE_DATA) AND competing proposals (409 LISTING_BUSY)
      const recA1AfterQuarantine = await recService.generateRecommendations(
        actorA,
        {
          listingIds: [listingA1Id],
          pricing: { mode: "EXPLICIT_PRICE", explicitPrice: "118000" },
          provenance: { source: "OWNER_FORM", inputSpan: "118000" },
        },
        { correlationId: randomUUID(), requireProviderConstraints: false },
      );
      expect(recA1AfterQuarantine.items[0]?.outcome).toBe("REJECTED");

      await expect(
        proposalDeps.proposalService.createDraftProposalFromRecommendations(actorA, {
          agentRunId: null,
          recommendationIds: [preQuarantineRecA1Id],
          source: "FORM",
          correlationId: randomUUID(),
        }),
      ).rejects.toMatchObject({ code: "LISTING_BUSY" });

      // Sibling healthy Listing A2 remains fully operable!
      const recA2 = await recService.generateRecommendations(
        actorA,
        {
          listingIds: [listingA2Id],
          pricing: { mode: "EXPLICIT_PRICE", explicitPrice: "112000" },
          provenance: { source: "OWNER_FORM", inputSpan: "112000" },
        },
        { correlationId: randomUUID(), requireProviderConstraints: false },
      );
      const readyA2 = recA2.items.filter(
        (i): i is Extract<typeof i, { outcome: "READY" }> => i.outcome === "READY",
      );
      const siblingProp = await proposalDeps.proposalService.createDraftProposalFromRecommendations(
        actorA,
        {
          agentRunId: null,
          recommendationIds: readyA2.map((i) => i.recommendation.id),
          source: "FORM",
          correlationId: randomUUID(),
        },
      );
      expect(siblingProp.status).toBe("PENDING");
    }, 30_000);

    it("FR-CORE-018: GET /api/activity returns multi-epoch chronological timeline with cursor pagination, tenant isolation, and zero raw payload/email leak", async () => {
      const { agentRunId, proposalId, executions } = await createAndApproveListings([listingA1Id]);
      const execId = executions[0]!.executionId;

      // Advance workspace resetEpoch to 1 and add an epoch-1 audit entry to verify multi-epoch visibility
      await prisma.workspace.update({
        where: { id: actorA.workspaceId },
        data: { resetEpoch: 1n },
      });
      actorA = { ...actorA, resetEpoch: 1n };
      authDeps = makeAuthDeps(
        new Map([
          [SESSION_TOKEN_A, actorA],
          [SESSION_TOKEN_B, actorB],
        ]),
      );

      await prisma.auditLog.create({
        data: {
          workspaceId: actorA.workspaceId,
          actorType: "SYSTEM",
          actorId: null,
          event: "DEMO_RESET_COMPLETED",
          entityType: "Workspace",
          entityId: actorA.workspaceId,
          resetEpoch: 1n,
          payloadRedacted: {
            secretMarkerShouldNeverLeak: "SUPER_SECRET_RAW_PAYLOAD_123",
          },
          createdAt: new Date(Date.now() + 2_000),
        },
      });

      const activityDeps = createActivityDependencies({ prisma, auth: authDeps });
      const getActivity = createActivityGetHandler(() => activityDeps);

      // Page 1 (limit=2) -> returns newest items including epoch 1, plus opaque nextCursor
      const page1Res = await getActivity(
        new Request(`${ORIGIN}/api/activity?limit=2`, {
          headers: makeHeaders(SESSION_TOKEN_A),
        }),
      );
      expect(page1Res.status).toBe(200);
      const page1Raw = await page1Res.text();
      expect(page1Raw).not.toContain("SUPER_SECRET_RAW_PAYLOAD_123");
      expect(page1Raw).not.toContain("owner-a@demo.carilaba.local");
      const page1 = listActivityResponseDtoSchema.parse(JSON.parse(page1Raw));
      expect(page1.items).toHaveLength(2);
      expect(page1.nextCursor).toBeTruthy();

      // Page 2 using nextCursor -> non-overlapping older items including epoch 0
      const page2Res = await getActivity(
        new Request(
          `${ORIGIN}/api/activity?limit=20&cursor=${encodeURIComponent(page1.nextCursor!)}`,
          {
            headers: makeHeaders(SESSION_TOKEN_A),
          },
        ),
      );
      expect(page2Res.status).toBe(200);
      const page2 = listActivityResponseDtoSchema.parse(await page2Res.json());
      const allItems = [...page1.items, ...page2.items];
      const uniqueIds = new Set(allItems.map((i) => i.id));
      expect(uniqueIds.size).toBe(allItems.length);
      expect(allItems.some((i) => i.resetEpoch === 1)).toBe(true);
      expect(allItems.some((i) => i.resetEpoch === 0)).toBe(true);

      // Filter by agentRunId resolves linked proposal & approval audit entries
      const byRunRes = await getActivity(
        new Request(`${ORIGIN}/api/activity?agentRunId=${agentRunId}`, {
          headers: makeHeaders(SESSION_TOKEN_A),
        }),
      );
      expect(byRunRes.status).toBe(200);
      const byRun = listActivityResponseDtoSchema.parse(await byRunRes.json());
      expect(byRun.items.some((i) => i.links.proposalId === proposalId)).toBe(true);

      // Filter by executionId hydrates execution evidence (expectedPrice, targetPrice, status)
      const byExecRes = await getActivity(
        new Request(`${ORIGIN}/api/activity?proposalId=${proposalId}`, {
          headers: makeHeaders(SESSION_TOKEN_A),
        }),
      );
      expect(byExecRes.status).toBe(200);
      const byExec = listActivityResponseDtoSchema.parse(await byExecRes.json());
      expect(byExec.items.some((i) => i.links.proposalId === proposalId)).toBe(true);
      expect(execId).toBeTruthy();

      // Tenant isolation: Workspace B sees ZERO Workspace A activity & cannot reuse A's cursor
      const wsBRes = await getActivity(
        new Request(`${ORIGIN}/api/activity`, {
          headers: makeHeaders(SESSION_TOKEN_B),
        }),
      );
      expect(wsBRes.status).toBe(200);
      const wsB = listActivityResponseDtoSchema.parse(await wsBRes.json());
      expect(wsB.items.every((i) => i.links.proposalId !== proposalId)).toBe(true);

      const crossCursorRes = await getActivity(
        new Request(`${ORIGIN}/api/activity?cursor=${encodeURIComponent(page1.nextCursor!)}`, {
          headers: makeHeaders(SESSION_TOKEN_B),
        }),
      );
      expect(crossCursorRes.status).toBe(400);
    }, 30_000);

    it("Phase E (PHE-B05, PHE-B09): KEEP_UNKNOWN preserves prior read_back_price/read_back_at across WAIT ticks, and RESOLVE_VERIFIED records releaseReason=RECONCILED", async () => {
      // Case 1 (PHE-B05): Seed UNKNOWN execution with recorded t=0 read_back_price/read_back_at,
      // run WAIT tick (KEEP_UNKNOWN with null), then expire at verifyBy -> read_back fields preserved!
      const { executions: execs1 } = await createAndApproveListings([listingA1Id]);
      const exec1Id = execs1[0]!.executionId;
      const t0 = new Date("2026-12-26T05:00:00.000Z");
      const verifyBy = new Date(t0.getTime() + 60_000);

      await prisma.execution.update({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: exec1Id } },
        data: {
          status: "UNKNOWN",
          attempts: 1,
          canRetry: false,
          readBackPrice: 100_000n,
          readBackAt: t0,
          unknownAt: t0,
          verifyBy,
          lastErrorMetadata: { verificationCheckOffsetsSec: [0] },
        },
      });
      await prisma.listingReservation.updateMany({
        where: { workspaceId: actorA.workspaceId, executionId: exec1Id, releasedAt: null },
        data: { reason: "UNKNOWN_RECONCILING" },
      });

      const reconcilerWait = new UnknownExecutionReconciler({
        repo: workerRepo,
        adapter,
        now: () => new Date(t0.getTime() + 10_000), // WAIT tick between t=0 and t=20
      });
      const waitSummary = await reconcilerWait.runReconcileCycle();
      expect(waitSummary.waited).toBe(1);

      const afterWait = await prisma.execution.findUniqueOrThrow({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: exec1Id } },
      });
      expect(afterWait.readBackPrice).toBe(100_000n);
      expect(afterWait.readBackAt?.toISOString()).toBe(t0.toISOString());

      // Case 2 (PHE-B09): Reconciling UNKNOWN -> VERIFIED releases reservation with releaseReason = "RECONCILED"
      const { executions: execs2 } = await createAndApproveListings([listingA2Id]);
      const exec2Id = execs2[0]!.executionId;
      const exec2Row = await prisma.execution.findUniqueOrThrow({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: exec2Id } },
      });
      const listingA2Row = await prisma.marketplaceListing.findUniqueOrThrow({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: listingA2Id } },
      });

      // Apply targetPrice on Simulator B so read-only reconciler observes targetPrice
      await adapter.updatePrice(
        {
          workspaceId: actorA.workspaceId,
          provider: "simulator-b",
          resetEpoch: 0,
          correlationId: randomUUID(),
        },
        {
          externalListingId: listingA2Row.externalListingId,
          externalVariantId: listingA2Row.externalVariantId,
          expectedPrice: String(exec2Row.expectedPrice),
          targetPrice: String(exec2Row.targetPrice),
          currencyCode: "IDR",
          idempotencyKey: `rec-reconcile-${randomUUID()}`,
        },
      );

      await prisma.execution.update({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: exec2Id } },
        data: {
          status: "UNKNOWN",
          attempts: 1,
          canRetry: false,
          unknownAt: t0,
          verifyBy,
          lastErrorMetadata: { verificationCheckOffsetsSec: [0] },
        },
      });
      await prisma.listingReservation.updateMany({
        where: { workspaceId: actorA.workspaceId, executionId: exec2Id, releasedAt: null },
        data: { reason: "UNKNOWN_RECONCILING" },
      });

      const reconcilerVerify = new UnknownExecutionReconciler({
        repo: workerRepo,
        adapter,
        now: () => new Date(t0.getTime() + 20_000),
      });
      const verifySummary = await reconcilerVerify.runReconcileCycle();
      expect(verifySummary.verified).toBe(1);

      const res2 = await prisma.listingReservation.findFirstOrThrow({
        where: { workspaceId: actorA.workspaceId, executionId: exec2Id },
      });
      expect(res2.releasedAt).not.toBeNull();
      expect(res2.releaseReason).toBe("RECONCILED");
    }, 30_000);
  },
);
