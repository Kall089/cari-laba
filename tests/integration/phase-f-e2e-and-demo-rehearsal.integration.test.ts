import { randomUUID } from "node:crypto";

import {
  createPrismaClient,
  PrismaActivityRepository,
  PrismaAgentBudgetLedgerRepository,
  PrismaAgentToolReadRepository,
  PrismaAuditLogRepository,
  PrismaCatalogRepository,
  PrismaPriceRecommendationRepository,
  PrismaProductCostRepository,
  PrismaUnitOfWork,
} from "@carilaba/db";
import {
  AppError,
  approveProposalResponseDtoSchema,
  createAgentRunResponseDtoSchema,
  DEFAULT_GEMINI_3_1_FLASH_LITE_PRICING,
  DEFAULT_GEMINI_BILLING_PROJECT,
  demoResetAcceptedResponseSchema,
  demoResetStatusResponseSchema,
  listActivityResponseDtoSchema,
  listAgentRunEventsResponseDtoSchema,
  listConnectionsResponseDtoSchema,
  listProductsResponseDtoSchema,
  PINNED_GEMINI_MODEL_ID,
  proposalDetailResponseDtoSchema,
  reviseProposalResponseDtoSchema,
  summaryResponseDtoSchema,
  type ActorContext,
  type AgentGeminiGatewayPort,
  type GeminiModelGenerateRequest,
  type GeminiModelTurnResponse,
} from "@carilaba/domain";
import {
  SimulatorCatalogSyncAdapter,
  SimulatorDemoResetAdapter,
  SimulatorFaultControlAdapter,
  SimulatorHttpClient,
  SimulatorMarketplaceAdapter,
  SimulatorPriceConstraintAdapter,
} from "@carilaba/integrations";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createActivityGetHandler } from "@/app/api/activity/handler";
import { createAgentRunEventsGetHandler } from "@/app/api/agent/runs/[id]/events/handler";
import { createAgentRunsPostHandler } from "@/app/api/agent/runs/handler";
import { createConnectionsGetHandler } from "@/app/api/connections/handler";
import { createConsentPostHandler } from "@/app/api/consent/handler";
import { createDemoResetStatusGetHandler } from "@/app/api/demo/reset/[resetId]/handler";
import { createDemoResetPostHandler } from "@/app/api/demo/reset/handler";
import { createProductsGetHandler } from "@/app/api/products/handler";
import { createProposalApprovePostHandler } from "@/app/api/proposals/[id]/approve/handler";
import { createProposalDetailGetHandler } from "@/app/api/proposals/[id]/handler";
import { createProposalRevisePostHandler } from "@/app/api/proposals/[id]/revise/handler";
import { createSummaryGetHandler } from "@/app/api/summary/handler";
import { ActivityService } from "@/lib/activity/activity-service";
import { createAgentDependencies } from "@/lib/agent/agent-dependencies";
import { DeferredAgentRunScheduler } from "@/lib/agent/scheduler";
import type { AuthRequestDependencies } from "@/lib/auth/actor-resolver";
import { SESSION_COOKIE_NAME } from "@/lib/auth/session-cookie";
import { CatalogService } from "@/lib/catalog/catalog-service";
import type { FullCatalogRouteDependencies } from "@/lib/catalog/dependencies";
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

const LIVE_SERVICE_TOKEN = "phase-f-e2e-rehearsal-service-token-abcdef0123456789";
const ORIGIN = "http://localhost:3000";
const CSRF_RAW = "phase-f-e2e-csrf-token-abcdef123456";
const CSRF_HASH = hashToken(CSRF_RAW);
const SESSION_TOKEN_A = "phase-f-session-token-workspace-a";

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

function percentile(sortedAsc: readonly number[], p: number): number {
  if (sortedAsc.length === 0) return 0;
  const idx = Math.min(
    sortedAsc.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1),
  );
  return sortedAsc[idx]!;
}

function makeHeaders(
  token: string,
  mutation = false,
  idempotencyKey?: string,
  correlationId?: string,
): HeadersInit {
  return {
    cookie: `${SESSION_COOKIE_NAME}=${token}`,
    ...(correlationId ? { "x-correlation-id": correlationId } : {}),
    ...(mutation
      ? {
          origin: ORIGIN,
          "content-type": "application/json",
          "x-csrf-token": CSRF_RAW,
          ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
        }
      : {}),
  };
}

describe.skipIf(!RUN_TESTS)(
  "Phase F — Observability, DTO Contracts & 20-Run Controlled Demo Rehearsal (§13.3–§13.4)",
  () => {
    let originalDbUrl: string | undefined;
    let prisma: ReturnType<typeof createPrismaClient>;
    let simStore: PostgresSimulatorStore;
    let simServer: RunningSimulatorServer;
    let workerRuntime: PriceExecutionWorkerRuntime;
    let workspaceAId: string;
    let ownerAId: string;

    let handleProductsGet: (req: Request) => Promise<Response>;
    let handleConnectionsGet: (req: Request) => Promise<Response>;
    let handleActivityGet: (req: Request) => Promise<Response>;
    let handleSummaryGet: (req: Request) => Promise<Response>;
    let handleProposalDetailGet: (
      req: Request,
      ctx: { params: Promise<{ id: string }> },
    ) => Promise<Response>;
    let handleProposalRevisePost: (
      req: Request,
      ctx: { params: Promise<{ id: string }> },
    ) => Promise<Response>;
    let handleProposalApprovePost: (
      req: Request,
      ctx: { params: Promise<{ id: string }> },
    ) => Promise<Response>;
    let handleDemoResetPost: (req: Request) => Promise<Response>;
    let handleDemoResetStatusGet: (
      req: Request,
      ctx: { params: Promise<{ resetId: string }> },
    ) => Promise<Response>;
    let handleConsentPost: (req: Request) => Promise<Response>;
    let handleAgentRunsPost: (req: Request) => Promise<Response>;
    let handleAgentRunEventsGet: (
      req: Request,
      ctx: { params: Promise<{ id: string }> },
    ) => Promise<Response>;
    let scheduler: DeferredAgentRunScheduler;

    async function refreshActorA(): Promise<ActorContext> {
      const ws = await prisma.workspace.findUniqueOrThrow({ where: { id: workspaceAId } });
      const member = await prisma.workspaceMember.findFirstOrThrow({
        where: { workspaceId: workspaceAId, userId: ownerAId },
        include: { user: true },
      });
      return {
        userId: member.userId,
        userEmail: member.user.email,
        userStatus: member.user.status as ActorContext["userStatus"],
        workspaceId: ws.id,
        workspaceName: ws.name,
        isDemoWorkspace: ws.isDemo,
        resetEpoch: ws.resetEpoch,
        resetState: ws.resetState as ActorContext["resetState"],
        role: member.role as ActorContext["role"],
        sessionId: "10000000-0000-4000-8000-0000000000aa",
        geminiConsentAt: member.geminiConsentAt,
        geminiConsentRevokedAt: member.geminiConsentRevokedAt,
        geminiConsentPolicyVersion: member.geminiConsentPolicyVersion,
      };
    }

    beforeAll(async () => {
      assertSafeTestUrls(TEST_DATABASE_URL, SIMULATOR_TEST_DATABASE_URL);
      originalDbUrl = process.env.DATABASE_URL;
      process.env.DATABASE_URL = TEST_DATABASE_URL;

      prisma = createPrismaClient(TEST_DATABASE_URL);
      await cleanAppTestDatabase(prisma);
      await seedDemoAuthWorkspaces();
      await seedDemoCatalogFixtures(prisma);

      const userA = await prisma.user.findUniqueOrThrow({
        where: { emailNormalized: "owner-a@demo.carilaba.local" },
      });
      const memberA = await prisma.workspaceMember.findFirstOrThrow({
        where: { userId: userA.id },
      });
      ownerAId = userA.id;
      workspaceAId = memberA.workspaceId;

      const seededListings = await prisma.marketplaceListing.findMany({
        where: { workspaceId: workspaceAId },
        select: { id: true },
      });
      for (const l of seededListings) {
        await prisma.listingSalesStat.create({
          data: {
            workspaceId: workspaceAId,
            listingId: l.id,
            periodStart: new Date("2026-11-26T00:00:00.000Z"),
            periodEnd: new Date("2026-12-26T00:00:00.000Z"),
            periodType: "MONTH",
            units: "30.000",
            source: "SIMULATOR_FIXTURE",
            observedAt: new Date(),
          },
        });
      }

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
        writeTimeoutMs: 2_000,
        resetTimeoutMs: 5_000,
      });
      const marketplaceAdapter = new SimulatorMarketplaceAdapter(httpClient, {
        env: { REAL_WRITE_ENABLED: "false" },
      });
      const demoResetAdapter = new SimulatorDemoResetAdapter(marketplaceAdapter, {
        env: { REAL_WRITE_ENABLED: "false" },
      });
      const catalogSyncPort = new SimulatorCatalogSyncAdapter(marketplaceAdapter);
      const faultControlPort = new SimulatorFaultControlAdapter(marketplaceAdapter);
      const priceConstraintPort = new SimulatorPriceConstraintAdapter(marketplaceAdapter);

      const now = new Date();
      const authDeps: AuthRequestDependencies = {
        authService: {
          resolveSession: vi.fn(async (rawToken: string | null) => {
            if (rawToken === SESSION_TOKEN_A) {
              const actor = await refreshActorA();
              return {
                actor,
                csrfToken: CSRF_RAW,
                session: {
                  id: actor.sessionId,
                  workspaceId: actor.workspaceId,
                  userId: actor.userId,
                  tokenHash: hashToken(rawToken),
                  csrfTokenHash: CSRF_HASH,
                  idleExpiresAt: new Date(now.getTime() + 7 * 86_400_000),
                  expiresAt: new Date(now.getTime() + 30 * 86_400_000),
                  revokedAt: null,
                  lastSeenAt: now,
                  createdAt: now,
                },
              };
            }
            throw new AppError({ code: "UNAUTHENTICATED", message: "Sesi tidak valid." });
          }),
          touchSessionIfDue: vi.fn().mockResolvedValue(undefined),
        } as unknown as AuthRequestDependencies["authService"],
        config: {
          sessionSecret: "phase-f-test-session-secret-32-chars!!",
          allowedOrigins: [ORIGIN],
          secureCookie: false,
          trustProxy: false,
          trustedProxyHops: 0,
          trustVercelEdgeHeader: false,
        },
      };

      const catalogRepo = new PrismaCatalogRepository(prisma);
      const auditLogRepo = new PrismaAuditLogRepository(prisma);
      const unitOfWork = new PrismaUnitOfWork(prisma);

      const catalogService = new CatalogService({
        catalogRepo,
        simulatorFaultPersistence: catalogRepo,
        auditLogRepo,
        unitOfWork,
        catalogSyncPort,
        simulatorFaultControlPort: faultControlPort,
      });

      const productCostService = new ProductCostService({
        productCostRepo: new PrismaProductCostRepository(prisma),
        auditLogRepo,
        unitOfWork,
      });

      const recommendationService = new PriceRecommendationService({
        recommendationRepo: new PrismaPriceRecommendationRepository(prisma),
        auditLogRepo,
        unitOfWork,
        providerConstraintPort: priceConstraintPort,
      });

      const catalogDeps: FullCatalogRouteDependencies = {
        auth: authDeps,
        catalogService,
        productCostService,
        recommendationService,
      };

      const proposalDeps = createProposalDependencies({
        prisma,
        auth: authDeps,
        providerConstraintPort: priceConstraintPort,
      });
      const approvalDeps = createApprovalExecutionDependencies({ prisma, auth: authDeps });
      const demoResetDeps = createDemoResetDependencies({ prisma, auth: authDeps });
      const consentDeps = createConsentDependencies({ prisma, auth: authDeps });
      const activityService = new ActivityService({
        activityRepo: new PrismaActivityRepository(prisma),
      });

      const toolReadRepo = new PrismaAgentToolReadRepository(prisma);
      const budgetLedgerRepo = new PrismaAgentBudgetLedgerRepository(prisma);

      // Deterministic mock Gemini gateway to verify AGENT usage telemetry persistence (PHF-OBS-02)
      const stubGeminiGateway: AgentGeminiGatewayPort = {
        providerId: "gemini",
        modelId: PINNED_GEMINI_MODEL_ID,
        pricing: DEFAULT_GEMINI_3_1_FLASH_LITE_PRICING,
        isCircuitOpen: () => false,
        generateTurn: vi.fn(
          async (_req: GeminiModelGenerateRequest): Promise<GeminiModelTurnResponse> => ({
            modelId: PINNED_GEMINI_MODEL_ID,
            finishReason: "STOP",
            parts: [
              {
                kind: "text",
                text: "Analisis selesai: silakan tinjau kondisi margin Anda berdasarkan data backend.",
              },
            ],
            usage: {
              inputTokens: 420,
              outputTokens: 110,
              thoughtsTokens: 0,
              totalBillableOutputTokens: 110,
              providerRequestId: `phase-f-mock-${randomUUID().slice(0, 8)}`,
            },
          }),
        ),
      };

      scheduler = new DeferredAgentRunScheduler();
      const agentDeps = createAgentDependencies({
        prisma,
        auth: authDeps,
        catalogDeps,
        proposalCreationPort: proposalDeps.proposalService,
        scheduler,
        geminiGateway: stubGeminiGateway,
        budgetLedgerPort: budgetLedgerRepo,
        salesPort: toolReadRepo,
        costConfigPort: toolReadRepo,
        proposalReadPort: toolReadRepo,
        activityPort: toolReadRepo,
        billingProject: DEFAULT_GEMINI_BILLING_PROJECT,
      });

      handleProductsGet = createProductsGetHandler(() => ({
        auth: authDeps,
        catalogService,
      }));
      handleConnectionsGet = createConnectionsGetHandler(() => ({
        auth: authDeps,
        catalogService,
      }));
      handleActivityGet = createActivityGetHandler(() => ({
        auth: authDeps,
        activityService,
      }));
      handleSummaryGet = createSummaryGetHandler(() => proposalDeps);
      handleProposalDetailGet = createProposalDetailGetHandler(() => proposalDeps);
      handleProposalRevisePost = createProposalRevisePostHandler(() => proposalDeps);
      handleProposalApprovePost = createProposalApprovePostHandler(() => approvalDeps);
      handleDemoResetPost = createDemoResetPostHandler(() => demoResetDeps);
      handleDemoResetStatusGet = createDemoResetStatusGetHandler(() => demoResetDeps);
      handleConsentPost = createConsentPostHandler(() => consentDeps);
      handleAgentRunsPost = createAgentRunsPostHandler(() => agentDeps);
      handleAgentRunEventsGet = createAgentRunEventsGetHandler(() => agentDeps);

      workerRuntime = createPriceExecutionWorkerRuntime({
        config: {
          redisUrl: REDIS_URL,
          queuePrefix: `carilaba-test-phf-${randomUUID().slice(0, 8)}`,
          concurrency: 2,
          lockDurationMs: 60_000,
          outboxPollIntervalMs: 120,
          outboxBatchSize: 20,
          outboxClaimLeaseMs: 30_000,
          sweeperIntervalMs: 60_000,
          lostJobThresholdMs: 5_000,
          healthPort: null,
          healthHost: "127.0.0.1",
        },
        prisma,
        adapter: marketplaceAdapter,
        demoResetSimulator: demoResetAdapter,
        autoStartLoops: true,
      });
      await workerRuntime.start();
    }, 30_000);

    afterAll(async () => {
      await workerRuntime?.queue.obliterateForTests().catch(() => undefined);
      await workerRuntime?.stop().catch(() => undefined);
      await simServer?.stop().catch(() => undefined);
      await simStore?.close().catch(() => undefined);
      if (prisma) {
        await cleanAppTestDatabase(prisma).catch(() => undefined);
        await prisma.$disconnect().catch(() => undefined);
      }
      if (originalDbUrl !== undefined) {
        process.env.DATABASE_URL = originalDbUrl;
      }
    }, 30_000);

    it("verifies Phase F DTO enrichments, X-Correlation-Id propagation, category activity filtering, and AGENT usage persistence (PHF-OBS-02/05/07, PHF-UX-02/03/04/07)", async () => {
      const corrId = `corr-phasef-${randomUUID().slice(0, 8)}`;

      // 1. GET /api/products returns backend-computed profitability & echoes X-Correlation-Id
      const prodRes = await handleProductsGet(
        new Request(`${ORIGIN}/api/products?limit=25`, {
          headers: makeHeaders(SESSION_TOKEN_A, false, undefined, corrId),
        }),
      );
      expect(prodRes.status).toBe(200);
      expect(prodRes.headers.get("x-correlation-id")).toBe(corrId);
      expect(prodRes.headers.get("x-request-id")).toBe(corrId);
      const prodBody = listProductsResponseDtoSchema.parse(await prodRes.json());
      expect(prodBody.items.length).toBeGreaterThan(0);

      const withEligibleProfit = prodBody.items
        .flatMap((p) => p.listings)
        .filter((l) => l.profitability?.eligible);
      expect(withEligibleProfit.length).toBeGreaterThan(0);
      expect(withEligibleProfit[0]!.profitability?.breakEvenPrice).toBeTruthy();

      const incompleteProduct = prodBody.items.find((p) => p.cost?.completeness === "INCOMPLETE");
      expect(incompleteProduct).toBeDefined();
      expect(incompleteProduct!.cost?.cogs).toBeNull();

      // 2. GET /api/connections exposes feeRate
      const connRes = await handleConnectionsGet(
        new Request(`${ORIGIN}/api/connections`, {
          headers: makeHeaders(SESSION_TOKEN_A),
        }),
      );
      expect(connRes.status).toBe(200);
      const connBody = listConnectionsResponseDtoSchema.parse(await connRes.json());
      expect(connBody.items.length).toBeGreaterThanOrEqual(2);
      expect(connBody.items.every((c) => typeof c.feeRate === "string")).toBe(true);

      // 3. Grant Gemini consent and run AGENT mode -> verify agent_runs.input_tokens/output_tokens/usage persisted (PHF-OBS-02)
      const consentRes = await handleConsentPost(
        new Request(`${ORIGIN}/api/consent`, {
          method: "POST",
          headers: makeHeaders(SESSION_TOKEN_A, true),
          body: JSON.stringify({ gemini: true }),
        }),
      );
      expect(consentRes.status).toBe(200);

      const agentRes = await handleAgentRunsPost(
        new Request(`${ORIGIN}/api/agent/runs`, {
          method: "POST",
          headers: makeHeaders(SESSION_TOKEN_A, true, randomUUID()),
          body: JSON.stringify({
            message: "Bantu analisa strategi harga toko saya secara singkat.",
            mode: "AGENT",
          }),
        }),
      );
      expect(agentRes.status).toBe(202);
      const acceptedAgent = createAgentRunResponseDtoSchema.parse(await agentRes.json());
      await scheduler.drain();

      const persistedRun = await prisma.agentRun.findUniqueOrThrow({
        where: { id: acceptedAgent.runId },
      });
      expect(persistedRun.status).toBe("COMPLETED");
      expect(persistedRun.inputTokens).toBe(420);
      expect(persistedRun.outputTokens).toBe(110);
      expect(persistedRun.usage).toMatchObject({
        modelCallsUsed: 1,
        validationOutcome: "passed",
      });

      // 4. GET /api/activity?category=AGENT returns filtered sanitized Bahasa Indonesia items
      const actRes = await handleActivityGet(
        new Request(`${ORIGIN}/api/activity?category=AGENT&limit=20`, {
          headers: makeHeaders(SESSION_TOKEN_A),
        }),
      );
      expect(actRes.status).toBe(200);
      const actBody = listActivityResponseDtoSchema.parse(await actRes.json());
      expect(actBody.items.length).toBeGreaterThan(0);
    }, 30_000);

    it("executes 20 consecutive controlled demo runs measuring success rate (>=95%), first-response p95 (<=12s), and execution SLA p95 (<=120s) (§13.4)", async () => {
      const TOTAL_RUNS = 20;
      const firstResponseLatenciesMs: number[] = [];
      const executionFinalSlaMs: number[] = [];
      let successCount = 0;

      for (let runIdx = 1; runIdx <= TOTAL_RUNS; runIdx += 1) {
        // Clear rate_limits between synthetic rehearsal iterations so 15/min agent cap & 5/min reset cap do not throttle the 20-run benchmark
        await prisma.rateLimit.deleteMany();

        // 1. Trigger FIXED PROPOSE workflow and measure first-response latency
        const t0 = Date.now();
        const runRes = await handleAgentRunsPost(
          new Request(`${ORIGIN}/api/agent/runs`, {
            method: "POST",
            headers: makeHeaders(SESSION_TOKEN_A, true, randomUUID()),
            body: JSON.stringify({
              message: "Cek produk margin tipis di bawah 10% dan buat usulan target margin 15%.",
              mode: "FIXED",
              workflow: {
                type: "margin_review",
                action: "PROPOSE",
                maxMarginPct: "0.10",
                targetMarginPct: "0.15",
              },
            }),
          }),
        );
        expect(runRes.status).toBe(202);
        const { runId } = createAgentRunResponseDtoSchema.parse(await runRes.json());
        await scheduler.drain();

        const eventsRes = await handleAgentRunEventsGet(
          new Request(`${ORIGIN}/api/agent/runs/${runId}/events?after=0&limit=50`, {
            headers: makeHeaders(SESSION_TOKEN_A),
          }),
          { params: Promise.resolve({ id: runId }) },
        );
        expect(eventsRes.status).toBe(200);
        const eventsBody = listAgentRunEventsResponseDtoSchema.parse(await eventsRes.json());
        const firstResponseMs = Date.now() - t0;
        firstResponseLatenciesMs.push(firstResponseMs);

        const proposalEvent = eventsBody.events.find((e) => e.payload.type === "proposal_ref");
        expect(proposalEvent).toBeDefined();
        const proposalId =
          proposalEvent!.payload.type === "proposal_ref" ? proposalEvent!.payload.proposalId : "";

        // 2. On Run #1, also verify atomic revise (`changes: [{ listingId, price }]`)
        let targetProposalId = proposalId;
        const detailRes1 = await handleProposalDetailGet(
          new Request(`${ORIGIN}/api/proposals/${targetProposalId}`, {
            headers: makeHeaders(SESSION_TOKEN_A),
          }),
          { params: Promise.resolve({ id: targetProposalId }) },
        );
        expect(detailRes1.status).toBe(200);
        let detail = proposalDetailResponseDtoSchema.parse(await detailRes1.json());

        if (runIdx === 1) {
          const item0 = detail.items[0]!;
          const reviseRes = await handleProposalRevisePost(
            new Request(`${ORIGIN}/api/proposals/${detail.proposal.id}/revise`, {
              method: "POST",
              headers: makeHeaders(SESSION_TOKEN_A, true, randomUUID()),
              body: JSON.stringify({
                version: detail.proposal.version,
                changes: [
                  {
                    listingId: item0.listingId,
                    price: String(BigInt(item0.targetPrice) + 1000n),
                  },
                ],
              }),
            }),
            { params: Promise.resolve({ id: detail.proposal.id }) },
          );
          expect(reviseRes.status).toBe(200);
          const revised = reviseProposalResponseDtoSchema.parse(await reviseRes.json());
          targetProposalId = revised.newProposalId;

          const detailRes2 = await handleProposalDetailGet(
            new Request(`${ORIGIN}/api/proposals/${targetProposalId}`, {
              headers: makeHeaders(SESSION_TOKEN_A),
            }),
            { params: Promise.resolve({ id: targetProposalId }) },
          );
          detail = proposalDetailResponseDtoSchema.parse(await detailRes2.json());
        }

        // 3. Explicit subset approval (1 listing) -> measure execution final-state SLA (VERIFIED via read-back)
        const chosenListingId = detail.items[0]!.listingId;
        const tApprove = Date.now();
        const approveRes = await handleProposalApprovePost(
          new Request(`${ORIGIN}/api/proposals/${detail.proposal.id}/approve`, {
            method: "POST",
            headers: makeHeaders(SESSION_TOKEN_A, true, randomUUID()),
            body: JSON.stringify({
              version: detail.proposal.version,
              selectedListingIds: [chosenListingId],
            }),
          }),
          { params: Promise.resolve({ id: detail.proposal.id }) },
        );
        expect(approveRes.status).toBe(200);
        approveProposalResponseDtoSchema.parse(await approveRes.json());

        // Poll until VERIFIED
        let verified = false;
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline) {
          const pollDetail = await handleProposalDetailGet(
            new Request(`${ORIGIN}/api/proposals/${detail.proposal.id}`, {
              headers: makeHeaders(SESSION_TOKEN_A),
            }),
            { params: Promise.resolve({ id: detail.proposal.id }) },
          );
          const polled = proposalDetailResponseDtoSchema.parse(await pollDetail.json());
          if (polled.executions.some((e) => e.status === "VERIFIED")) {
            verified = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 120));
        }
        expect(verified).toBe(true);
        executionFinalSlaMs.push(Date.now() - tApprove);

        // Verify GET /api/summary reflects verified delta (or explicit excludedWithoutValidVolumeCount when volume absent)
        const summaryRes = await handleSummaryGet(
          new Request(`${ORIGIN}/api/summary`, { headers: makeHeaders(SESSION_TOKEN_A) }),
        );
        expect(summaryRes.status).toBe(200);
        const summary = summaryResponseDtoSchema.parse(await summaryRes.json());
        expect(summary.isSensitivitySimulation).toBe(true);
        if (detail.items[0]!.monthlyDelta !== null) {
          expect(summary.terbukti).not.toBeNull();
        } else {
          expect(summary.excludedWithoutValidVolumeCount).toBeGreaterThanOrEqual(1);
        }

        // 4. Two-phase Demo Reset to clean next epoch
        const resetId = randomUUID();
        const resetStartRes = await handleDemoResetPost(
          new Request(`${ORIGIN}/api/demo/reset`, {
            method: "POST",
            headers: makeHeaders(SESSION_TOKEN_A, true, resetId),
            body: JSON.stringify({ confirm: true, resetId }),
          }),
        );
        expect(resetStartRes.status).toBe(202);
        demoResetAcceptedResponseSchema.parse(await resetStartRes.json());

        let resetCompleted = false;
        const resetDeadline = Date.now() + 20_000;
        while (Date.now() < resetDeadline) {
          const stRes = await handleDemoResetStatusGet(
            new Request(`${ORIGIN}/api/demo/reset/${resetId}`, {
              headers: makeHeaders(SESSION_TOKEN_A),
            }),
            { params: Promise.resolve({ resetId }) },
          );
          const stBody = demoResetStatusResponseSchema.parse(await stRes.json());
          if (stBody.status === "COMPLETED") {
            resetCompleted = true;
            break;
          }
          await new Promise((r) => setTimeout(r, 120));
        }
        expect(resetCompleted).toBe(true);
        successCount += 1;
      }

      const sortedFirst = [...firstResponseLatenciesMs].sort((a, b) => a - b);
      const sortedExec = [...executionFinalSlaMs].sort((a, b) => a - b);
      const metricsReport = {
        totalRuns: TOTAL_RUNS,
        successCount,
        successRatePct: Math.round((successCount / TOTAL_RUNS) * 1000) / 10,
        firstResponseP50Ms: percentile(sortedFirst, 50),
        firstResponseP95Ms: percentile(sortedFirst, 95),
        executionFinalSlaP50Ms: percentile(sortedExec, 50),
        executionFinalSlaP95Ms: percentile(sortedExec, 95),
      };
      console.info("[PHASE_F_20_RUN_DEMO_REHEARSAL]", JSON.stringify(metricsReport));

      expect(successCount).toBeGreaterThanOrEqual(19);
      expect(metricsReport.firstResponseP95Ms).toBeLessThanOrEqual(12_000);
      expect(metricsReport.executionFinalSlaP95Ms).toBeLessThanOrEqual(120_000);
    }, 180_000);
  },
);
