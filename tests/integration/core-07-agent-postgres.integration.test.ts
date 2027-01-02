import {
  createPrismaClient,
  PrismaAgentRunRepository,
  PrismaAuditLogRepository,
  PrismaCatalogRepository,
  PrismaPriceRecommendationRepository,
  PrismaProductCostRepository,
  PrismaRateLimitRepository,
  PrismaUnitOfWork,
} from "@carilaba/db";
import { AgentRunManager } from "@carilaba/agent";
import {
  AGENT_EVENT_SCHEMA_VERSION,
  AppError,
  createAgentRunResponseDtoSchema,
  listAgentRunEventsResponseDtoSchema,
  type ActorContext,
  type AgentCatalogReadPort,
  type AgentRecommendationPort,
  type AuditLogRepository,
  type UnitOfWork,
} from "@carilaba/domain";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createAgentRunEventsGetHandler } from "@/app/api/agent/runs/[id]/events/handler";
import { createAgentRunsPostHandler } from "@/app/api/agent/runs/handler";
import { createAgentDependencies } from "@/lib/agent/agent-dependencies";
import { DeferredAgentRunScheduler } from "@/lib/agent/scheduler";
import type { AuthRequestDependencies } from "@/lib/auth/actor-resolver";
import type { AuthService, ResolvedSessionResult } from "@/lib/auth/auth-service";
import { SESSION_COOKIE_NAME } from "@/lib/auth/session-cookie";
import { CatalogService } from "@/lib/catalog/catalog-service";
import type { FullCatalogRouteDependencies } from "@/lib/catalog/dependencies";
import { ProductCostService } from "@/lib/catalog/product-cost-service";
import { PriceRecommendationService } from "@/lib/recommendations/price-recommendation-service";
import { hashToken } from "@/lib/security/tokens";

import { seedDemoAuthWorkspaces } from "../../packages/db/src/seeds/demo-auth";
import { seedDemoCatalogFixtures } from "../../packages/db/src/seeds/demo-catalog";

const RUN_PG_TESTS = process.env.RUN_PG_INTEGRATION_TESTS === "true";
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? "";
const ORIGIN = "http://localhost:3000";
const SESSION_TOKEN_A = "a".repeat(64);
const SESSION_TOKEN_B = "b".repeat(64);
const CSRF_TOKEN = "c".repeat(64);
const CSRF_HASH = hashToken(CSRF_TOKEN);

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

function makeAuthDeps(actorsByToken: ReadonlyMap<string, ActorContext>): AuthRequestDependencies {
  const now = new Date("2026-12-21T08:00:00.000Z");

  const authService = {
    resolveSession: vi.fn(async (rawToken: string | null) => {
      const actor = rawToken ? actorsByToken.get(rawToken) : undefined;
      if (!actor) {
        throw new AppError({ code: "UNAUTHENTICATED", message: "Sesi tidak valid." });
      }
      const resolved: ResolvedSessionResult = {
        actor,
        csrfToken: CSRF_TOKEN,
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
      return resolved;
    }),
    touchSessionIfDue: vi.fn().mockResolvedValue(undefined),
  } as unknown as AuthService;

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

const describePg = RUN_PG_TESTS ? describe : describe.skip;

describePg(
  "CORE-07 Live PostgreSQL 16 Agent Run, Events & Rate Limit Integration (carilaba_test)",
  () => {
    let prisma: ReturnType<typeof createPrismaClient>;
    let runRepo: PrismaAgentRunRepository;
    let rateLimiter: PrismaRateLimitRepository;
    let originalDatabaseUrl: string | undefined;

    beforeAll(() => {
      assertSafeTestDatabaseUrl(TEST_DATABASE_URL);
      originalDatabaseUrl = process.env.DATABASE_URL;
      process.env.DATABASE_URL = TEST_DATABASE_URL;
      prisma = createPrismaClient(TEST_DATABASE_URL);
      runRepo = new PrismaAgentRunRepository(prisma);
      rateLimiter = new PrismaRateLimitRepository(prisma);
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

    async function seedActorsAndCatalog() {
      await seedDemoAuthWorkspaces();
      const catalog = await seedDemoCatalogFixtures(prisma);

      const memberA = await prisma.workspaceMember.findFirstOrThrow({
        where: { workspaceId: catalog.workspaceAId },
        include: { user: true, workspace: true },
      });
      const memberB = await prisma.workspaceMember.findFirstOrThrow({
        where: { workspaceId: catalog.workspaceBId },
        include: { user: true, workspace: true },
      });

      // Configure Workspace A listingA1 with low margin (P=100000, C=74000, r=0.19 => net 81000, contrib 7000 => 7% margin <= 10%)
      await prisma.marketplaceConnection.update({
        where: {
          workspaceId_id: { workspaceId: catalog.workspaceAId, id: catalog.connectionA1Id },
        },
        data: { feeRate: "0.190000", status: "CONNECTED" },
      });
      await prisma.marketplaceConnection.update({
        where: {
          workspaceId_id: { workspaceId: catalog.workspaceAId, id: catalog.connectionA2Id },
        },
        data: { feeRate: "0.190000", status: "CONNECTED" },
      });
      await prisma.productCost.deleteMany({
        where: { workspaceId: catalog.workspaceAId, productId: catalog.productA1Id },
      });
      await prisma.productCost.create({
        data: {
          workspaceId: catalog.workspaceAId,
          productId: catalog.productA1Id,
          version: 1,
          currencyCode: "IDR",
          cogs: 70_000n,
          packaging: 4_000n,
          sellerDiscount: 0n,
          adsPerUnit: 0n,
          returnsPerUnit: 0n,
          otherFixedPerUnit: 0n,
          completeness: "COMPLETE",
          source: { cogs: "MANUAL", packaging: "MANUAL" },
          assumptions: {},
          createdBy: memberA.userId,
        },
      });
      await prisma.marketplaceListing.update({
        where: {
          workspaceId_id: { workspaceId: catalog.workspaceAId, id: catalog.listingA1Id },
        },
        data: { price: 100_000n, freshness: "FRESH", status: "ACTIVE" },
      });

      const actorA: ActorContext = {
        userId: memberA.userId,
        userEmail: memberA.user.email,
        workspaceId: memberA.workspaceId,
        workspaceName: memberA.workspace.name,
        isDemoWorkspace: memberA.workspace.isDemo,
        resetEpoch: memberA.workspace.resetEpoch,
        resetState: memberA.workspace.resetState,
        sessionId: "60000000-0000-4000-8000-000000000001",
        role: "OWNER",
        geminiConsentAt: null,
        geminiConsentRevokedAt: null,
        geminiConsentPolicyVersion: null,
      };

      const actorB: ActorContext = {
        userId: memberB.userId,
        userEmail: memberB.user.email,
        workspaceId: memberB.workspaceId,
        workspaceName: memberB.workspace.name,
        isDemoWorkspace: memberB.workspace.isDemo,
        resetEpoch: memberB.workspace.resetEpoch,
        resetState: memberB.workspace.resetState,
        sessionId: "60000000-0000-4000-8000-000000000002",
        role: "OWNER",
        geminiConsentAt: null,
        geminiConsentRevokedAt: null,
        geminiConsentPolicyVersion: null,
      };

      const auth = makeAuthDeps(
        new Map([
          [SESSION_TOKEN_A, actorA],
          [SESSION_TOKEN_B, actorB],
        ]),
      );
      const catalogRepo = new PrismaCatalogRepository(prisma);
      const auditLogRepo = new PrismaAuditLogRepository(prisma);
      const unitOfWork = new PrismaUnitOfWork(prisma);
      const productCostRepo = new PrismaProductCostRepository(prisma);
      const recommendationRepo = new PrismaPriceRecommendationRepository(prisma);

      const catalogDeps: FullCatalogRouteDependencies = {
        auth,
        catalogService: new CatalogService({
          catalogRepo,
          simulatorFaultPersistence: catalogRepo,
          auditLogRepo,
          unitOfWork,
          catalogSyncPort: null,
          simulatorFaultControlPort: null,
        }),
        productCostService: new ProductCostService({
          productCostRepo,
          auditLogRepo,
          unitOfWork,
        }),
        recommendationService: new PriceRecommendationService({
          recommendationRepo,
          auditLogRepo,
          unitOfWork,
          providerConstraintPort: null,
        }),
      };

      const scheduler = new DeferredAgentRunScheduler();
      const agentDeps = createAgentDependencies({
        prisma,
        auth,
        catalogDeps,
        scheduler,
        proposalCreationPort: null,
      });

      return {
        catalog,
        actorA,
        actorB,
        scheduler,
        agentDeps,
        catalogDeps,
        postHandler: createAgentRunsPostHandler(() => agentDeps),
        getEventsHandler: createAgentRunEventsGetHandler(() => agentDeps),
      };
    }

    it("executes end-to-end FIXED margin_review PROPOSE -> persists real CORE-06 recommendations, emits zero fake proposal_ref, supports bounded polling, and isolates tenants", async () => {
      const { catalog, scheduler, postHandler, getEventsHandler } = await seedActorsAndCatalog();

      const postRes = await postHandler(
        new Request(`${ORIGIN}/api/agent/runs`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: ORIGIN,
            cookie: `${SESSION_COOKIE_NAME}=${SESSION_TOKEN_A}`,
            "x-csrf-token": CSRF_TOKEN,
          },
          body: JSON.stringify({
            message: "Cek margin rendah dan buat proposal target 15%",
            mode: "FIXED",
            workflow: {
              type: "margin_review",
              action: "PROPOSE",
              maxMarginPct: "0.10",
              targetMarginPct: "0.15",
              listingIds: [catalog.listingA1Id],
            },
          }),
        }),
      );

      expect(postRes.status).toBe(202);
      const created = createAgentRunResponseDtoSchema.parse(await postRes.json());
      expect(created.status).toBe("QUEUED");

      // Verify DB state before draining scheduler
      const queuedRun = await prisma.agentRun.findUniqueOrThrow({ where: { id: created.runId } });
      expect(queuedRun.status).toBe("QUEUED");
      expect(queuedRun.modelId).toBeNull();

      // Execute post-202 scheduled work deterministically
      await scheduler.drain();

      // Bounded pagination check: limit=2 then next page after=nextSeq
      const page1Res = await getEventsHandler(
        new Request(`${ORIGIN}/api/agent/runs/${created.runId}/events?after=0&limit=2`, {
          headers: { cookie: `${SESSION_COOKIE_NAME}=${SESSION_TOKEN_A}` },
        }),
        { params: Promise.resolve({ id: created.runId }) },
      );
      expect(page1Res.status).toBe(200);
      const page1 = listAgentRunEventsResponseDtoSchema.parse(await page1Res.json());
      expect(page1.status).toBe("COMPLETED");
      expect(page1.events).toHaveLength(2);
      expect(page1.hasMore).toBe(true);
      expect(page1.nextSeq).toBe(2);

      const allRes = await getEventsHandler(
        new Request(`${ORIGIN}/api/agent/runs/${created.runId}/events?after=0&limit=50`, {
          headers: { cookie: `${SESSION_COOKIE_NAME}=${SESSION_TOKEN_A}` },
        }),
        { params: Promise.resolve({ id: created.runId }) },
      );
      const allEvents = listAgentRunEventsResponseDtoSchema.parse(await allRes.json());
      expect(allEvents.hasMore).toBe(false);
      expect(allEvents.events.every((e) => e.schemaVersion === 1)).toBe(true);
      expect(allEvents.events.some((e) => e.type === "proposal_ref")).toBe(false);
      const summaryEvent = allEvents.events.find((e) => e.type === "response_summary");
      expect(summaryEvent?.payload.type).toBe("response_summary");
      if (summaryEvent?.payload.type === "response_summary") {
        expect(summaryEvent.payload.templateId).toBe("recommendation_ready");
      }

      // Verify real persisted CORE-06 price_recommendations linked via agent_run_id & ZERO proposals
      const persistedRecs = await prisma.priceRecommendation.findMany({
        where: { workspaceId: catalog.workspaceAId, agentRunId: created.runId },
      });
      expect(persistedRecs).toHaveLength(1);
      expect(persistedRecs[0]!.listingId).toBe(catalog.listingA1Id);
      expect(await prisma.proposal.count()).toBe(0);

      // Cross-workspace anti-enumeration check
      const pollB = await getEventsHandler(
        new Request(`${ORIGIN}/api/agent/runs/${created.runId}/events`, {
          headers: { cookie: `${SESSION_COOKIE_NAME}=${SESSION_TOKEN_B}` },
        }),
        { params: Promise.resolve({ id: created.runId }) },
      );
      expect(pollB.status).toBe(404);
    });

    it("serializes 10 concurrent appendEvent calls under FOR UPDATE with zero sequence collisions", async () => {
      const { actorA } = await seedActorsAndCatalog();
      const now = new Date("2026-12-21T08:00:00.000Z");

      const created = await runRepo.createRunWithInitialEvent({
        workspaceId: actorA.workspaceId,
        userId: actorA.userId,
        mode: "FIXED",
        promptVersion: "fixed-margin-review-v1",
        sanitizedContext: { resetEpoch: actorA.resetEpoch.toString(10) },
        initialProgressEvent: {
          type: "progress",
          schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
          stage: "plan",
          status: "running",
          message: "Init",
        },
        expectedResetEpoch: actorA.resetEpoch,
        now,
      });

      const results = await Promise.all(
        Array.from({ length: 10 }, (_, idx) =>
          runRepo.appendEvent(actorA.workspaceId, created.run.id, {
            type: "progress",
            schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
            stage: "validate",
            status: "done",
            message: `Parallel event ${idx + 1}`,
          }),
        ),
      );

      const seqs = results.map((r) => r.seq).sort((a, b) => a - b);
      expect(seqs).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    });

    it("enforces atomic PostgreSQL fixed-window rate limits (15/min) under 18 concurrent calls", async () => {
      const now = new Date("2026-12-21T08:00:10.000Z");
      const key = "agent:runs:user:concurrency-test";

      const results = await Promise.all(
        Array.from({ length: 18 }, () =>
          rateLimiter.consumeFixedWindow({
            key,
            limit: 15,
            windowMs: 60_000,
            now,
          }),
        ),
      );

      const allowedCount = results.filter((r) => r.allowed).length;
      const deniedResults = results.filter((r) => !r.allowed);
      expect(allowedCount).toBe(15);
      expect(deniedResults).toHaveLength(3);
      expect(deniedResults.every((r) => r.retryAfterSeconds >= 1)).toBe(true);
    });

    it("excludes WAITING_CLARIFICATION from active cap, reaps stale >60s runs, and atomically supersedes replyToRunId with resetEpoch guard", async () => {
      const { actorA, actorB } = await seedActorsAndCatalog();
      const baseTime = new Date("2026-12-21T08:00:00.000Z");

      // 1) Create a WAITING_CLARIFICATION run
      const waiting = await runRepo.createRunWithInitialEvent({
        workspaceId: actorA.workspaceId,
        userId: actorA.userId,
        mode: "FIXED",
        promptVersion: "fixed-margin-review-v1",
        sanitizedContext: { resetEpoch: actorA.resetEpoch.toString(10) },
        initialProgressEvent: {
          type: "progress",
          schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
          stage: "plan",
          status: "running",
          message: "Init waiting",
        },
        expectedResetEpoch: actorA.resetEpoch,
        now: baseTime,
      });
      expect(await runRepo.claimQueuedRun(actorA.workspaceId, waiting.run.id, baseTime)).toBe(true);
      expect(
        await runRepo.transitionRunStatus({
          workspaceId: actorA.workspaceId,
          runId: waiting.run.id,
          fromStatuses: ["RUNNING"],
          toStatus: "WAITING_CLARIFICATION",
          sanitizedContext: { resetEpoch: actorA.resetEpoch.toString(10) },
        }),
      ).toBe(true);

      // 2) Create a stale RUNNING run (>60s old)
      const stale = await runRepo.createRunWithInitialEvent({
        workspaceId: actorA.workspaceId,
        userId: actorA.userId,
        mode: "FIXED",
        promptVersion: "fixed-margin-review-v1",
        sanitizedContext: { resetEpoch: actorA.resetEpoch.toString(10) },
        initialProgressEvent: {
          type: "progress",
          schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
          stage: "plan",
          status: "running",
          message: "Init stale",
        },
        expectedResetEpoch: actorA.resetEpoch,
        now: new Date(baseTime.getTime() - 120_000),
      });

      // Reap stale (>60s) and confirm WAITING_CLARIFICATION is NOT counted as active
      const reapResult = await runRepo.reapStaleActiveRunsAndCount(
        actorA.workspaceId,
        actorA.userId,
        baseTime,
        60_000,
      );
      expect(reapResult.reapedRunIds).toEqual([stale.run.id]);
      expect(reapResult.activeCount).toBe(0);

      const staleAfter = await runRepo.findRunById(actorA.workspaceId, stale.run.id);
      expect(staleAfter?.status).toBe("FAILED");
      expect(staleAfter?.errorCode).toBe("INTERNAL_ERROR");

      // 3) Cross-workspace replyToRunId must fail 404 NOT_FOUND
      await expect(
        runRepo.createRunWithInitialEvent({
          workspaceId: actorB.workspaceId,
          userId: actorB.userId,
          mode: "FIXED",
          promptVersion: "fixed-margin-review-v1",
          sanitizedContext: { resetEpoch: actorB.resetEpoch.toString(10) },
          initialProgressEvent: {
            type: "progress",
            schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
            stage: "plan",
            status: "running",
            message: "Cross-tenant hijack attempt",
          },
          replyToRunId: waiting.run.id,
          expectedResetEpoch: actorB.resetEpoch,
          now: baseTime,
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND", statusCode: 404 });

      // 4) Reset epoch mismatch must fail 409 RESET_EPOCH_MISMATCH
      await expect(
        runRepo.createRunWithInitialEvent({
          workspaceId: actorA.workspaceId,
          userId: actorA.userId,
          mode: "FIXED",
          promptVersion: "fixed-margin-review-v1",
          sanitizedContext: { resetEpoch: (actorA.resetEpoch + 1n).toString(10) },
          initialProgressEvent: {
            type: "progress",
            schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
            stage: "plan",
            status: "running",
            message: "Stale epoch reply",
          },
          replyToRunId: waiting.run.id,
          expectedResetEpoch: actorA.resetEpoch + 1n,
          now: baseTime,
        }),
      ).rejects.toMatchObject({ code: "RESET_EPOCH_MISMATCH", statusCode: 409 });

      // 5) Valid replyToRunId atomically supersedes WAITING_CLARIFICATION -> COMPLETED
      const reply = await runRepo.createRunWithInitialEvent({
        workspaceId: actorA.workspaceId,
        userId: actorA.userId,
        mode: "FIXED",
        promptVersion: "fixed-margin-review-v1",
        sanitizedContext: {
          resetEpoch: actorA.resetEpoch.toString(10),
          replyToRunId: waiting.run.id,
        },
        initialProgressEvent: {
          type: "progress",
          schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
          stage: "plan",
          status: "running",
          message: "Clarification reply",
        },
        replyToRunId: waiting.run.id,
        expectedResetEpoch: actorA.resetEpoch,
        now: new Date(baseTime.getTime() + 1_000),
      });

      expect(reply.supersededRunId).toBe(waiting.run.id);
      const parentAfter = await runRepo.findRunById(actorA.workspaceId, waiting.run.id);
      expect(parentAfter?.status).toBe("COMPLETED");
      expect(parentAfter?.sanitizedContext?.supersededByRunId).toBe(reply.run.id);
    });

    it("CP06-F01: enforces atomic 2-active-run cap per user across 6 parallel startRun calls and across multiple workspaces", async () => {
      const { actorA, catalog, agentDeps } = await seedActorsAndCatalog();

      const sameWsOutcomes = await Promise.allSettled(
        Array.from({ length: 6 }, (_, idx) =>
          agentDeps.runManager.startRun(
            actorA,
            { message: "Halo", mode: "FIXED" },
            { correlationId: `00000000-0000-4000-8000-00000000000${idx + 1}` },
          ),
        ),
      );

      const accepted = sameWsOutcomes.filter((r) => r.status === "fulfilled");
      const rejected = sameWsOutcomes.filter((r) => r.status === "rejected");
      expect(accepted).toHaveLength(2);
      expect(rejected).toHaveLength(4);
      for (const rej of rejected) {
        if (rej.status === "rejected") {
          expect(rej.reason).toMatchObject({ code: "RATE_LIMITED", statusCode: 429 });
        }
      }

      const activeInDb = await prisma.agentRun.findMany({
        where: { userId: actorA.userId, status: { in: ["QUEUED", "RUNNING"] } },
        include: { events: true },
      });
      expect(activeInDb).toHaveLength(2);
      expect(activeInDb.every((r) => r.events.length === 1 && r.events[0]!.seq === 1)).toBe(true);

      await prisma.agentRun.updateMany({
        where: { userId: actorA.userId },
        data: { status: "COMPLETED", endedAt: new Date() },
      });
      await prisma.workspaceMember.create({
        data: {
          workspaceId: catalog.workspaceBId,
          userId: actorA.userId,
          role: "OWNER",
        },
      });
      const wsB = await prisma.workspace.findUniqueOrThrow({ where: { id: catalog.workspaceBId } });
      const actorAInWsB: ActorContext = {
        ...actorA,
        workspaceId: wsB.id,
        workspaceName: wsB.name,
        resetEpoch: wsB.resetEpoch,
        resetState: wsB.resetState,
      };

      const crossWsOutcomes = await Promise.allSettled([
        agentDeps.runManager.startRun(
          actorA,
          { message: "Halo", mode: "FIXED" },
          { correlationId: "c1" },
        ),
        agentDeps.runManager.startRun(
          actorAInWsB,
          { message: "Halo", mode: "FIXED" },
          { correlationId: "c2" },
        ),
        agentDeps.runManager.startRun(
          actorA,
          { message: "Halo", mode: "FIXED" },
          { correlationId: "c3" },
        ),
        agentDeps.runManager.startRun(
          actorAInWsB,
          { message: "Halo", mode: "FIXED" },
          { correlationId: "c4" },
        ),
        agentDeps.runManager.startRun(
          actorA,
          { message: "Halo", mode: "FIXED" },
          { correlationId: "c5" },
        ),
      ]);

      expect(crossWsOutcomes.filter((r) => r.status === "fulfilled")).toHaveLength(2);
      expect(crossWsOutcomes.filter((r) => r.status === "rejected")).toHaveLength(3);
      expect(
        await prisma.agentRun.count({
          where: { userId: actorA.userId, status: { in: ["QUEUED", "RUNNING"] } },
        }),
      ).toBe(2);
    });

    it("CP06-F02 + CP06-F04: rejects post-terminal event appends, deduplicates concurrent failRunWithErrorEvent, and protects newly claimed runs from stale reaper", async () => {
      const { actorA } = await seedActorsAndCatalog();
      const oldTime = new Date("2026-12-21T07:50:00.000Z");
      const nowTime = new Date("2026-12-21T08:00:00.000Z");

      for (const terminalStatus of ["COMPLETED", "FAILED", "CANCELLED"] as const) {
        const created = await runRepo.createRunWithInitialEvent({
          workspaceId: actorA.workspaceId,
          userId: actorA.userId,
          mode: "FIXED",
          promptVersion: "fixed-margin-review-v1",
          sanitizedContext: { resetEpoch: actorA.resetEpoch.toString(10) },
          initialProgressEvent: {
            type: "progress",
            schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
            stage: "plan",
            status: "running",
            message: `Init ${terminalStatus}`,
          },
          expectedResetEpoch: actorA.resetEpoch,
          now: oldTime,
        });
        expect(
          await runRepo.transitionRunStatus({
            workspaceId: actorA.workspaceId,
            runId: created.run.id,
            fromStatuses: ["QUEUED"],
            toStatus: terminalStatus,
            endedAt: nowTime,
          }),
        ).toBe(true);

        await expect(
          runRepo.appendEvent(actorA.workspaceId, created.run.id, {
            type: "progress",
            schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
            stage: "validate",
            status: "done",
            message: "Late illegal event",
          }),
        ).rejects.toMatchObject({ code: "VERSION_CONFLICT", statusCode: 409 });
      }

      const raceRun = await runRepo.createRunWithInitialEvent({
        workspaceId: actorA.workspaceId,
        userId: actorA.userId,
        mode: "FIXED",
        promptVersion: "fixed-margin-review-v1",
        sanitizedContext: { resetEpoch: actorA.resetEpoch.toString(10) },
        initialProgressEvent: {
          type: "progress",
          schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
          stage: "plan",
          status: "running",
          message: "Init fail race",
        },
        expectedResetEpoch: actorA.resetEpoch,
        now: nowTime,
      });
      expect(await runRepo.claimQueuedRun(actorA.workspaceId, raceRun.run.id, nowTime)).toBe(true);

      const [f1, f2] = await Promise.all([
        runRepo.failRunWithErrorEvent({
          workspaceId: actorA.workspaceId,
          runId: raceRun.run.id,
          fromStatuses: ["QUEUED", "RUNNING"],
          errorEvent: {
            type: "error",
            schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
            code: "INTERNAL_ERROR",
            message: "Fail 1",
            retryable: true,
            fallbackAvailable: true,
          },
          endedAt: nowTime,
          errorCode: "INTERNAL_ERROR",
        }),
        runRepo.failRunWithErrorEvent({
          workspaceId: actorA.workspaceId,
          runId: raceRun.run.id,
          fromStatuses: ["QUEUED", "RUNNING"],
          errorEvent: {
            type: "error",
            schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
            code: "INTERNAL_ERROR",
            message: "Fail 2",
            retryable: true,
            fallbackAvailable: true,
          },
          endedAt: nowTime,
          errorCode: "INTERNAL_ERROR",
        }),
      ]);
      expect([f1.transitioned, f2.transitioned].filter(Boolean)).toHaveLength(1);
      const failEvents = await prisma.agentEvent.findMany({
        where: { workspaceId: actorA.workspaceId, runId: raceRun.run.id, type: "error" },
      });
      expect(failEvents).toHaveLength(1);

      const claimedRun = await runRepo.createRunWithInitialEvent({
        workspaceId: actorA.workspaceId,
        userId: actorA.userId,
        mode: "FIXED",
        promptVersion: "fixed-margin-review-v1",
        sanitizedContext: { resetEpoch: actorA.resetEpoch.toString(10) },
        initialProgressEvent: {
          type: "progress",
          schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
          stage: "plan",
          status: "running",
          message: "Queued old then claimed fresh",
        },
        expectedResetEpoch: actorA.resetEpoch,
        now: oldTime,
      });
      expect(await runRepo.claimQueuedRun(actorA.workspaceId, claimedRun.run.id, nowTime)).toBe(
        true,
      );
      const reapRes = await runRepo.reapStaleActiveRunsAndCount(
        actorA.workspaceId,
        actorA.userId,
        nowTime,
        60_000,
      );
      expect(reapRes.reapedRunIds).not.toContain(claimedRun.run.id);
      const survivor = await runRepo.findRunById(actorA.workspaceId, claimedRun.run.id);
      expect(survivor?.status).toBe("RUNNING");
      const survivorEvents = await prisma.agentEvent.findMany({
        where: { workspaceId: actorA.workspaceId, runId: claimedRun.run.id },
        orderBy: { seq: "asc" },
      });
      expect(survivorEvents.map((e) => e.seq)).toEqual([1]);
    });

    it("CP06-F05 + CP06-F06 + CP06-F07: fences late recommendations after FAILED, blocks execution when workspace enters RESETTING after 202, and fails closed on missing recordedResetEpoch", async () => {
      const { actorA, catalog, scheduler, catalogDeps, postHandler } = await seedActorsAndCatalog();
      const now = new Date("2026-12-21T08:00:00.000Z");

      const failedRun = await runRepo.createRunWithInitialEvent({
        workspaceId: actorA.workspaceId,
        userId: actorA.userId,
        mode: "FIXED",
        promptVersion: "fixed-margin-review-v1",
        sanitizedContext: { resetEpoch: actorA.resetEpoch.toString(10) },
        initialProgressEvent: {
          type: "progress",
          schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
          stage: "plan",
          status: "running",
          message: "Init timed-out run",
        },
        expectedResetEpoch: actorA.resetEpoch,
        now,
      });
      await runRepo.failRunWithErrorEvent({
        workspaceId: actorA.workspaceId,
        runId: failedRun.run.id,
        fromStatuses: ["QUEUED"],
        errorEvent: {
          type: "error",
          schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
          code: "INTERNAL_ERROR",
          message: "Timed out",
          retryable: true,
          fallbackAvailable: true,
        },
        endedAt: now,
        errorCode: "INTERNAL_ERROR",
      });

      await expect(
        catalogDeps.recommendationService.generateRecommendations(
          actorA,
          {
            listingIds: [catalog.listingA1Id],
            pricing: { mode: "TARGET_MARGIN", targetMargin: "0.15" },
            provenance: { source: "FIXED_WORKFLOW", workflowConfigId: "margin_review_v1" },
            agentRunId: failedRun.run.id,
          },
          { correlationId: "corr-late-fence" },
        ),
      ).rejects.toMatchObject({ code: "VERSION_CONFLICT", statusCode: 409 });
      expect(
        await prisma.priceRecommendation.count({ where: { agentRunId: failedRun.run.id } }),
      ).toBe(0);

      const badParent = await prisma.agentRun.create({
        data: {
          workspaceId: actorA.workspaceId,
          userId: actorA.userId,
          mode: "FIXED",
          status: "WAITING_CLARIFICATION",
          sanitizedContext: { workflowType: "margin_review" },
          toolCalls: [],
          startedAt: now,
        },
      });
      await expect(
        runRepo.createRunWithInitialEvent({
          workspaceId: actorA.workspaceId,
          userId: actorA.userId,
          mode: "FIXED",
          promptVersion: "fixed-margin-review-v1",
          sanitizedContext: { resetEpoch: actorA.resetEpoch.toString(10) },
          initialProgressEvent: {
            type: "progress",
            schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
            stage: "plan",
            status: "running",
            message: "Follow-up",
          },
          replyToRunId: badParent.id,
          expectedResetEpoch: actorA.resetEpoch,
          now,
        }),
      ).rejects.toMatchObject({ code: "RESET_EPOCH_MISMATCH", statusCode: 409 });

      const postRes = await postHandler(
        new Request(`${ORIGIN}/api/agent/runs`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: ORIGIN,
            cookie: `${SESSION_COOKIE_NAME}=${SESSION_TOKEN_A}`,
            "x-csrf-token": CSRF_TOKEN,
          },
          body: JSON.stringify({
            message: "Rekomendasi target 15%",
            mode: "FIXED",
            workflow: {
              type: "margin_review",
              action: "RECOMMEND",
              targetMarginPct: "0.15",
              listingIds: [catalog.listingA1Id],
            },
          }),
        }),
      );
      expect(postRes.status).toBe(202);
      const postJson = createAgentRunResponseDtoSchema.parse(await postRes.json());

      await prisma.workspace.update({
        where: { id: actorA.workspaceId },
        data: {
          resetState: "RESETTING",
          resetId: "99999999-9999-4999-8999-999999999999",
          resetStartedAt: now,
        },
      });

      await scheduler.drain();

      const runAfter = await runRepo.findRunById(actorA.workspaceId, postJson.runId);
      expect(runAfter?.status).toBe("FAILED");
      expect(runAfter?.errorCode).toBe("RESET_BUSY");
      expect(
        await prisma.priceRecommendation.count({ where: { agentRunId: postJson.runId } }),
      ).toBe(0);
    });

    it("CP09-F01 reproduction: a recommendation commit racing timeout must not leave a FAILED run with persisted recommendations", async () => {
      const { actorA, catalog, catalogDeps } = await seedActorsAndCatalog();
      const now = new Date("2026-12-21T08:00:00.000Z");
      const created = await runRepo.createRunWithInitialEvent({
        workspaceId: actorA.workspaceId,
        userId: actorA.userId,
        mode: "FIXED",
        promptVersion: "fixed-margin-review-v1",
        sanitizedContext: { resetEpoch: actorA.resetEpoch.toString(10) },
        initialProgressEvent: {
          type: "progress",
          schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
          stage: "plan",
          status: "running",
          message: "Start recommendation timeout race",
        },
        expectedResetEpoch: actorA.resetEpoch,
        now,
      });
      expect(await runRepo.claimQueuedRun(actorA.workspaceId, created.run.id, now)).toBe(true);

      let releaseCommit!: () => void;
      let announcePersistenceReady!: () => void;
      const commitBarrier = new Promise<void>((resolve) => {
        releaseCommit = resolve;
      });
      const persistenceReady = new Promise<void>((resolve) => {
        announcePersistenceReady = resolve;
      });
      const baseUnitOfWork = new PrismaUnitOfWork(prisma);
      const gatedUnitOfWork: UnitOfWork = {
        runInTransaction: (work) =>
          baseUnitOfWork.runInTransaction(async (tx) => {
            const result = await work(tx);
            announcePersistenceReady();
            await commitBarrier;
            return result;
          }),
      };
      const recommendationRepo = new PrismaPriceRecommendationRepository(prisma);
      const gatedRecommendationService = new PriceRecommendationService({
        recommendationRepo,
        auditLogRepo: new PrismaAuditLogRepository(prisma),
        unitOfWork: gatedUnitOfWork,
        providerConstraintPort: null,
      });

      const persistPromise = gatedRecommendationService.generateRecommendations(
        actorA,
        {
          listingIds: [catalog.listingA1Id],
          pricing: { mode: "TARGET_MARGIN", targetMargin: "0.15" },
          provenance: { source: "FIXED_WORKFLOW", workflowConfigId: "margin_review_v1" },
          agentRunId: created.run.id,
        },
        { correlationId: "corr-timeout-persist-race" },
      );
      await persistenceReady;

      let timeoutTransitionSettled = false;
      const timeoutTransition = runRepo
        .completeTimedOutRunWithPersistedRecommendations({
          workspaceId: actorA.workspaceId,
          runId: created.run.id,
          fromStatuses: ["RUNNING"],
          endedAt: now,
        })
        .then((completed) => {
          timeoutTransitionSettled = true;
          return completed;
        });

      try {
        await Promise.resolve();
        await Promise.resolve();
        expect(timeoutTransitionSettled).toBe(false);
      } finally {
        releaseCommit();
      }
      await persistPromise;
      expect(await timeoutTransition).toBe(true);

      const finalRun = await runRepo.findRunById(actorA.workspaceId, created.run.id);
      const persistedCount = await prisma.priceRecommendation.count({
        where: { workspaceId: actorA.workspaceId, agentRunId: created.run.id },
      });
      expect(persistedCount).toBe(1);
      expect(finalRun?.status).toBe("COMPLETED");
      const events = await prisma.agentEvent.findMany({
        where: { workspaceId: actorA.workspaceId, runId: created.run.id },
        orderBy: { seq: "asc" },
      });
      expect(events.map((event) => event.seq)).toEqual([1, 2]);
      expect(events[1]?.type).toBe("response_summary");
      expect(events[1]?.payload).toMatchObject({
        templateId: "recommendation_ready",
        facts: { persistedRecommendations: true, analysisSummaryComplete: false },
      });

      const staleStartedAt = new Date(now.getTime() - 10 * 60_000);
      const staleRun = await runRepo.createRunWithInitialEvent({
        workspaceId: actorA.workspaceId,
        userId: actorA.userId,
        mode: "FIXED",
        promptVersion: "fixed-margin-review-v1",
        sanitizedContext: { resetEpoch: actorA.resetEpoch.toString(10) },
        initialProgressEvent: {
          type: "progress",
          schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
          stage: "plan",
          status: "running",
          message: "Stale run after persisted recommendation",
        },
        expectedResetEpoch: actorA.resetEpoch,
        now: staleStartedAt,
      });
      expect(
        await runRepo.claimQueuedRun(actorA.workspaceId, staleRun.run.id, staleStartedAt),
      ).toBe(true);
      await catalogDeps.recommendationService.generateRecommendations(
        actorA,
        {
          listingIds: [catalog.listingA1Id],
          pricing: { mode: "TARGET_MARGIN", targetMargin: "0.15" },
          provenance: { source: "FIXED_WORKFLOW", workflowConfigId: "margin_review_v1" },
          agentRunId: staleRun.run.id,
        },
        { correlationId: "corr-stale-persisted-recommendation" },
      );
      const recovery = await runRepo.reapStaleActiveRunsAndCount(
        actorA.workspaceId,
        actorA.userId,
        now,
        60_000,
      );
      expect(recovery.reapedRunIds).toContain(staleRun.run.id);
      const recoveredStaleRun = await runRepo.findRunById(actorA.workspaceId, staleRun.run.id);
      expect(recoveredStaleRun?.status).toBe("COMPLETED");
      const staleEvents = await prisma.agentEvent.findMany({
        where: { workspaceId: actorA.workspaceId, runId: staleRun.run.id },
        orderBy: { seq: "asc" },
      });
      expect(staleEvents.at(-1)?.type).toBe("response_summary");
    });

    it("CP11-F01: rolls back the accepted run and initial event when its start audit cannot be written", async () => {
      const { actorA } = await seedActorsAndCatalog();
      const auditLogRepo: AuditLogRepository = {
        append: vi.fn(async () => {
          throw new Error("audit store unavailable");
        }),
        listByWorkspace: vi.fn(),
      };
      const catalogPort: AgentCatalogReadPort = {
        listConnections: vi.fn(async () => []),
        listCatalogProducts: vi.fn(async () => []),
        loadListingContexts: vi.fn(async () => new Map()),
      };
      const recommendationPort: AgentRecommendationPort = {
        generateRecommendations: vi.fn(),
      };
      const schedule = vi.fn();
      const manager = new AgentRunManager({
        runRepo,
        rateLimiter: new PrismaRateLimitRepository(prisma),
        auditLogRepo,
        unitOfWork: new PrismaUnitOfWork(prisma),
        catalogPort,
        recommendationPort,
        proposalCreationPort: null,
        geminiGateway: null,
        scheduler: { schedule },
      });

      await expect(
        manager.startRun(
          actorA,
          { message: "Halo", mode: "FIXED" },
          { correlationId: "corr-audit-write-failure" },
        ),
      ).rejects.toMatchObject({ code: "INTERNAL_ERROR" });

      expect(
        await prisma.agentRun.count({
          where: { workspaceId: actorA.workspaceId, userId: actorA.userId },
        }),
      ).toBe(0);
      expect(await prisma.agentEvent.count({ where: { workspaceId: actorA.workspaceId } })).toBe(0);
      expect(schedule).not.toHaveBeenCalled();
    });

    it("CP11-F01: reports the persisted terminal status when post-commit scheduling fails", async () => {
      const { actorA } = await seedActorsAndCatalog();
      const schedule = vi.fn(() => {
        throw new Error("request context unavailable");
      });
      const manager = new AgentRunManager({
        runRepo,
        rateLimiter: new PrismaRateLimitRepository(prisma),
        auditLogRepo: new PrismaAuditLogRepository(prisma),
        unitOfWork: new PrismaUnitOfWork(prisma),
        catalogPort: {
          listConnections: vi.fn(async () => []),
          listCatalogProducts: vi.fn(async () => []),
          loadListingContexts: vi.fn(async () => new Map()),
        },
        recommendationPort: { generateRecommendations: vi.fn() },
        proposalCreationPort: null,
        geminiGateway: null,
        scheduler: { schedule },
      });

      const response = await manager.startRun(
        actorA,
        { message: "Halo", mode: "FIXED" },
        { correlationId: "corr-scheduler-failure" },
      );
      const persistedRun = await runRepo.findRunById(actorA.workspaceId, response.runId);
      const persistedEvents = await prisma.agentEvent.findMany({
        where: { workspaceId: actorA.workspaceId, runId: response.runId },
        orderBy: { seq: "asc" },
      });
      const persistedAuditEvents = await prisma.auditLog.findMany({
        where: { workspaceId: actorA.workspaceId, entityId: response.runId },
        orderBy: { createdAt: "asc" },
      });

      expect(schedule).toHaveBeenCalledOnce();
      expect(persistedRun?.status).toBe("FAILED");
      expect(response.status).toBe("FAILED");
      expect(persistedEvents.map((event) => event.seq)).toEqual([1, 2]);
      expect(persistedEvents[1]?.type).toBe("error");
      expect(persistedAuditEvents.map((event) => event.event)).toEqual([
        "AGENT_RUN_STARTED",
        "AGENT_RUN_FAILED",
      ]);
    });
  },
);
