import { randomUUID } from "node:crypto";

import {
  createPrismaClient,
  PrismaAuditLogRepository,
  PrismaPriceRecommendationRepository,
  PrismaRateLimitRepository,
  PrismaUnitOfWork,
  PrismaWorkerExecutionRepository,
} from "@carilaba/db";
import {
  AppError,
  approveProposalResponseDtoSchema,
  type ActorContext,
  type OperationalMetricsSnapshotDto,
} from "@carilaba/domain";
import { SimulatorHttpClient, SimulatorMarketplaceAdapter } from "@carilaba/integrations";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createHealthLivenessGetHandler } from "@/app/api/health/handler";
import { createHealthReadinessGetHandler } from "@/app/api/health/ready/handler";
import { createProposalApprovePostHandler } from "@/app/api/proposals/[id]/approve/handler";
import type { AuthRequestDependencies } from "@/lib/auth/actor-resolver";
import { SESSION_COOKIE_NAME } from "@/lib/auth/session-cookie";
import { createApprovalExecutionDependencies } from "@/lib/executions/dependencies";
import { HealthService } from "@/lib/health/health-service";
import { pingRedisTcp } from "@/lib/health/redis-probe";
import { createProposalDependencies } from "@/lib/proposals/dependencies";
import { PriceRecommendationService } from "@/lib/recommendations/price-recommendation-service";
import { MutationRateLimiter } from "@/lib/security/mutation-rate-limit";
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

const LIVE_SERVICE_TOKEN = "core-15-observability-service-token-abcdef0123456789";
const ORIGIN = "http://localhost:3000";
const CSRF_RAW = "core-15-observability-csrf-token-abcdef123456";
const CSRF_HASH = hashToken(CSRF_RAW);
const SESSION_TOKEN_A = "core-15-session-token-workspace-a";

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
          lastSeenAt: now,
          revokedAt: null,
          createdAt: now,
        },
      };
    }),
    touchSessionIfDue: vi.fn().mockResolvedValue(undefined),
  } as unknown as AuthRequestDependencies["authService"];

  return {
    authService,
    config: {
      sessionSecret: "core-15-test-session-secret-0123456789abcdef",
      allowedOrigins: [ORIGIN],
      secureCookie: false,
      trustProxy: false,
      trustedProxyHops: 1,
      trustVercelEdgeHeader: false,
    },
  };
}

async function pollUntil<T>(
  fn: () => Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs = 15_000,
  intervalMs = 150,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastValue = await fn();
  while (!predicate(lastValue) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
    lastValue = await fn();
  }
  return lastValue;
}

const describeCore15Live = RUN_TESTS ? describe : describe.skip;

describeCore15Live(
  "CORE-15 Live Observability, Readiness & End-to-End Correlation Propagation (PostgreSQL + Redis + Simulator)",
  () => {
    let prisma: ReturnType<typeof createPrismaClient>;
    let simStore: PostgresSimulatorStore;
    let simServer: RunningSimulatorServer;
    let workerRuntime: PriceExecutionWorkerRuntime;
    let simHttpClient: SimulatorHttpClient;
    let adapter: SimulatorMarketplaceAdapter;
    let workerHealthPort: number;
    let originalDbUrl: string | undefined;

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
      });

      simHttpClient = new SimulatorHttpClient({
        simulatorABaseUrl: simServer.simABaseUrl,
        simulatorBBaseUrl: simServer.simBBaseUrl,
        serviceToken: LIVE_SERVICE_TOKEN,
        readTimeoutMs: 4_000,
        writeTimeoutMs: 8_000,
        resetTimeoutMs: 5_000,
      });

      workerHealthPort = 44_200 + Math.floor(Math.random() * 600);
      adapter = new SimulatorMarketplaceAdapter(simHttpClient, {
        env: { REAL_WRITE_ENABLED: "false" },
      });

      workerRuntime = createPriceExecutionWorkerRuntime({
        prisma,
        adapter,
        config: {
          redisUrl: REDIS_URL,
          queuePrefix: `carilaba-core15-${randomUUID().slice(0, 8)}`,
          concurrency: 2,
          lockDurationMs: 60_000,
          outboxPollIntervalMs: 150,
          outboxBatchSize: 10,
          outboxClaimLeaseMs: 10_000,
          sweeperIntervalMs: 30_000,
          lostJobThresholdMs: 30_000,
          unknownReconcileIntervalMs: 1_000,
          unknownReconcileBatchSize: 10,
          unknownReconcileLeaseMs: 5_000,
          healthHost: "127.0.0.1",
          healthPort: workerHealthPort,
        },
      });
      await workerRuntime.start();
    }, 30_000);

    beforeEach(async () => {
      await cleanAppTestDatabase(prisma);
    });

    afterAll(async () => {
      await workerRuntime?.queue.obliterateForTests().catch(() => undefined);
      await workerRuntime?.stop().catch(() => undefined);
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

    it("verifies live liveness/readiness across Web, Worker, Simulator, PostgreSQL, and Redis 7", async () => {
      // 1. Live Redis TCP PING probe
      const redisProbe = await pingRedisTcp(REDIS_URL, 2_000);
      expect(redisProbe.ok).toBe(true);
      expect(redisProbe.latencyMs).toBeGreaterThanOrEqual(0);

      // 2. Live Simulator ADR-005 /health and DB-probed /health/ready
      const simLiveRes = await fetch(`${simServer.baseUrl}/health`);
      expect(simLiveRes.status).toBe(200);
      expect(simLiveRes.headers.get("x-content-type-options")).toBe("nosniff");
      const simLiveBody = (await simLiveRes.json()) as {
        status: string;
        service: string;
        providers: string[];
      };
      expect(simLiveBody.status).toBe("ok");
      expect(simLiveBody.service).toBe("carilaba-simulator");
      expect(simLiveBody.providers).toEqual(["sim-a", "sim-b"]);

      const simReadyRes = await fetch(`${simServer.baseUrl}/health/ready`);
      expect(simReadyRes.status).toBe(200);
      expect(simReadyRes.headers.get("cache-control")).toBe("no-store");
      const simReadyBody = (await simReadyRes.json()) as { status: string; databaseOk: boolean };
      expect(simReadyBody.status).toBe("ok");
      expect(simReadyBody.databaseOk).toBe(true);

      // 3. Live Worker /health/live and /health/ready with operational metrics
      const workerLiveRes = await fetch(`http://127.0.0.1:${workerHealthPort}/health/live`);
      expect(workerLiveRes.status).toBe(200);
      expect(workerLiveRes.headers.get("x-content-type-options")).toBe("nosniff");

      const workerReadyRes = await fetch(`http://127.0.0.1:${workerHealthPort}/health/ready`);
      expect(workerReadyRes.status).toBe(200);
      expect(workerReadyRes.headers.get("cache-control")).toBe("no-store");
      const workerReadyBody = (await workerReadyRes.json()) as {
        healthy: boolean;
        databaseOk: boolean;
        redisOk: boolean;
        loopsHealthy: boolean;
        metrics?: OperationalMetricsSnapshotDto;
      };
      expect(workerReadyBody.healthy).toBe(true);
      expect(workerReadyBody.databaseOk).toBe(true);
      expect(workerReadyBody.redisOk).toBe(true);
      expect(workerReadyBody.loopsHealthy).toBe(true);
      expect(workerReadyBody.metrics?.outboxPendingCount).toBe(0);
      expect(workerReadyBody.metrics?.queueWaitingCount).toBeTypeOf("number");

      // 4. Live Web HealthService (/api/health + /api/health/ready)
      const workerRepo = new PrismaWorkerExecutionRepository(prisma);
      const healthService = new HealthService({
        pingDatabase: () => workerRepo.pingDatabase(),
        getOperationalMetrics: (now) => workerRepo.getOperationalMetricsSnapshot(now),
        pingRedis: () => pingRedisTcp(REDIS_URL, 2_000),
        checkSimulatorHealth: (provider) => simHttpClient.checkProviderHealth(provider, 2_000),
        env: { NODE_ENV: "test", REAL_WRITE_ENABLED: "false" },
      });

      const liveHandler = createHealthLivenessGetHandler(() => ({ healthService }));
      const webLiveRes = await liveHandler(new Request(`${ORIGIN}/api/health`));
      expect(webLiveRes.status).toBe(200);

      const readyHandler = createHealthReadinessGetHandler(() => ({ healthService }));
      const webReadyRes = await readyHandler(new Request(`${ORIGIN}/api/health/ready`));
      expect(webReadyRes.status).toBe(200);
      const webReadyBody = (await webReadyRes.json()) as {
        status: string;
        checks: {
          database: { status: string };
          redis: { status: string };
          simulatorA: { status: string };
          simulatorB: { status: string };
          realWriteGuard: { status: string };
          geminiConfig: { status: string; affectsReadiness: boolean };
        };
        metrics?: OperationalMetricsSnapshotDto;
      };
      expect(webReadyBody.status).toBe("ok");
      expect(webReadyBody.checks.database.status).toBe("ok");
      expect(webReadyBody.checks.redis.status).toBe("ok");
      expect(webReadyBody.checks.simulatorA.status).toBe("ok");
      expect(webReadyBody.checks.simulatorB.status).toBe("ok");
      expect(webReadyBody.checks.realWriteGuard.status).toBe("ok");
      expect(webReadyBody.checks.geminiConfig.affectsReadiness).toBe(false);
      expect(webReadyBody.metrics?.outboxPendingCount).toBe(0);
    });

    it("propagates a single request correlationId end-to-end: Web Approve -> Outbox -> Worker -> Audit Log", async () => {
      await seedDemoAuthWorkspaces();
      const seeded = await seedDemoCatalogFixtures(prisma);

      const actorA: ActorContext = {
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

      // Reset simulator A to NORMAL epoch 0 and sync listing price to match fixture
      await adapter.setFaultMode(
        {
          workspaceId: actorA.workspaceId,
          provider: "simulator-a",
          resetEpoch: 0,
          correlationId: randomUUID(),
        },
        { mode: "NORMAL", targetExternalListingId: null },
      );

      const listing = await prisma.marketplaceListing.findUniqueOrThrow({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: seeded.listingA1Id } },
      });

      const simProducts = await adapter.listProducts({
        workspaceId: actorA.workspaceId,
        provider: "simulator-a",
        resetEpoch: 0,
        correlationId: randomUUID(),
      });
      const matchingSim = simProducts.items.find(
        (item) => item.externalListingId === listing.externalListingId,
      );
      expect(matchingSim?.price).toBeTruthy();
      const syncedPrice = BigInt(matchingSim!.price!);
      await prisma.marketplaceListing.update({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: listing.id } },
        data: { price: syncedPrice, freshness: "FRESH", observedAt: new Date() },
      });

      const run = await prisma.agentRun.create({
        data: {
          workspaceId: actorA.workspaceId,
          userId: actorA.userId,
          mode: "FIXED",
          status: "RUNNING",
          userMessage: "Target margin 15% untuk correlation propagation",
        },
      });

      const recService = new PriceRecommendationService({
        recommendationRepo: new PrismaPriceRecommendationRepository(prisma),
        auditLogRepo: new PrismaAuditLogRepository(prisma),
        unitOfWork: new PrismaUnitOfWork(prisma),
        providerConstraintPort: null,
      });

      const recResult = await recService.generateRecommendations(
        actorA,
        {
          listingIds: [listing.id],
          pricing: { mode: "TARGET_MARGIN", targetMargin: "0.15" },
          provenance: { source: "OWNER_FORM", inputSpan: "15%" },
          agentRunId: run.id,
        },
        { correlationId: randomUUID(), requireProviderConstraints: false },
      );
      const readyItems = recResult.items.filter(
        (item): item is Extract<typeof item, { outcome: "READY" }> => item.outcome === "READY",
      );
      expect(readyItems).toHaveLength(1);
      const recId = readyItems[0]!.recommendation.id;

      const authDeps = makeAuthDeps(new Map([[SESSION_TOKEN_A, actorA]]));
      const proposalDeps = createProposalDependencies({ prisma, auth: authDeps });
      const created = await proposalDeps.proposalService.createDraftProposalFromRecommendations(
        actorA,
        {
          agentRunId: run.id,
          recommendationIds: [recId],
          source: "FORM",
          correlationId: randomUUID(),
        },
      );

      const tracedCorrelationId = randomUUID();
      const execDeps = createApprovalExecutionDependencies({ prisma, auth: authDeps });
      const approveHandler = createProposalApprovePostHandler(() => execDeps);

      const approveRes = await approveHandler(
        new Request(`${ORIGIN}/api/proposals/${created.proposalId}/approve`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: ORIGIN,
            cookie: `${SESSION_COOKIE_NAME}=${SESSION_TOKEN_A}`,
            "x-csrf-token": CSRF_RAW,
            "x-request-id": tracedCorrelationId,
          },
          body: JSON.stringify({
            version: 1,
            selectedListingIds: [listing.id],
          }),
        }),
        { params: Promise.resolve({ id: created.proposalId }) },
      );

      expect(approveRes.status).toBe(200);
      expect(approveRes.headers.get("x-request-id")).toBe(tracedCorrelationId);
      const approvePayload = approveProposalResponseDtoSchema.parse(await approveRes.json());
      const executionId = approvePayload.executions[0]!.executionId;

      // Verify outbox payload carries the traced correlationId
      const outboxRow = await prisma.outboxEvent.findFirstOrThrow({
        where: { workspaceId: actorA.workspaceId, executionId },
      });
      expect((outboxRow.payload as { correlationId?: string }).correlationId).toBe(
        tracedCorrelationId,
      );

      // Wait for real BullMQ Worker -> Simulator write + read-back -> VERIFIED
      const finalExec = await pollUntil(
        () => prisma.execution.findUniqueOrThrow({ where: { id: executionId } }),
        (row) => row.status === "VERIFIED",
        15_000,
      );
      expect(finalExec.status).toBe("VERIFIED");

      // Verify BOTH the Web approval audit log AND the Worker execution verification audit log
      // carry the exact same end-to-end correlationId!
      const auditLogs = await prisma.auditLog.findMany({
        where: {
          workspaceId: actorA.workspaceId,
          correlationId: tracedCorrelationId,
        },
        orderBy: { createdAt: "asc" },
      });
      const events = auditLogs.map((l) => l.event);
      expect(events).toContain("PROPOSAL_APPROVED");
      expect(events).toContain("EXECUTION_VERIFIED");
    }, 30_000);

    it("enforces atomic PostgreSQL mutation rate limits under concurrent bursts with zero lost-updates", async () => {
      const store = new PrismaRateLimitRepository(prisma);
      const fixedNow = new Date("2026-12-24T12:00:10.000Z");
      const limiter = new MutationRateLimiter({
        store,
        now: () => fixedNow,
        rules: {
          connection_sync: { limit: 10, windowMs: 60_000 },
        },
      });

      const workspaceId = randomUUID();
      const results = await Promise.allSettled(
        Array.from({ length: 25 }, (_, index) =>
          limiter.enforce(workspaceId, "connection_sync", `req-burst-${index}`),
        ),
      );

      const allowed = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");

      expect(allowed).toHaveLength(10);
      expect(rejected).toHaveLength(15);
      for (const item of rejected) {
        const err = (item as PromiseRejectedResult).reason;
        expect(err).toBeInstanceOf(AppError);
        expect((err as AppError).code).toBe("RATE_LIMITED");
        expect((err as AppError).statusCode).toBe(429);
      }
    });
  },
);
