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
import {
  AGENT_EVENT_SCHEMA_VERSION,
  AppError,
  createAgentRunResponseDtoSchema,
  listAgentRunEventsResponseDtoSchema,
  type ActorContext,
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
  },
);
