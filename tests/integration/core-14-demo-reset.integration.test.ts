import { randomUUID } from "node:crypto";

import {
  createPrismaClient,
  PrismaAgentRunRepository,
  PrismaAuditLogRepository,
  PrismaPriceRecommendationRepository,
  PrismaProductCostRepository,
  PrismaUnitOfWork,
} from "@carilaba/db";
import {
  AppError,
  approveProposalResponseDtoSchema,
  demoResetAcceptedResponseSchema,
  demoResetStatusResponseSchema,
  type ActorContext,
  type DemoResetSimulatorPort,
} from "@carilaba/domain";
import {
  SimulatorDemoResetAdapter,
  SimulatorHttpClient,
  SimulatorMarketplaceAdapter,
} from "@carilaba/integrations";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createConsentPostHandler } from "@/app/api/consent/handler";
import { createDemoResetStatusGetHandler } from "@/app/api/demo/reset/[resetId]/handler";
import { createDemoResetPostHandler } from "@/app/api/demo/reset/handler";
import { createProposalApprovePostHandler } from "@/app/api/proposals/[id]/approve/handler";
import type { AuthRequestDependencies } from "@/lib/auth/actor-resolver";
import { SESSION_COOKIE_NAME } from "@/lib/auth/session-cookie";
import { ProductCostService } from "@/lib/catalog/product-cost-service";
import { createConsentDependencies } from "@/lib/consent/gemini-consent-service";
import { createDemoResetDependencies } from "@/lib/demo-reset/dependencies";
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

const LIVE_SERVICE_TOKEN = "core-14-reset-cross-service-token-abcdef0123456789";
const ORIGIN = "http://localhost:3000";
const CSRF_RAW = "core-14-reset-csrf-token-abcdef123456";
const CSRF_HASH = hashToken(CSRF_RAW);
const SESSION_TOKEN_A = "core-14-session-token-workspace-a";
const SESSION_TOKEN_B = "core-14-session-token-workspace-b";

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
  await prisma.demoReset.deleteMany();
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
      trustProxy: false,
      trustedProxyHops: 0,
      trustVercelEdgeHeader: false,
    },
  };
}

function makeHeaders(token: string, mutation = false, idempotencyKey?: string): HeadersInit {
  return {
    cookie: `${SESSION_COOKIE_NAME}=${token}`,
    ...(mutation
      ? {
          origin: ORIGIN,
          "content-type": "application/json",
          "x-csrf-token": CSRF_RAW,
        }
      : {}),
    ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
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

const describeResetLive = RUN_TESTS ? describe : describe.skip;

describeResetLive(
  "CORE-14 Live Two-Phase Demo Reset Integration (PostgreSQL 16 + Redis 7 BullMQ + HTTP Simulator A/B + Worker)",
  () => {
    let prisma: ReturnType<typeof createPrismaClient>;
    let simStore: PostgresSimulatorStore;
    let simServer: RunningSimulatorServer;
    let adapter: SimulatorMarketplaceAdapter;
    let realDemoResetSim: DemoResetSimulatorPort;
    let runtime: PriceExecutionWorkerRuntime;
    let originalDbUrl: string | undefined;
    let queuePrefix: string;

    let failSimBReset = false;
    let simAResetCallCount = 0;
    let simBResetCallCount = 0;
    let testNow = new Date("2026-12-24T05:00:00.000Z");

    let actorA: ActorContext;
    let actorB: ActorContext;
    let authDeps: AuthRequestDependencies;
    let listingA1Id: string;
    let listingA2Id: string;
    let listingB1Id: string;
    let productA1Id: string;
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
      realDemoResetSim = new SimulatorDemoResetAdapter(adapter, {
        env: { REAL_WRITE_ENABLED: "false" },
      });

      const wrappedDemoResetSim: DemoResetSimulatorPort = {
        async resetWorkspace(context, input) {
          if (context.provider === "simulator-a") {
            simAResetCallCount += 1;
          } else if (context.provider === "simulator-b") {
            simBResetCallCount += 1;
            if (failSimBReset) {
              throw new AppError({
                code: "PROVIDER_UNAVAILABLE",
                message: "Simulasi gangguan Simulator B saat reset.",
              });
            }
          }
          return realDemoResetSim.resetWorkspace(context, input);
        },
        verifyResetReadBack(context, expected) {
          return realDemoResetSim.verifyResetReadBack(context, expected);
        },
      };

      queuePrefix = `carilaba-test-c14-${randomUUID().slice(0, 8)}`;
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
        demoResetSimulator: wrappedDemoResetSim,
        now: () => testNow,
        autoStartLoops: false,
      });

      await runtime.start();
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
      failSimBReset = false;
      simAResetCallCount = 0;
      simBResetCallCount = 0;
      testNow = new Date("2026-12-24T05:00:00.000Z");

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
      actorB = {
        userId: seeded.ownerBId,
        userEmail: "owner.b@demo.carilaba.local",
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
      listingB1Id = seeded.listingB1Id;
      productA1Id = seeded.productA1Id;
      connA1Id = seeded.connectionA1Id;
      connA2Id = seeded.connectionA2Id;

      await Promise.all([
        adapter.setFaultMode(
          {
            workspaceId: actorA.workspaceId,
            provider: "simulator-a",
            resetEpoch: 0,
            correlationId: randomUUID(),
          },
          { mode: "NORMAL", targetExternalListingId: null },
        ),
        adapter.setFaultMode(
          {
            workspaceId: actorA.workspaceId,
            provider: "simulator-b",
            resetEpoch: 0,
            correlationId: randomUUID(),
          },
          { mode: "NORMAL", targetExternalListingId: null },
        ),
      ]);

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
            sourceReference: "core14-test",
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
            sourceReference: "core14-test",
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
    });

    async function createApprovedQueuedExecution() {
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
          userMessage: "Sesuaikan margin 15%",
        },
      });

      const recResult = await recommendationService.generateRecommendations(
        actorA,
        {
          listingIds: [listingA1Id, listingA2Id],
          pricing: { mode: "TARGET_MARGIN", targetMargin: "0.15" },
          provenance: { source: "OWNER_FORM", inputSpan: "15%" },
          agentRunId: run.id,
        },
        { correlationId: randomUUID(), requireProviderConstraints: false },
      );

      const readyIds = recResult.items
        .filter(
          (item): item is Extract<typeof item, { outcome: "READY" }> => item.outcome === "READY",
        )
        .map((item) => item.recommendation.id);

      const created = await proposalDeps.proposalService.createDraftProposalFromRecommendations(
        actorA,
        {
          agentRunId: run.id,
          recommendationIds: readyIds,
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
            selectedListingIds: [listingA1Id],
          }),
        }),
        { params: Promise.resolve({ id: created.proposalId }) },
      );
      expect(approveRes.status).toBe(200);
      const approveDto = approveProposalResponseDtoSchema.parse(await approveRes.json());
      return {
        runId: run.id,
        proposalId: created.proposalId,
        executionId: approveDto.executions[0]!.executionId,
      };
    }

    it("executes full two-phase demo reset (R12, CF01, EV-09), preserves epoch-0 audit logs, and leaves Workspace B untouched", async () => {
      const consentDeps = createConsentDependencies({ prisma, auth: authDeps });
      const postConsent = createConsentPostHandler(() => consentDeps);
      const demoResetDeps = createDemoResetDependencies({
        prisma,
        auth: authDeps,
        now: () => testNow,
      });
      const postReset = createDemoResetPostHandler(() => demoResetDeps);
      const getResetStatus = createDemoResetStatusGetHandler(() => demoResetDeps);

      // Grant Gemini consent in both Workspace A and Workspace B (CF01 must only revoke Workspace A)
      expect(
        (
          await postConsent(
            new Request(`${ORIGIN}/api/consent`, {
              method: "POST",
              headers: makeHeaders(SESSION_TOKEN_A, true),
              body: JSON.stringify({ gemini: true }),
            }),
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await postConsent(
            new Request(`${ORIGIN}/api/consent`, {
              method: "POST",
              headers: makeHeaders(SESSION_TOKEN_B, true),
              body: JSON.stringify({ gemini: true }),
            }),
          )
        ).status,
      ).toBe(200);

      // Create active QUEUED execution + held reservation + RUNNING agent_run while listing is FRESH
      const { runId, executionId } = await createApprovedQueuedExecution();

      // Mutate app listing prices, fault mode, and simulator fault mode before Phase One reset
      await prisma.marketplaceListing.update({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: listingA1Id } },
        data: { price: 155_000n, freshness: "STALE" },
      });
      await prisma.marketplaceListing.update({
        where: { workspaceId_id: { workspaceId: actorB.workspaceId, id: listingB1Id } },
        data: { price: 145_000n },
      });
      await prisma.marketplaceConnection.update({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: connA1Id } },
        data: { simulatorFailMode: "FAIL_BEFORE_WRITE" },
      });
      await adapter.setFaultMode(
        {
          workspaceId: actorA.workspaceId,
          provider: "simulator-a",
          resetEpoch: 0,
          correlationId: randomUUID(),
        },
        { mode: "FAIL_BEFORE_WRITE", targetExternalListingId: null },
      );

      const resetId = randomUUID();

      // Phase One: POST /api/demo/reset -> 202 Accepted (with valid non-UUID X-Request-Id proving UUID normalization on QUEUED audit logs)
      const resetRes = await postReset(
        new Request(`${ORIGIN}/api/demo/reset`, {
          method: "POST",
          headers: {
            ...makeHeaders(SESSION_TOKEN_A, true, resetId),
            "x-request-id": "req-demo-reset-001",
          },
          body: JSON.stringify({ confirm: true, resetId }),
        }),
      );
      expect(resetRes.status).toBe(202);
      expect(resetRes.headers.get("x-request-id")).toBe("req-demo-reset-001");
      const acceptedDto = demoResetAcceptedResponseSchema.parse(await resetRes.json());
      expect(acceptedDto.status).toBe("RESETTING");
      expect(acceptedDto.resetEpoch).toBe(1);

      // Assert Phase One invariants BEFORE worker executes Phase Two
      const wsPhase1 = await prisma.workspace.findUniqueOrThrow({
        where: { id: actorA.workspaceId },
      });
      expect(wsPhase1.resetState).toBe("RESETTING");
      expect(wsPhase1.resetEpoch).toBe(1n);

      const execPhase1 = await prisma.execution.findUniqueOrThrow({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: executionId } },
      });
      expect(execPhase1.status).toBe("EXPIRED");

      // Regression: non-UUID X-Request-Id is normalized once per initiateOrResumeReset transaction
      // so demo_resets, DEMO_RESET_STARTED, and EXECUTION_EXPIRED audit rows share one identical UUID correlationId.
      const demoResetPhase1 = await prisma.demoReset.findUniqueOrThrow({
        where: { workspaceId_resetId: { workspaceId: actorA.workspaceId, resetId } },
      });
      const startedAudit = await prisma.auditLog.findFirstOrThrow({
        where: {
          workspaceId: actorA.workspaceId,
          entityId: demoResetPhase1.id,
          event: "DEMO_RESET_STARTED",
        },
      });
      const expiredExecAudit = await prisma.auditLog.findFirstOrThrow({
        where: {
          workspaceId: actorA.workspaceId,
          executionId,
          event: "EXECUTION_EXPIRED",
        },
      });
      expect(demoResetPhase1.correlationId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      );
      expect(startedAudit.correlationId).toBe(demoResetPhase1.correlationId);
      expect(expiredExecAudit.correlationId).toBe(demoResetPhase1.correlationId);

      const oldOutboxPhase1 = await prisma.outboxEvent.findFirstOrThrow({
        where: { workspaceId: actorA.workspaceId, executionId },
      });
      expect(oldOutboxPhase1.status).toBe("FAILED");
      expect(oldOutboxPhase1.lastErrorCode).toBe("RESET_EPOCH_MISMATCH");

      const runPhase1 = await prisma.agentRun.findUniqueOrThrow({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: runId } },
      });
      expect(runPhase1.status).toBe("CANCELLED");

      const heldResPhase1 = await prisma.listingReservation.findFirstOrThrow({
        where: { workspaceId: actorA.workspaceId, executionId },
      });
      expect(heldResPhase1.releasedAt).toBeNull();

      const memberAPhase1 = await prisma.workspaceMember.findUniqueOrThrow({
        where: { workspaceId_userId: { workspaceId: actorA.workspaceId, userId: actorA.userId } },
      });
      expect(memberAPhase1.geminiConsentRevokedAt).not.toBeNull();

      // Publish outbox batch -> BullMQ Worker executes real HTTP Simulator A & B resets + read-back
      const pub = await runtime.publisher.publishDueBatch();
      expect(pub.published).toBeGreaterThanOrEqual(1);

      await waitForCondition(async () => {
        const res = await getResetStatus(
          new Request(`${ORIGIN}/api/demo/reset/${resetId}`, {
            headers: makeHeaders(SESSION_TOKEN_A),
          }),
          { params: Promise.resolve({ resetId }) },
        );
        if (res.status !== 200) {
          return false;
        }
        const statusDto = demoResetStatusResponseSchema.parse(await res.json());
        return statusDto.status === "COMPLETED";
      });

      // Verify Phase Two invariants: workspace ACTIVE at epoch 1, reservations released (RESET_DEMO),
      // fixture prices & NORMAL fault mode restored, historical epoch-0 audit logs intact (EV-09)
      const wsPhase2 = await prisma.workspace.findUniqueOrThrow({
        where: { id: actorA.workspaceId },
      });
      expect(wsPhase2.resetState).toBe("ACTIVE");
      expect(wsPhase2.resetEpoch).toBe(1n);

      const releasedRes = await prisma.listingReservation.findFirstOrThrow({
        where: { workspaceId: actorA.workspaceId, executionId },
      });
      expect(releasedRes.releasedAt).not.toBeNull();
      expect(releasedRes.releaseReason).toBe("RESET_DEMO");

      const restoredA1 = await prisma.marketplaceListing.findUniqueOrThrow({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: listingA1Id } },
      });
      expect(restoredA1.price).toBe(100_000n);
      expect(restoredA1.freshness).toBe("FRESH");

      const restoredConnA1 = await prisma.marketplaceConnection.findUniqueOrThrow({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: connA1Id } },
      });
      expect(restoredConnA1.simulatorFailMode).toBe("NORMAL");

      const epoch0Audits = await prisma.auditLog.count({
        where: { workspaceId: actorA.workspaceId, resetEpoch: 0n },
      });
      expect(epoch0Audits).toBeGreaterThan(0);

      // Verify Workspace B isolation (listing price and Gemini consent completely untouched)
      const listingB1 = await prisma.marketplaceListing.findUniqueOrThrow({
        where: { workspaceId_id: { workspaceId: actorB.workspaceId, id: listingB1Id } },
      });
      expect(listingB1.price).toBe(145_000n);

      const memberB = await prisma.workspaceMember.findUniqueOrThrow({
        where: { workspaceId_userId: { workspaceId: actorB.workspaceId, userId: actorB.userId } },
      });
      expect(memberB.geminiConsentAt).not.toBeNull();
      expect(memberB.geminiConsentRevokedAt).toBeNull();
    }, 30_000);

    it("rejects concurrent/blocking resets with 409 RESET_BUSY on UNKNOWN execution and competing RESETTING", async () => {
      const demoResetDeps = createDemoResetDependencies({
        prisma,
        auth: authDeps,
        now: () => testNow,
      });
      const postReset = createDemoResetPostHandler(() => demoResetDeps);

      const { executionId } = await createApprovedQueuedExecution();
      await prisma.execution.update({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: executionId } },
        data: {
          status: "UNKNOWN",
          unknownAt: testNow,
          verifyBy: new Date(testNow.getTime() + 60_000),
        },
      });

      const busyUnknownRes = await postReset(
        new Request(`${ORIGIN}/api/demo/reset`, {
          method: "POST",
          headers: makeHeaders(SESSION_TOKEN_A, true),
          body: JSON.stringify({ confirm: true, resetId: randomUUID() }),
        }),
      );
      expect(busyUnknownRes.status).toBe(409);

      // Clean UNKNOWN execution back to FAILED (resolved) and start reset #1
      await prisma.execution.update({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: executionId } },
        data: { status: "FAILED", canRetry: false, lastErrorCode: "PROVIDER_UNAVAILABLE" },
      });
      await prisma.listingReservation.updateMany({
        where: { workspaceId: actorA.workspaceId, executionId, releasedAt: null },
        data: { releasedAt: testNow, releaseReason: "RETRY_EXHAUSTED" },
      });

      const resetId1 = randomUUID();
      const firstRes = await postReset(
        new Request(`${ORIGIN}/api/demo/reset`, {
          method: "POST",
          headers: makeHeaders(SESSION_TOKEN_A, true, resetId1),
          body: JSON.stringify({ confirm: true, resetId: resetId1 }),
        }),
      );
      expect(firstRes.status).toBe(202);

      // Competing resetId while reset #1 is RESETTING must return 409 RESET_BUSY
      const competingRes = await postReset(
        new Request(`${ORIGIN}/api/demo/reset`, {
          method: "POST",
          headers: makeHeaders(SESSION_TOKEN_A, true),
          body: JSON.stringify({ confirm: true, resetId: randomUUID() }),
        }),
      );
      expect(competingRes.status).toBe(409);
    }, 30_000);

    it("handles partial Simulator B failure -> RESET_FAILED (503 blocks new resetId & mutations) and resumes same resetId without double epoch increment (CF02)", async () => {
      const demoResetDeps = createDemoResetDependencies({
        prisma,
        auth: authDeps,
        now: () => testNow,
      });
      const consentDeps = createConsentDependencies({ prisma, auth: authDeps, now: () => testNow });
      const postReset = createDemoResetPostHandler(() => demoResetDeps);
      const getResetStatus = createDemoResetStatusGetHandler(() => demoResetDeps);
      const postConsent = createConsentPostHandler(() => consentDeps);

      // Inject Simulator B failure on attempt #1 and advance clock past 120s deadline during Sim B check
      failSimBReset = true;
      const resetId = randomUUID();

      const startRes = await postReset(
        new Request(`${ORIGIN}/api/demo/reset`, {
          method: "POST",
          headers: makeHeaders(SESSION_TOKEN_A, true, resetId),
          body: JSON.stringify({ confirm: true, resetId }),
        }),
      );
      expect(startRes.status).toBe(202);

      await runtime.publisher.publishDueBatch();
      // Wait for Simulator A to ACK and Simulator B failure attempt to be processed, then advance clock past 120s deadline for sweeper
      await waitForCondition(async () => simAResetCallCount === 1 && simBResetCallCount >= 1);
      testNow = new Date(testNow.getTime() + 125_000);
      await runtime.sweeper.runSweepCycle();

      const failedStatusRes = await getResetStatus(
        new Request(`${ORIGIN}/api/demo/reset/${resetId}`, {
          headers: makeHeaders(SESSION_TOKEN_A),
        }),
        { params: Promise.resolve({ resetId }) },
      );
      expect(failedStatusRes.status).toBe(200);
      const failedStatus = demoResetStatusResponseSchema.parse(await failedStatusRes.json());
      expect(failedStatus.status).toBe("RESET_FAILED");
      expect(failedStatus.resetEpoch).toBe(1);

      // New resetId while RESET_FAILED must return 503 RESET_FAILED
      const newIdRes = await postReset(
        new Request(`${ORIGIN}/api/demo/reset`, {
          method: "POST",
          headers: makeHeaders(SESSION_TOKEN_A, true),
          body: JSON.stringify({ confirm: true, resetId: randomUUID() }),
        }),
      );
      expect(newIdRes.status).toBe(503);

      // Business mutations must remain blocked with 503 RESET_FAILED
      const blockedConsent = await postConsent(
        new Request(`${ORIGIN}/api/consent`, {
          method: "POST",
          headers: makeHeaders(SESSION_TOKEN_A, true),
          body: JSON.stringify({ gemini: true }),
        }),
      );
      expect(blockedConsent.status).toBe(503);

      // Recover Simulator B and resume with the SAME resetId -> preserves targetEpoch = 1 and does not re-reset Sim A
      failSimBReset = false;
      testNow = new Date(testNow.getTime() + 5_000);
      const resumeRes = await postReset(
        new Request(`${ORIGIN}/api/demo/reset`, {
          method: "POST",
          headers: makeHeaders(SESSION_TOKEN_A, true, resetId),
          body: JSON.stringify({ confirm: true, resetId }),
        }),
      );
      expect(resumeRes.status).toBe(202);
      const resumedDto = demoResetAcceptedResponseSchema.parse(await resumeRes.json());
      expect(resumedDto.resetEpoch).toBe(1);

      await runtime.publisher.publishDueBatch();
      await waitForCondition(async () => {
        const res = await getResetStatus(
          new Request(`${ORIGIN}/api/demo/reset/${resetId}`, {
            headers: makeHeaders(SESSION_TOKEN_A),
          }),
          { params: Promise.resolve({ resetId }) },
        );
        const dto = demoResetStatusResponseSchema.parse(await res.json());
        return dto.status === "COMPLETED";
      });

      expect(simAResetCallCount).toBe(1);
      expect(simBResetCallCount).toBeGreaterThanOrEqual(2);
      const wsFinal = await prisma.workspace.findUniqueOrThrow({
        where: { id: actorA.workspaceId },
      });
      expect(wsFinal.resetState).toBe("ACTIVE");
      expect(wsFinal.resetEpoch).toBe(1n);
    }, 30_000);

    it("enforces transactional epoch fencing (409 RESET_EPOCH_MISMATCH), non-demo 403, and cross-tenant 404", async () => {
      // Advance Workspace A resetEpoch to 1n directly via completed reset cycle
      await prisma.workspace.update({
        where: { id: actorA.workspaceId },
        data: { resetEpoch: 1n, resetState: "ACTIVE" },
      });

      const costService = new ProductCostService({
        productCostRepo: new PrismaProductCostRepository(prisma),
        auditLogRepo: new PrismaAuditLogRepository(prisma),
        unitOfWork: new PrismaUnitOfWork(prisma),
      });

      // Stale ActorContext (resetEpoch = 0n when DB resetEpoch = 1n) must fail closed with 409 RESET_EPOCH_MISMATCH
      await expect(
        costService.updateProductCost(
          actorA,
          productA1Id,
          {
            expectedVersion: 1,
            cost: {
              cogs: "72000",
              packaging: "5000",
              sellerDiscount: "0",
              adsPerUnit: null,
              returnsPerUnit: null,
              otherFixedPerUnit: "0",
              currencyCode: "IDR",
            },
            source: {
              cogs: "OWNER_INPUT",
              packaging: "OWNER_INPUT",
              sellerDiscount: "OWNER_INPUT",
              otherFixedPerUnit: "OWNER_INPUT",
            },
            assumptions: {},
          },
          { correlationId: randomUUID() },
        ),
      ).rejects.toMatchObject({ code: "RESET_EPOCH_MISMATCH", statusCode: 409 });

      const agentRunRepo = new PrismaAgentRunRepository(prisma);
      await expect(
        agentRunRepo.createRunWithInitialEvent({
          workspaceId: actorA.workspaceId,
          userId: actorA.userId,
          mode: "FIXED",
          userMessage: "test epoch",
          promptVersion: "fixed-margin-review-v1",
          sanitizedContext: {},
          initialProgressEvent: {
            type: "progress",
            schemaVersion: 1,
            stage: "plan",
            status: "running",
            message: "Memulai verifikasi epoch...",
          },
          expectedResetEpoch: 0n,
          now: testNow,
        }),
      ).rejects.toMatchObject({ code: "RESET_EPOCH_MISMATCH", statusCode: 409 });

      // Non-demo workspace returns 403 FORBIDDEN; cross-tenant GET returns 404 NOT_FOUND
      await prisma.workspace.update({
        where: { id: actorB.workspaceId },
        data: { isDemo: false },
      });
      const nonDemoActorB: ActorContext = { ...actorB, isDemoWorkspace: false };
      const localAuth = makeAuthDeps(
        new Map([
          [SESSION_TOKEN_A, actorA],
          [SESSION_TOKEN_B, nonDemoActorB],
        ]),
      );
      const demoResetDeps = createDemoResetDependencies({ prisma, auth: localAuth });
      const postReset = createDemoResetPostHandler(() => demoResetDeps);
      const getResetStatus = createDemoResetStatusGetHandler(() => demoResetDeps);

      const nonDemoRes = await postReset(
        new Request(`${ORIGIN}/api/demo/reset`, {
          method: "POST",
          headers: makeHeaders(SESSION_TOKEN_B, true),
          body: JSON.stringify({ confirm: true, resetId: randomUUID() }),
        }),
      );
      expect(nonDemoRes.status).toBe(403);

      const foreignResetId = randomUUID();
      const notFoundRes = await getResetStatus(
        new Request(`${ORIGIN}/api/demo/reset/${foreignResetId}`, {
          headers: makeHeaders(SESSION_TOKEN_A),
        }),
        { params: Promise.resolve({ resetId: foreignResetId }) },
      );
      expect(notFoundRes.status).toBe(404);
    }, 30_000);

    it("verifies live automatic transient retry (DEFERRED_RETRY -> fresh PENDING outbox) and worker crash lease recovery via ExecutionSweeper", async () => {
      const demoResetDeps = createDemoResetDependencies({
        prisma,
        auth: authDeps,
        now: () => testNow,
      });
      const postReset = createDemoResetPostHandler(() => demoResetDeps);
      const getResetStatus = createDemoResetStatusGetHandler(() => demoResetDeps);

      // Part 1: Automatic transient retry before 120s deadline (HIGH-1 + releaseDemoResetLeaseForRetry ::uuid)
      failSimBReset = true;
      const retryResetId = randomUUID();
      const initRes = await postReset(
        new Request(`${ORIGIN}/api/demo/reset`, {
          method: "POST",
          headers: makeHeaders(SESSION_TOKEN_A, true, retryResetId),
          body: JSON.stringify({ confirm: true, resetId: retryResetId }),
        }),
      );
      expect(initRes.status).toBe(202);

      await runtime.publisher.publishDueBatch();
      // Wait for first worker run to hit Sim B transient error, release lease, and enqueue fresh PENDING retry outbox
      await waitForCondition(async () => {
        const pendingRetryRows = await prisma.outboxEvent.count({
          where: {
            workspaceId: actorA.workspaceId,
            type: "DEMO_RESET",
            status: "PENDING",
          },
        });
        return simAResetCallCount === 1 && simBResetCallCount === 1 && pendingRetryRows === 1;
      });

      // Recover Simulator B and advance clock past 3s retry backoff (still well inside 120s deadline)
      failSimBReset = false;
      testNow = new Date(testNow.getTime() + 4_000);
      const pubRetry = await runtime.publisher.publishDueBatch();
      expect(pubRetry.published).toBe(1);

      await waitForCondition(async () => {
        const res = await getResetStatus(
          new Request(`${ORIGIN}/api/demo/reset/${retryResetId}`, {
            headers: makeHeaders(SESSION_TOKEN_A),
          }),
          { params: Promise.resolve({ resetId: retryResetId }) },
        );
        const dto = demoResetStatusResponseSchema.parse(await res.json());
        return dto.status === "COMPLETED";
      });
      expect(simAResetCallCount).toBe(1);
      expect(simBResetCallCount).toBe(2);

      // Part 2: Worker crash recovery — simulate crashed worker leaving an expired lease on RESETTING row
      testNow = new Date(testNow.getTime() + 5_000);
      const crashResetId = randomUUID();
      const crashInitRes = await postReset(
        new Request(`${ORIGIN}/api/demo/reset`, {
          method: "POST",
          headers: makeHeaders(SESSION_TOKEN_A, true, crashResetId),
          body: JSON.stringify({ confirm: true, resetId: crashResetId }),
        }),
      );
      expect(crashInitRes.status).toBe(202);

      // Mark initial outbox as published and simulate a worker crash that held a lease which has now expired
      const crashRow = await prisma.demoReset.findUniqueOrThrow({
        where: { workspaceId_resetId: { workspaceId: actorA.workspaceId, resetId: crashResetId } },
      });
      await prisma.outboxEvent.updateMany({
        where: { workspaceId: actorA.workspaceId, demoResetId: crashRow.id, status: "PENDING" },
        data: { status: "PUBLISHED", publishedAt: testNow },
      });
      await prisma.demoReset.update({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: crashRow.id } },
        data: {
          leaseToken: randomUUID(),
          leaseUntil: new Date(testNow.getTime() + 10_000),
        },
      });

      // Advance clock past leaseUntil (+15s) while staying inside 120s deadline -> ExecutionSweeper recovers lease
      testNow = new Date(testNow.getTime() + 15_000);
      const sweepSummary = await runtime.sweeper.runSweepCycle();
      expect(sweepSummary.recoveredDemoResetLeasesCount).toBe(1);

      // OutboxPublisher publishes the newly created PENDING recovery outbox row -> worker completes reset to epoch 2
      const pubRecovery = await runtime.publisher.publishDueBatch();
      expect(pubRecovery.published).toBe(1);

      await waitForCondition(async () => {
        const res = await getResetStatus(
          new Request(`${ORIGIN}/api/demo/reset/${crashResetId}`, {
            headers: makeHeaders(SESSION_TOKEN_A),
          }),
          { params: Promise.resolve({ resetId: crashResetId }) },
        );
        const dto = demoResetStatusResponseSchema.parse(await res.json());
        return dto.status === "COMPLETED";
      });

      const wsAfterCrashRecovery = await prisma.workspace.findUniqueOrThrow({
        where: { id: actorA.workspaceId },
      });
      expect(wsAfterCrashRecovery.resetState).toBe("ACTIVE");
      expect(wsAfterCrashRecovery.resetEpoch).toBe(2n);
    }, 30_000);
  },
);
