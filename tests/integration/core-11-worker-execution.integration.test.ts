import { randomUUID } from "node:crypto";

import {
  createPrismaClient,
  PrismaActivityRepository,
  PrismaAuditLogRepository,
  PrismaPriceRecommendationRepository,
  PrismaUnitOfWork,
  PrismaWorkerExecutionRepository,
} from "@carilaba/db";
import {
  AppError,
  approveProposalResponseDtoSchema,
  EXECUTION_FINAL_SLA_MS,
  proposalDetailResponseDtoSchema,
  retryExecutionResponseDtoSchema,
  summaryResponseDtoSchema,
  type ActorContext,
} from "@carilaba/domain";
import { SimulatorHttpClient, SimulatorMarketplaceAdapter } from "@carilaba/integrations";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createExecutionRetryPostHandler } from "@/app/api/executions/[id]/retry/handler";
import { createProposalApprovePostHandler } from "@/app/api/proposals/[id]/approve/handler";
import { createProposalDetailGetHandler } from "@/app/api/proposals/[id]/handler";
import { createSummaryGetHandler } from "@/app/api/summary/handler";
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
import {
  createPriceExecutionWorkerRuntime,
  type PriceExecutionWorkerRuntime,
} from "../../apps/worker/src/index";
import { seedDemoAuthWorkspaces } from "../../packages/db/src/seeds/demo-auth";
import { seedDemoCatalogFixtures } from "../../packages/db/src/seeds/demo-catalog";

const RUN_PG_TESTS =
  process.env.RUN_PG_INTEGRATION_TESTS === "true" || process.env.RUN_PG_INTEGRATION_TESTS === "1";
const RUN_REDIS_TESTS =
  process.env.RUN_REDIS_INTEGRATION_TESTS === "true" ||
  process.env.RUN_REDIS_INTEGRATION_TESTS === "1";
const RUN_TESTS = RUN_PG_TESTS && RUN_REDIS_TESTS;

const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:5432/carilaba_test?schema=public";
const SIMULATOR_TEST_DATABASE_URL =
  process.env.SIMULATOR_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:5432/carilaba_simulator_test?schema=public";
const REDIS_URL = process.env.REDIS_URL ?? "redis://127.0.0.1:6379";

const LIVE_SERVICE_TOKEN = "core-11-worker-cross-service-token-abcdef0123456789";
const ORIGIN = "http://localhost:3000";
const CSRF_RAW = "core-11-worker-csrf-token-abcdef123456";
const CSRF_HASH = hashToken(CSRF_RAW);
const SESSION_TOKEN_A = "core-11-session-token-workspace-a";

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

async function waitForCondition(
  predicate: () => Promise<boolean>,
  timeoutMs = 15_000,
  intervalMs = 100,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
}

const describeWorkerLive = RUN_TESTS ? describe : describe.skip;

describeWorkerLive(
  "CORE-11 Live Multi-Service Execution Integration (PostgreSQL 16 + Redis 7 BullMQ + HTTP Simulator A/B + Worker)",
  () => {
    let prisma: ReturnType<typeof createPrismaClient>;
    let simStore: PostgresSimulatorStore;
    let simServer: RunningSimulatorServer;
    let adapter: SimulatorMarketplaceAdapter;
    let runtime: PriceExecutionWorkerRuntime;
    let originalDbUrl: string | undefined;
    let queuePrefix: string;

    let actorA: ActorContext;
    let authDeps: AuthRequestDependencies;
    let listingA1Id: string;
    let listingA2Id: string;
    let connA1Id: string;
    let connA2Id: string;

    beforeAll(async () => {
      assertSafeTestUrls(TEST_DATABASE_URL, SIMULATOR_TEST_DATABASE_URL);
      originalDbUrl = process.env.DATABASE_URL;
      process.env.DATABASE_URL = TEST_DATABASE_URL;

      prisma = createPrismaClient(TEST_DATABASE_URL);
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
        writeTimeoutMs: 250,
        resetTimeoutMs: 5_000,
      });

      adapter = new SimulatorMarketplaceAdapter(httpClient, {
        env: { REAL_WRITE_ENABLED: "false" },
      });

      queuePrefix = `carilaba-test-c11-${randomUUID().slice(0, 8)}`;
      runtime = createPriceExecutionWorkerRuntime({
        config: {
          redisUrl: REDIS_URL,
          queuePrefix,
          concurrency: 2,
          lockDurationMs: 60_000,
          outboxPollIntervalMs: 150,
          outboxBatchSize: 20,
          outboxClaimLeaseMs: 30_000,
          sweeperIntervalMs: 60_000,
          lostJobThresholdMs: 1_000,
          healthPort: null,
          healthHost: "127.0.0.1",
        },
        prisma,
        adapter,
        autoStartLoops: false,
      });

      await runtime.start();
      const health = await runtime.getHealthStatus();
      expect(health.healthy).toBe(true);
      expect(health.databaseOk).toBe(true);
      expect(health.redisOk).toBe(true);
    }, 30_000);

    afterAll(async () => {
      await runtime?.queue.obliterateForTests().catch(() => undefined);
      await runtime?.stop().catch(() => undefined);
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
        userEmail: "owner.a@demo.carilaba.local",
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

      listingA1Id = seeded.listingA1Id;
      listingA2Id = seeded.listingA2Id;
      connA1Id = seeded.connectionA1Id;
      connA2Id = seeded.connectionA2Id;

      // Align seeded app catalog prices with simulator v1 fixtures so read-before-write matches expectedPrice
      const [simAProducts, simBProducts] = await Promise.all([
        adapter.listProducts({
          workspaceId: actorA.workspaceId,
          provider: "simulator-a",
          resetEpoch: 0,
          correlationId: randomUUID(),
        }),
        adapter.listProducts({
          workspaceId: actorA.workspaceId,
          provider: "simulator-b",
          resetEpoch: 0,
          correlationId: randomUUID(),
        }),
      ]);

      // Reset simulator workspace state cleanly to NORMAL epoch 0
      await adapter.setFaultMode(
        {
          workspaceId: actorA.workspaceId,
          provider: "simulator-a",
          resetEpoch: 0,
          correlationId: randomUUID(),
        },
        { mode: "NORMAL", targetExternalListingId: null },
      );
      await adapter.setFaultMode(
        {
          workspaceId: actorA.workspaceId,
          provider: "simulator-b",
          resetEpoch: 0,
          correlationId: randomUUID(),
        },
        { mode: "NORMAL", targetExternalListingId: null },
      );

      const listingA1Row = await prisma.marketplaceListing.findUniqueOrThrow({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: listingA1Id } },
      });
      const listingA2Row = await prisma.marketplaceListing.findUniqueOrThrow({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: listingA2Id } },
      });

      const simAItem = simAProducts.items.find(
        (item) => item.externalListingId === listingA1Row.externalListingId,
      );
      const simBItem = simBProducts.items.find(
        (item) =>
          item.externalListingId === listingA2Row.externalListingId &&
          item.externalVariantId === listingA2Row.externalVariantId,
      );

      if (simAItem?.price) {
        await prisma.marketplaceListing.update({
          where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: listingA1Id } },
          data: { price: BigInt(simAItem.price), freshness: "FRESH", observedAt: new Date() },
        });
      }
      if (simBItem?.price) {
        await prisma.marketplaceListing.update({
          where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: listingA2Id } },
          data: { price: BigInt(simBItem.price), freshness: "FRESH", observedAt: new Date() },
        });
      }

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
            sourceReference: "core11-test",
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
            sourceReference: "core11-test",
            observedAt: new Date(),
          },
        ],
      });

      authDeps = makeAuthDeps(new Map([[SESSION_TOKEN_A, actorA]]));
      // Ensure connections are referenced
      expect(connA1Id).toBeTruthy();
      expect(connA2Id).toBeTruthy();
    });

    async function createTwoListingProposal(targetMargin = "0.15") {
      const recommendationService = new PriceRecommendationService({
        recommendationRepo: new PrismaPriceRecommendationRepository(prisma),
        auditLogRepo: new PrismaAuditLogRepository(prisma),
        unitOfWork: new PrismaUnitOfWork(prisma),
        providerConstraintPort: null,
      });
      const proposalDeps = createProposalDependencies({ prisma, auth: authDeps });

      const run = await prisma.agentRun.create({
        data: {
          workspaceId: actorA.workspaceId,
          userId: actorA.userId,
          mode: "FIXED",
          status: "RUNNING",
          userMessage: "Naikkan harga 5%",
        },
      });

      const recResult = await recommendationService.generateRecommendations(
        actorA,
        {
          listingIds: [listingA1Id, listingA2Id],
          pricing: { mode: "TARGET_MARGIN", targetMargin },
          provenance: { source: "OWNER_FORM", inputSpan: targetMargin },
          agentRunId: run.id,
        },
        { correlationId: randomUUID(), requireProviderConstraints: false },
      );

      const readyItems = recResult.items.filter(
        (item): item is Extract<typeof item, { outcome: "READY" }> => item.outcome === "READY",
      );
      expect(readyItems).toHaveLength(2);
      const recIds = readyItems.map((item) => item.recommendation.id);
      expect(recIds).toHaveLength(2);

      const created = await proposalDeps.proposalService.createDraftProposalFromRecommendations(
        actorA,
        {
          agentRunId: run.id,
          recommendationIds: recIds,
          source: "FORM",
          correlationId: randomUUID(),
        },
      );

      return { proposalId: created.proposalId, proposalDeps };
    }

    it("executes A06/D03 partial failure (Sim A VERIFIED, Sim B FAIL_ONCE -> FAILED) then R11 manual retry only on Sim B within ADR-012 120s SLA", async () => {
      const { proposalId, proposalDeps } = await createTwoListingProposal();
      const execDeps = createApprovalExecutionDependencies({ prisma, auth: authDeps });

      const postApprove = createProposalApprovePostHandler(() => execDeps);
      const postRetry = createExecutionRetryPostHandler(() => execDeps);
      const getProposalDetail = createProposalDetailGetHandler(() => proposalDeps);
      const getSummary = createSummaryGetHandler(() => proposalDeps);

      // Inject FAIL_ONCE fault on Simulator B only
      await adapter.setFaultMode(
        {
          workspaceId: actorA.workspaceId,
          provider: "simulator-b",
          resetEpoch: 0,
          correlationId: randomUUID(),
        },
        { mode: "FAIL_ONCE", targetExternalListingId: null },
      );

      const decidedStart = Date.now();
      const approveRes = await postApprove(
        new Request(`${ORIGIN}/api/proposals/${proposalId}/approve`, {
          method: "POST",
          headers: makeHeaders(SESSION_TOKEN_A, true),
          body: JSON.stringify({
            version: 1,
            selectedListingIds: [listingA1Id, listingA2Id],
          }),
        }),
        { params: Promise.resolve({ id: proposalId }) },
      );
      expect(approveRes.status).toBe(200);
      const approveDto = approveProposalResponseDtoSchema.parse(await approveRes.json());
      const execA = approveDto.executions.find((e) => e.listingId === listingA1Id)!;
      const execB = approveDto.executions.find((e) => e.listingId === listingA2Id)!;

      // Publish outbox batch -> BullMQ worker executes Sim A & Sim B
      const pubSummary1 = await runtime.publisher.publishDueBatch();
      expect(pubSummary1.published).toBe(2);

      await waitForCondition(async () => {
        const rows = await prisma.execution.findMany({
          where: { workspaceId: actorA.workspaceId, proposalId },
        });
        const a = rows.find((r) => r.id === execA.executionId);
        const b = rows.find((r) => r.id === execB.executionId);
        return a?.status === "VERIFIED" && b?.status === "FAILED";
      });

      // Verify PARTIAL aggregate outcome & Sim A VERIFIED without touching Sim B retry eligibility
      const detailPartial = proposalDetailResponseDtoSchema.parse(
        await (
          await getProposalDetail(
            new Request(`${ORIGIN}/api/proposals/${proposalId}`, {
              headers: makeHeaders(SESSION_TOKEN_A),
            }),
            { params: Promise.resolve({ id: proposalId }) },
          )
        ).json(),
      );
      expect(detailPartial.summary.aggregateStatus).toBe("PARTIAL");

      const dbExecA = await prisma.execution.findUniqueOrThrow({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: execA.executionId } },
      });
      const dbExecB = await prisma.execution.findUniqueOrThrow({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: execB.executionId } },
      });
      expect(dbExecA.attempts).toBe(1);
      expect(dbExecA.readBackPrice).toBe(dbExecA.targetPrice);
      expect(dbExecB.attempts).toBe(1);
      expect(dbExecB.canRetry).toBe(true);

      // Summary terbukti > 0 (from Sim A) and < disetujui (Sim B still FAILED)
      const partialSummary = summaryResponseDtoSchema.parse(
        await (
          await getSummary(
            new Request(`${ORIGIN}/api/summary`, { headers: makeHeaders(SESSION_TOKEN_A) }),
          )
        ).json(),
      );
      expect(BigInt(partialSummary.terbukti ?? "0") > 0n).toBe(true);
      expect(BigInt(partialSummary.terbukti ?? "0") < BigInt(partialSummary.disetujui ?? "0")).toBe(
        true,
      );

      // R11 Manual Retry ONLY on Sim B (`expectedAttempts: 1`)
      const retryRes = await postRetry(
        new Request(`${ORIGIN}/api/executions/${execB.executionId}/retry`, {
          method: "POST",
          headers: makeHeaders(SESSION_TOKEN_A, true),
          body: JSON.stringify({ expectedAttempts: 1 }),
        }),
        { params: Promise.resolve({ id: execB.executionId }) },
      );
      expect(retryRes.status).toBe(200);
      const retryDto = retryExecutionResponseDtoSchema.parse(await retryRes.json());
      expect(retryDto.status).toBe("QUEUED");
      expect(retryDto.attempts).toBe(1);

      const pubSummary2 = await runtime.publisher.publishDueBatch();
      expect(pubSummary2.published).toBe(1);

      await waitForCondition(async () => {
        const b = await prisma.execution.findUniqueOrThrow({
          where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: execB.executionId } },
        });
        return b.status === "VERIFIED";
      });

      const elapsedMs = Date.now() - decidedStart;
      expect(elapsedMs).toBeLessThan(EXECUTION_FINAL_SLA_MS);

      // Sim A was NEVER retried (still attempts === 1); Sim B succeeded on attempt 2
      const finalA = await prisma.execution.findUniqueOrThrow({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: execA.executionId } },
      });
      const finalB = await prisma.execution.findUniqueOrThrow({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: execB.executionId } },
      });
      expect(finalA.attempts).toBe(1);
      expect(finalB.attempts).toBe(2);
      expect(finalB.readBackPrice).toBe(finalB.targetPrice);

      const detailFinal = proposalDetailResponseDtoSchema.parse(
        await (
          await getProposalDetail(
            new Request(`${ORIGIN}/api/proposals/${proposalId}`, {
              headers: makeHeaders(SESSION_TOKEN_A),
            }),
            { params: Promise.resolve({ id: proposalId }) },
          )
        ).json(),
      );
      expect(detailFinal.summary.aggregateStatus).toBe("VERIFIED");

      // Riwayat: tiap kejadian memakai nomor percobaannya sendiri, bukan jumlah terakhir
      const { rows: timeline } = await new PrismaActivityRepository(prisma).listActivity({
        workspaceId: actorA.workspaceId,
        filters: {
          category: "EXECUTION",
          entityType: null,
          entityId: null,
          proposalId: null,
          executionId: execB.executionId,
          agentRunId: null,
          resetEpoch: null,
        },
        cursor: null,
        limit: 20,
      });
      const numbered = new Map(timeline.map((row) => [row.eventType, row.attemptNumber]));
      expect(numbered.get("EXECUTION_FAILED")).toBe(1);
      expect(numbered.get("EXECUTION_RETRY_QUEUED")).toBe(2);
      expect(numbered.get("EXECUTION_VERIFIED")).toBe(2);
      expect(timeline.every((row) => row.evidence.attempts === 2)).toBe(true);
    });

    it("recovers lost Redis jobs via sweeper (R06) after R01 deferred publish and ignores duplicate BullMQ deliveries (R02)", async () => {
      const { proposalId } = await createTwoListingProposal();
      const execDeps = createApprovalExecutionDependencies({ prisma, auth: authDeps });
      const postApprove = createProposalApprovePostHandler(() => execDeps);

      // R01: approval commits cleanly to PostgreSQL with publisher paused
      const approveRes = await postApprove(
        new Request(`${ORIGIN}/api/proposals/${proposalId}/approve`, {
          method: "POST",
          headers: makeHeaders(SESSION_TOKEN_A, true),
          body: JSON.stringify({
            version: 1,
            selectedListingIds: [listingA1Id],
          }),
        }),
        { params: Promise.resolve({ id: proposalId }) },
      );
      expect(approveRes.status).toBe(200);
      const approveDto = approveProposalResponseDtoSchema.parse(await approveRes.json());
      const execId = approveDto.executions[0]!.executionId;

      // R06: Simulate Redis flush/crash after outbox was marked PUBLISHED 30s ago (job missing from Redis)
      const outboxRow = await prisma.outboxEvent.findFirstOrThrow({
        where: { workspaceId: actorA.workspaceId, executionId: execId },
      });
      await prisma.outboxEvent.update({
        where: {
          workspaceId_eventId: { workspaceId: actorA.workspaceId, eventId: outboxRow.eventId },
        },
        data: {
          status: "PUBLISHED",
          publishedAt: new Date(Date.now() - 30_000),
        },
      });

      const sweepSummary = await runtime.sweeper.runSweepCycle();
      expect(sweepSummary.recoveredLostJobsCount).toBe(1);

      await waitForCondition(async () => {
        const e = await prisma.execution.findUniqueOrThrow({
          where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: execId } },
        });
        return e.status === "VERIFIED";
      });

      // R02: Redeliver a duplicate BullMQ job with a fresh eventId for the same executionId -> MUST be a no-op
      const dupOutcome = await runtime.processor.processJobData({
        eventId: randomUUID(),
        executionId: execId,
      });
      expect(dupOutcome).toEqual({ status: "DUPLICATE_IGNORED", currentStatus: "VERIFIED" });

      const attempts = await prisma.executionAttempt.findMany({
        where: { workspaceId: actorA.workspaceId, executionId: execId },
      });
      expect(attempts).toHaveLength(1);
    });

    it("enforces A05 pre-write drift -> STALE (0 writes), R09 executeBy -> EXPIRED (0 writes), and TIMEOUT_AFTER_WRITE safe read-back/no blind retry", async () => {
      // Scenario A (A05): External price drifts on Sim A before worker runs -> STALE with 0 updatePrice calls
      const { proposalId: propA05 } = await createTwoListingProposal();
      const execDeps = createApprovalExecutionDependencies({ prisma, auth: authDeps });
      const postApprove = createProposalApprovePostHandler(() => execDeps);

      const appA05 = approveProposalResponseDtoSchema.parse(
        await (
          await postApprove(
            new Request(`${ORIGIN}/api/proposals/${propA05}/approve`, {
              method: "POST",
              headers: makeHeaders(SESSION_TOKEN_A, true),
              body: JSON.stringify({ version: 1, selectedListingIds: [listingA1Id] }),
            }),
            { params: Promise.resolve({ id: propA05 }) },
          )
        ).json(),
      );
      const execA05Id = appA05.executions[0]!.executionId;
      const listingA1Row = await prisma.marketplaceListing.findUniqueOrThrow({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: listingA1Id } },
      });
      const driftedPrice = (listingA1Row.price! + 2_000n).toString();
      await adapter.updatePrice(
        {
          workspaceId: actorA.workspaceId,
          provider: "simulator-a",
          resetEpoch: 0,
          correlationId: randomUUID(),
        },
        {
          externalListingId: listingA1Row.externalListingId,
          externalVariantId: listingA1Row.externalVariantId,
          expectedPrice: listingA1Row.price!.toString(),
          targetPrice: driftedPrice,
          currencyCode: "IDR",
          idempotencyKey: `external-drift-${randomUUID()}`,
        },
      );

      await runtime.publisher.publishDueBatch();
      await waitForCondition(async () => {
        const e = await prisma.execution.findUniqueOrThrow({
          where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: execA05Id } },
        });
        return e.status === "STALE";
      });

      // PHE-B07: STALE marks listing freshness=CONFLICT; re-sync listingA1 before Scenario B creates a fresh 2-listing proposal
      const listingA1AfterA05 = await prisma.marketplaceListing.findUniqueOrThrow({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: listingA1Id } },
      });
      expect(listingA1AfterA05.freshness).toBe("CONFLICT");
      await prisma.marketplaceListing.update({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: listingA1Id } },
        data: { price: BigInt(driftedPrice), freshness: "FRESH", version: { increment: 1 } },
      });

      // Scenario B (R09): Past executeBy -> EXPIRED before claim with 0 HTTP calls
      const { proposalId: propR09 } = await createTwoListingProposal();
      const appR09 = approveProposalResponseDtoSchema.parse(
        await (
          await postApprove(
            new Request(`${ORIGIN}/api/proposals/${propR09}/approve`, {
              method: "POST",
              headers: makeHeaders(SESSION_TOKEN_A, true),
              body: JSON.stringify({ version: 1, selectedListingIds: [listingA2Id] }),
            }),
            { params: Promise.resolve({ id: propR09 }) },
          )
        ).json(),
      );
      const execR09Id = appR09.executions[0]!.executionId;
      await prisma.execution.update({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: execR09Id } },
        data: { executeBy: new Date(Date.now() - 60_000) },
      });

      const r09Outcome = await runtime.processor.processJobData({
        eventId: randomUUID(),
        executionId: execR09Id,
      });
      expect(r09Outcome).toEqual({ status: "EXPIRED" });
      const execR09 = await prisma.execution.findUniqueOrThrow({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: execR09Id } },
      });
      expect(execR09.status).toBe("EXPIRED");
      expect(execR09.attempts).toBe(0);

      // Scenario C (TIMEOUT_AFTER_WRITE): write times out after simulator mutated price -> t=0 read-back proves VERIFIED without blind retry
      await adapter.setFaultMode(
        {
          workspaceId: actorA.workspaceId,
          provider: "simulator-b",
          resetEpoch: 0,
          correlationId: randomUUID(),
        },
        { mode: "TIMEOUT_AFTER_WRITE", targetExternalListingId: null },
      );

      const { proposalId: propTimeout } = await createTwoListingProposal();
      const appTimeout = approveProposalResponseDtoSchema.parse(
        await (
          await postApprove(
            new Request(`${ORIGIN}/api/proposals/${propTimeout}/approve`, {
              method: "POST",
              headers: makeHeaders(SESSION_TOKEN_A, true),
              body: JSON.stringify({ version: 1, selectedListingIds: [listingA2Id] }),
            }),
            { params: Promise.resolve({ id: propTimeout }) },
          )
        ).json(),
      );
      const execTimeoutId = appTimeout.executions[0]!.executionId;

      await runtime.publisher.publishDueBatch();
      await waitForCondition(async () => {
        const e = await prisma.execution.findUniqueOrThrow({
          where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: execTimeoutId } },
        });
        return e.status === "VERIFIED" || e.status === "UNKNOWN";
      });

      const execTimeout = await prisma.execution.findUniqueOrThrow({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: execTimeoutId } },
      });
      // Because Simulator B applied price before timing out, t=0 read-back proves targetPrice -> VERIFIED in 1 attempt (0 blind retries)
      expect(execTimeout.status).toBe("VERIFIED");
      expect(execTimeout.attempts).toBe(1);
    });

    it("Phase E (PHE-A02/B03, PHE-B02, PHE-B06, PHE-B07, PHE-B08, PHE-A04): sweeper expires retryable FAILED past executeBy, clears terminal BullMQ jobs on lost-job recovery, filters stale attempt outbox, marks STALE as CONFLICT, and revalidates approver/product on claim", async () => {
      const execDeps = createApprovalExecutionDependencies({ prisma, auth: authDeps });
      const postApprove = createProposalApprovePostHandler(() => execDeps);
      const workerRepo = new PrismaWorkerExecutionRepository(prisma);

      // 1. PHE-A02 / PHE-B03: Retryable FAILED execution past executeBy is expired by ExecutionSweeper,
      // releasing FAILED_RETRYABLE reservation with releaseReason='EXPIRED' and writing EXECUTION_RETRY_EXPIRED audit.
      const { proposalId: prop1 } = await createTwoListingProposal();
      const approve1 = approveProposalResponseDtoSchema.parse(
        await (
          await postApprove(
            new Request(`${ORIGIN}/api/proposals/${prop1}/approve`, {
              method: "POST",
              headers: makeHeaders(SESSION_TOKEN_A, true),
              body: JSON.stringify({ version: 1, selectedListingIds: [listingA1Id] }),
            }),
            { params: Promise.resolve({ id: prop1 }) },
          )
        ).json(),
      );
      const exec1Id = approve1.executions[0]!.executionId;
      const pastExecuteBy = new Date(Date.now() - 60_000);
      await prisma.execution.update({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: exec1Id } },
        data: { status: "FAILED", attempts: 1, canRetry: true, executeBy: pastExecuteBy },
      });
      await prisma.listingReservation.updateMany({
        where: { workspaceId: actorA.workspaceId, executionId: exec1Id, releasedAt: null },
        data: { reason: "FAILED_RETRYABLE" },
      });

      const sweepSummary = await runtime.sweeper.runSweepCycle();
      expect(sweepSummary.expiredRetryableFailedCount).toBeGreaterThanOrEqual(1);

      const exec1AfterSweep = await prisma.execution.findUniqueOrThrow({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: exec1Id } },
      });
      expect(exec1AfterSweep.status).toBe("FAILED");
      expect(exec1AfterSweep.canRetry).toBe(false);

      const relRes1 = await prisma.listingReservation.findFirstOrThrow({
        where: { workspaceId: actorA.workspaceId, executionId: exec1Id },
      });
      expect(relRes1.releasedAt).not.toBeNull();
      expect(relRes1.releaseReason).toBe("EXPIRED");

      const retryExpiredAudit = await prisma.auditLog.findFirst({
        where: {
          workspaceId: actorA.workspaceId,
          executionId: exec1Id,
          event: "EXECUTION_RETRY_EXPIRED",
        },
      });
      expect(retryExpiredAudit).not.toBeNull();

      // 2. PHE-B06 + PHE-B02: Stale Attempt-1 PUBLISHED outbox is ignored when Attempt-2 PENDING outbox exists,
      // AND BullMqPriceExecutionQueue removes retained failed/completed jobs with same jobId before re-enqueueing!
      const { proposalId: prop2 } = await createTwoListingProposal();
      const approve2 = approveProposalResponseDtoSchema.parse(
        await (
          await postApprove(
            new Request(`${ORIGIN}/api/proposals/${prop2}/approve`, {
              method: "POST",
              headers: makeHeaders(SESSION_TOKEN_A, true),
              body: JSON.stringify({ version: 1, selectedListingIds: [listingA1Id] }),
            }),
            { params: Promise.resolve({ id: prop2 }) },
          )
        ).json(),
      );
      const exec2Id = approve2.executions[0]!.executionId;

      const oldPublishedAt = new Date(Date.now() - 120_000);
      await prisma.outboxEvent.updateMany({
        where: { workspaceId: actorA.workspaceId, executionId: exec2Id },
        data: { status: "PUBLISHED", publishedAt: oldPublishedAt, createdAt: oldPublishedAt },
      });
      const attempt2EventId = randomUUID();
      await prisma.outboxEvent.create({
        data: {
          eventId: attempt2EventId,
          workspaceId: actorA.workspaceId,
          executionId: exec2Id,
          type: "PRICE_EXECUTION_REQUESTED",
          payload: { eventId: attempt2EventId, executionId: exec2Id },
          status: "PENDING",
          attempts: 0,
          nextAttemptAt: new Date(),
          createdAt: new Date(),
        },
      });

      const lostWhilePending = await workerRepo.listQueuedExecutionsWithPublishedOutboxOlderThan(
        new Date(),
        new Date(Date.now() - 15_000),
        50,
      );
      expect(lostWhilePending.some((c) => c.executionId === exec2Id)).toBe(false);

      // PHE-B02: Place a completed BullMQ job with jobId = attempt2EventId in Redis, then verify
      // enqueuePriceExecutionEvent clears it and enqueues a live job instead of silently dropping it!
      const dummyCompletedId = randomUUID();
      const completedJob = await runtime.queue.rawQueue.add(
        "PRICE_EXECUTION_REQUESTED",
        { eventId: dummyCompletedId, executionId: randomUUID() },
        { jobId: dummyCompletedId, attempts: 1 },
      );
      await waitForCondition(async () => {
        const j = await runtime.queue.rawQueue.getJob(dummyCompletedId);
        return j !== undefined && (await j.getState()) === "completed";
      });
      expect(completedJob.id).toBe(dummyCompletedId);
      expect(await runtime.queue.hasActiveOrWaitingJob(dummyCompletedId)).toBe(false);

      // Re-enqueue with same jobId = dummyCompletedId pointing to real exec2Id -> MUST replace completed job & verify!
      await runtime.queue.enqueuePriceExecutionEvent({
        eventId: dummyCompletedId,
        executionId: exec2Id,
      });
      await waitForCondition(async () => {
        const e = await prisma.execution.findUniqueOrThrow({
          where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: exec2Id } },
        });
        return e.status === "VERIFIED";
      });
      // PHE-B10: Normal Step 7 VERIFIED execution releases reservation with releaseReason="VERIFIED" (not "RECONCILED")
      const relRes2 = await prisma.listingReservation.findFirstOrThrow({
        where: { workspaceId: actorA.workspaceId, executionId: exec2Id },
      });
      expect(relRes2.releasedAt).not.toBeNull();
      expect(relRes2.releaseReason).toBe("VERIFIED");

      // 3. PHE-B07: STALE finalize marks marketplace_listings.freshness = "CONFLICT"
      const { proposalId: prop3 } = await createTwoListingProposal("0.18");
      const approve3 = approveProposalResponseDtoSchema.parse(
        await (
          await postApprove(
            new Request(`${ORIGIN}/api/proposals/${prop3}/approve`, {
              method: "POST",
              headers: makeHeaders(SESSION_TOKEN_A, true),
              body: JSON.stringify({ version: 1, selectedListingIds: [listingA2Id] }),
            }),
            { params: Promise.resolve({ id: prop3 }) },
          )
        ).json(),
      );
      const exec3Id = approve3.executions[0]!.executionId;
      // Mutate Simulator B price externally so Step 3 read-before-write aborts as STALE (0 writes)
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
          expectedPrice: String(listingA2Row.price),
          targetPrice: String(listingA2Row.price! + 5_000n),
          currencyCode: "IDR",
          idempotencyKey: `ext-drift-${randomUUID()}`,
        },
      );
      await runtime.publisher.publishDueBatch();
      await waitForCondition(async () => {
        const e = await prisma.execution.findUniqueOrThrow({
          where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: exec3Id } },
        });
        return e.status === "STALE";
      });
      const listingA2AfterStale = await prisma.marketplaceListing.findUniqueOrThrow({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: listingA2Id } },
      });
      expect(listingA2AfterStale.freshness).toBe("CONFLICT");

      // 4. PHE-B08: Disabled approver user causes worker claimExecutionForProcessing to abort with 0 writes
      // Re-sync listingA2 freshness so we can approve a new proposal, then disable ownerA before worker claim
      await prisma.marketplaceListing.update({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: listingA2Id } },
        data: {
          price: listingA2Row.price! + 5_000n,
          freshness: "FRESH",
          version: { increment: 1 },
        },
      });
      const { proposalId: prop4 } = await createTwoListingProposal("0.20");
      const approve4 = approveProposalResponseDtoSchema.parse(
        await (
          await postApprove(
            new Request(`${ORIGIN}/api/proposals/${prop4}/approve`, {
              method: "POST",
              headers: makeHeaders(SESSION_TOKEN_A, true),
              body: JSON.stringify({ version: 1, selectedListingIds: [listingA1Id] }),
            }),
            { params: Promise.resolve({ id: prop4 }) },
          )
        ).json(),
      );
      const exec4Id = approve4.executions[0]!.executionId;
      await prisma.user.update({
        where: { id: actorA.userId },
        data: { status: "DISABLED" },
      });
      const claimDisabled = await workerRepo.claimExecutionForProcessing({
        executionId: exec4Id,
        leaseDurationMs: 60_000,
        correlationId: randomUUID(),
        now: new Date(),
      });
      expect(claimDisabled).toEqual({
        outcome: "ABORTED_PRECONDITION",
        status: "FAILED",
        errorCode: "VERSION_CONFLICT",
      });
      // Restore ownerA ACTIVE for clean teardown
      await prisma.user.update({
        where: { id: actorA.userId },
        data: { status: "ACTIVE" },
      });
    }, 30_000);
  },
);
