import { randomUUID } from "node:crypto";

import {
  createPrismaClient,
  PrismaAuditLogRepository,
  PrismaCatalogRepository,
  PrismaPriceRecommendationRepository,
  PrismaProductCostRepository,
  PrismaUnitOfWork,
} from "@carilaba/db";
import {
  abandonExecutionResponseDtoSchema,
  AppError,
  approveProposalResponseDtoSchema,
  listAgentRunEventsResponseDtoSchema,
  priceExecutionOutboxPayloadSchema,
  proposalDetailResponseDtoSchema,
  retryExecutionResponseDtoSchema,
  summaryResponseDtoSchema,
  type ActorContext,
} from "@carilaba/domain";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createAgentRunEventsGetHandler } from "@/app/api/agent/runs/[id]/events/handler";
import { createAgentRunsPostHandler } from "@/app/api/agent/runs/handler";
import { createExecutionAbandonPostHandler } from "@/app/api/executions/[id]/abandon/handler";
import { createExecutionRetryPostHandler } from "@/app/api/executions/[id]/retry/handler";
import { createProductCostPatchHandler } from "@/app/api/products/[id]/cost/handler";
import { createProposalApprovePostHandler } from "@/app/api/proposals/[id]/approve/handler";
import { createProposalDetailGetHandler } from "@/app/api/proposals/[id]/handler";
import { createSummaryGetHandler } from "@/app/api/summary/handler";
import { createAgentDependencies } from "@/lib/agent/agent-dependencies";
import { DeferredAgentRunScheduler } from "@/lib/agent/scheduler";
import type { AuthRequestDependencies } from "@/lib/auth/actor-resolver";
import type { AuthService, ResolvedSessionResult } from "@/lib/auth/auth-service";
import { SESSION_COOKIE_NAME } from "@/lib/auth/session-cookie";
import { CatalogService } from "@/lib/catalog/catalog-service";
import type { FullCatalogRouteDependencies } from "@/lib/catalog/dependencies";
import { ProductCostService } from "@/lib/catalog/product-cost-service";
import { createApprovalExecutionDependencies } from "@/lib/executions/dependencies";
import { createProposalDependencies } from "@/lib/proposals/dependencies";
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
  const now = new Date("2026-12-21T10:00:00.000Z");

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

function makeHeaders(
  token: string,
  mutation = false,
  idempotencyKey?: string,
): Record<string, string> {
  return {
    cookie: `${SESSION_COOKIE_NAME}=${token}`,
    ...(mutation
      ? {
          origin: ORIGIN,
          "x-csrf-token": CSRF_TOKEN,
          "content-type": "application/json",
        }
      : {}),
    ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
  };
}

describe.skipIf(!RUN_PG_TESTS)(
  "CORE-10 Approval, Atomic Outbox, Retry & Abandon Live PostgreSQL 16 Integration",
  () => {
    let prisma: ReturnType<typeof createPrismaClient>;
    let currentNow: Date;
    let actorA: ActorContext;
    let actorB: ActorContext;
    let productA1Id: string;
    let listingA1Id: string;
    let listingA2Id: string;
    let authDeps: AuthRequestDependencies;
    let catalogDeps: FullCatalogRouteDependencies;

    beforeAll(() => {
      assertSafeTestDatabaseUrl(TEST_DATABASE_URL);
      prisma = createPrismaClient(TEST_DATABASE_URL);
    });

    afterAll(async () => {
      if (prisma) {
        await cleanTestDatabase(prisma);
        await prisma.$disconnect();
      }
    });

    beforeEach(async () => {
      currentNow = new Date("2026-12-21T10:00:00.000Z");
      await cleanTestDatabase(prisma);
      await seedDemoAuthWorkspaces();
      const seededCatalog = await seedDemoCatalogFixtures(prisma);

      const memberA = await prisma.workspaceMember.findFirstOrThrow({
        where: { workspaceId: seededCatalog.workspaceAId },
        include: { user: true, workspace: true },
      });
      const memberB = await prisma.workspaceMember.findFirstOrThrow({
        where: { workspaceId: seededCatalog.workspaceBId },
        include: { user: true, workspace: true },
      });

      await prisma.marketplaceConnection.update({
        where: {
          workspaceId_id: {
            workspaceId: seededCatalog.workspaceAId,
            id: seededCatalog.connectionA1Id,
          },
        },
        data: { feeRate: "0.190000", status: "CONNECTED" },
      });
      await prisma.marketplaceConnection.update({
        where: {
          workspaceId_id: {
            workspaceId: seededCatalog.workspaceAId,
            id: seededCatalog.connectionA2Id,
          },
        },
        data: { feeRate: "0.190000", status: "CONNECTED" },
      });
      await prisma.marketplaceListing.update({
        where: {
          workspaceId_id: {
            workspaceId: seededCatalog.workspaceAId,
            id: seededCatalog.listingA1Id,
          },
        },
        data: { price: 100_000n, freshness: "FRESH", status: "ACTIVE" },
      });
      await prisma.marketplaceListing.update({
        where: {
          workspaceId_id: {
            workspaceId: seededCatalog.workspaceAId,
            id: seededCatalog.listingA2Id,
          },
        },
        data: { price: 100_000n, freshness: "FRESH", status: "ACTIVE" },
      });

      productA1Id = seededCatalog.productA1Id;
      listingA1Id = seededCatalog.listingA1Id;
      listingA2Id = seededCatalog.listingA2Id;

      actorA = {
        userId: memberA.userId,
        userEmail: memberA.user.email,
        workspaceId: memberA.workspace.id,
        workspaceName: memberA.workspace.name,
        isDemoWorkspace: memberA.workspace.isDemo,
        resetEpoch: memberA.workspace.resetEpoch,
        resetState: memberA.workspace.resetState,
        sessionId: randomUUID(),
        role: "OWNER",
        geminiConsentAt: null,
        geminiConsentRevokedAt: null,
        geminiConsentPolicyVersion: null,
      };

      actorB = {
        userId: memberB.userId,
        userEmail: memberB.user.email,
        workspaceId: memberB.workspace.id,
        workspaceName: memberB.workspace.name,
        isDemoWorkspace: memberB.workspace.isDemo,
        resetEpoch: memberB.workspace.resetEpoch,
        resetState: memberB.workspace.resetState,
        sessionId: randomUUID(),
        role: "OWNER",
        geminiConsentAt: null,
        geminiConsentRevokedAt: null,
        geminiConsentPolicyVersion: null,
      };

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
            sourceReference: "core10-test",
            observedAt: currentNow,
          },
          {
            workspaceId: actorA.workspaceId,
            listingId: listingA2Id,
            periodStart: new Date("2026-11-01T00:00:00.000Z"),
            periodEnd: new Date("2026-11-30T00:00:00.000Z"),
            periodType: "MONTH",
            units: "20.000",
            source: "SIMULATOR_FIXTURE",
            sourceReference: "core10-test",
            observedAt: currentNow,
          },
        ],
      });

      authDeps = makeAuthDeps(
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

      catalogDeps = {
        auth: authDeps,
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
          now: () => currentNow,
        }),
      };
    });

    function createHandlers() {
      const proposalDeps = createProposalDependencies({
        prisma,
        auth: authDeps,
        providerConstraintPort: null,
        now: () => currentNow,
      });
      const approvalDeps = createApprovalExecutionDependencies({
        prisma,
        auth: authDeps,
        now: () => currentNow,
      });
      const scheduler = new DeferredAgentRunScheduler();
      const agentDeps = createAgentDependencies({
        prisma,
        auth: authDeps,
        catalogDeps,
        scheduler,
        now: () => currentNow,
      });

      return {
        scheduler,
        postAgentRun: createAgentRunsPostHandler(() => agentDeps),
        getAgentEvents: createAgentRunEventsGetHandler(() => agentDeps),
        getProposalDetail: createProposalDetailGetHandler(() => proposalDeps),
        getSummary: createSummaryGetHandler(() => proposalDeps),
        patchCost: createProductCostPatchHandler(() => catalogDeps),
        postApprove: createProposalApprovePostHandler(() => approvalDeps),
        postRetry: createExecutionRetryPostHandler(() => approvalDeps),
        postAbandon: createExecutionAbandonPostHandler(() => approvalDeps),
      };
    }

    async function createTwoItemProposal(h: ReturnType<typeof createHandlers>) {
      const postRes = await h.postAgentRun(
        new Request(`${ORIGIN}/api/agent/runs`, {
          method: "POST",
          headers: makeHeaders(SESSION_TOKEN_A, true),
          body: JSON.stringify({
            message: "Ajukan usulan perubahan harga untuk target margin 15%.",
            mode: "FIXED",
            workflow: {
              type: "margin_review",
              action: "PROPOSE",
              listingIds: [listingA1Id, listingA2Id],
              pricing: { mode: "TARGET_MARGIN", targetMargin: "0.15" },
            },
          }),
        }),
      );
      expect(postRes.status).toBe(202);
      const { runId } = (await postRes.json()) as { runId: string };
      await h.scheduler.drain();

      const evRes = await h.getAgentEvents(
        new Request(`${ORIGIN}/api/agent/runs/${runId}/events`, {
          headers: makeHeaders(SESSION_TOKEN_A),
        }),
        { params: Promise.resolve({ id: runId }) },
      );
      const evBody = listAgentRunEventsResponseDtoSchema.parse(await evRes.json());
      const proposalRef = evBody.events.find((e) => e.type === "proposal_ref");
      expect(proposalRef).toBeDefined();
      return {
        runId,
        proposalId: (proposalRef!.payload as { proposalId: string }).proposalId,
      };
    }

    it("commits subset approval + atomic outbox (R01 without Redis), releases unselected NOT_SELECTED reservation, and enforces R04 idempotency", async () => {
      const h = createHandlers();
      const { runId, proposalId } = await createTwoItemProposal(h);

      // Concurrent R04 double-click on identical subset [listingA1Id] (only 1 of 2 listings!)
      const [res1, res2] = await Promise.all([
        h.postApprove(
          new Request(`${ORIGIN}/api/proposals/${proposalId}/approve`, {
            method: "POST",
            headers: makeHeaders(SESSION_TOKEN_A, true),
            body: JSON.stringify({ version: 1, selectedListingIds: [listingA1Id] }),
          }),
          { params: Promise.resolve({ id: proposalId }) },
        ),
        h.postApprove(
          new Request(`${ORIGIN}/api/proposals/${proposalId}/approve`, {
            method: "POST",
            headers: makeHeaders(SESSION_TOKEN_A, true),
            body: JSON.stringify({ version: 1, selectedListingIds: [listingA1Id] }),
          }),
          { params: Promise.resolve({ id: proposalId }) },
        ),
      ]);

      expect(res1.status).toBe(200);
      expect(res2.status).toBe(200);
      const dto1 = approveProposalResponseDtoSchema.parse(await res1.json());
      const dto2 = approveProposalResponseDtoSchema.parse(await res2.json());
      expect(dto2).toEqual(dto1);
      expect(dto1.selectedListingIds).toEqual([listingA1Id]);
      expect(dto1.executions).toHaveLength(1);
      expect(dto1.executions[0]?.status).toBe("QUEUED");

      // Exactly 1 Approval, 1 ApprovalItem, 1 Execution, 1 OutboxEvent committed
      expect(await prisma.approval.count({ where: { proposalId } })).toBe(1);
      expect(await prisma.approvalItem.count({ where: { proposalId } })).toBe(1);
      expect(await prisma.execution.count({ where: { proposalId } })).toBe(1);
      const outboxRows = await prisma.outboxEvent.findMany({
        where: { workspaceId: actorA.workspaceId },
      });
      expect(outboxRows).toHaveLength(1);
      expect(outboxRows[0]?.type).toBe("PRICE_EXECUTION_REQUESTED");
      expect(outboxRows[0]?.status).toBe("PENDING");
      expect(priceExecutionOutboxPayloadSchema.safeParse(outboxRows[0]?.payload).success).toBe(
        true,
      );

      // Selected listingA1 reservation rotated to EXECUTION_ACTIVE; unselected listingA2 released NOT_SELECTED!
      const resA1 = await prisma.listingReservation.findFirstOrThrow({
        where: { workspaceId: actorA.workspaceId, listingId: listingA1Id, releasedAt: null },
      });
      expect(resA1.holderType).toBe("EXECUTION");
      expect(resA1.reason).toBe("EXECUTION_ACTIVE");
      expect(resA1.executionId).toBe(dto1.executions[0]!.executionId);

      const activeResA2 = await prisma.listingReservation.count({
        where: { workspaceId: actorA.workspaceId, listingId: listingA2Id, releasedAt: null },
      });
      expect(activeResA2).toBe(0);
      const releasedResA2 = await prisma.listingReservation.findFirstOrThrow({
        where: { workspaceId: actorA.workspaceId, listingId: listingA2Id, proposalId },
      });
      expect(releasedResA2.releaseReason).toBe("NOT_SELECTED");

      // Attempt to re-approve same proposal with DIFFERENT selectedListingIds -> 409 VERSION_CONFLICT
      const diffScopeRes = await h.postApprove(
        new Request(`${ORIGIN}/api/proposals/${proposalId}/approve`, {
          method: "POST",
          headers: makeHeaders(SESSION_TOKEN_A, true),
          body: JSON.stringify({ version: 1, selectedListingIds: [listingA1Id, listingA2Id] }),
        }),
        { params: Promise.resolve({ id: proposalId }) },
      );
      expect(diffScopeRes.status).toBe(409);

      // GET /api/summary reflects subset disetujui (Kopi A only, < potensiAwal for Kopi A+B)
      const summary = summaryResponseDtoSchema.parse(
        await (
          await h.getSummary(
            new Request(`${ORIGIN}/api/summary?runId=${runId}`, {
              headers: makeHeaders(SESSION_TOKEN_A),
            }),
          )
        ).json(),
      );
      expect(summary.disetujui).toBe(dto1.summary.approvedMonthlyDelta);
      expect(BigInt(summary.potensiAwal ?? "0") > BigInt(summary.disetujui ?? "0")).toBe(true);
      expect(summary.terbukti).toBe("0");
    });

    it("enforces ADR-007 approval-time snapshot revalidation E2E: rejects stale cost version with 422 STALE_DATA and 0 DB side effects", async () => {
      const h = createHandlers();
      const { proposalId } = await createTwoItemProposal(h);

      // Mutate ProductCost V1 -> V2 via PATCH /api/products/:id/cost
      const patchRes = await h.patchCost(
        new Request(`${ORIGIN}/api/products/${productA1Id}/cost`, {
          method: "PATCH",
          headers: makeHeaders(SESSION_TOKEN_A, true),
          body: JSON.stringify({
            expectedVersion: 1,
            cost: {
              cogs: "72000",
              packaging: "5000",
              sellerDiscount: "0",
              adsPerUnit: "0",
              returnsPerUnit: "0",
              otherFixedPerUnit: "0",
              currencyCode: "IDR",
            },
            source: {
              cogs: "OWNER_INPUT",
              packaging: "OWNER_INPUT",
              sellerDiscount: "OWNER_INPUT",
              adsPerUnit: "OWNER_INPUT",
              returnsPerUnit: "OWNER_INPUT",
              otherFixedPerUnit: "OWNER_INPUT",
            },
          }),
        }),
        { params: Promise.resolve({ id: productA1Id }) },
      );
      expect(patchRes.status).toBe(200);

      // Attempt to approve proposal built on costVersion=1 -> MUST reject 422 STALE_DATA
      const approveRes = await h.postApprove(
        new Request(`${ORIGIN}/api/proposals/${proposalId}/approve`, {
          method: "POST",
          headers: makeHeaders(SESSION_TOKEN_A, true),
          body: JSON.stringify({ version: 1, selectedListingIds: [listingA1Id] }),
        }),
        { params: Promise.resolve({ id: proposalId }) },
      );
      expect(approveRes.status).toBe(422);
      expect((await approveRes.json()).code).toBe("STALE_DATA");

      // Zero approval / execution / outbox side effects; proposal remains PENDING
      expect(await prisma.approval.count({ where: { proposalId } })).toBe(0);
      expect(await prisma.execution.count({ where: { proposalId } })).toBe(0);
      expect(await prisma.outboxEvent.count({ where: { workspaceId: actorA.workspaceId } })).toBe(
        0,
      );
      const p = await prisma.proposal.findUniqueOrThrow({ where: { id: proposalId } });
      expect(p.status).toBe("PENDING");
    });

    it("enforces CF04 retry-vs-abandon race, R13 duplicate retry race, R10 4th-attempt cap, and UNKNOWN/UNVERIFIED quarantine protection", async () => {
      const h = createHandlers();
      const { proposalId } = await createTwoItemProposal(h);

      // Approve BOTH listings so we have 2 executions to test concurrent races & guardrails
      const approveRes = await h.postApprove(
        new Request(`${ORIGIN}/api/proposals/${proposalId}/approve`, {
          method: "POST",
          headers: makeHeaders(SESSION_TOKEN_A, true),
          body: JSON.stringify({ version: 1, selectedListingIds: [listingA1Id, listingA2Id] }),
        }),
        { params: Promise.resolve({ id: proposalId }) },
      );
      expect(approveRes.status).toBe(200);
      const approved = approveProposalResponseDtoSchema.parse(await approveRes.json());
      const exec1Id = approved.executions[0]!.executionId;
      const exec2Id = approved.executions[1]!.executionId;

      // 1. CF04: Simulate exec1 failed retryably after attempt 1, then race POST /retry vs POST /abandon concurrently!
      await prisma.execution.update({
        where: { id: exec1Id },
        data: { status: "FAILED", attempts: 1, canRetry: true },
      });
      await prisma.listingReservation.updateMany({
        where: { workspaceId: actorA.workspaceId, executionId: exec1Id, releasedAt: null },
        data: { reason: "FAILED_RETRYABLE" },
      });

      const [raceRetry, raceAbandon] = await Promise.all([
        h.postRetry(
          new Request(`${ORIGIN}/api/executions/${exec1Id}/retry`, {
            method: "POST",
            headers: makeHeaders(SESSION_TOKEN_A, true),
            body: JSON.stringify({ expectedAttempts: 1 }),
          }),
          { params: Promise.resolve({ id: exec1Id }) },
        ),
        h.postAbandon(
          new Request(`${ORIGIN}/api/executions/${exec1Id}/abandon`, {
            method: "POST",
            headers: makeHeaders(SESSION_TOKEN_A, true),
            body: JSON.stringify({ expectedAttempts: 1 }),
          }),
          { params: Promise.resolve({ id: exec1Id }) },
        ),
      ]);

      const raceStatuses = [raceRetry.status, raceAbandon.status].sort((a, b) => a - b);
      expect(raceStatuses).toEqual([200, 409]);

      // 2. R13: Simulate exec2 failed retryably after attempt 1, then race TWO concurrent POST /retry requests!
      await prisma.execution.update({
        where: { id: exec2Id },
        data: { status: "FAILED", attempts: 1, canRetry: true },
      });
      await prisma.listingReservation.updateMany({
        where: { workspaceId: actorA.workspaceId, executionId: exec2Id, releasedAt: null },
        data: { reason: "FAILED_RETRYABLE" },
      });

      const outboxCountBeforeR13 = await prisma.outboxEvent.count({
        where: { workspaceId: actorA.workspaceId, executionId: exec2Id },
      });

      const [retryA, retryB] = await Promise.all([
        h.postRetry(
          new Request(`${ORIGIN}/api/executions/${exec2Id}/retry`, {
            method: "POST",
            headers: makeHeaders(SESSION_TOKEN_A, true),
            body: JSON.stringify({ expectedAttempts: 1 }),
          }),
          { params: Promise.resolve({ id: exec2Id }) },
        ),
        h.postRetry(
          new Request(`${ORIGIN}/api/executions/${exec2Id}/retry`, {
            method: "POST",
            headers: makeHeaders(SESSION_TOKEN_A, true),
            body: JSON.stringify({ expectedAttempts: 1 }),
          }),
          { params: Promise.resolve({ id: exec2Id }) },
        ),
      ]);
      expect([retryA.status, retryB.status].sort((a, b) => a - b)).toEqual([200, 409]);
      const winnerBody = retryA.status === 200 ? await retryA.json() : await retryB.json();
      expect(retryExecutionResponseDtoSchema.parse(winnerBody)).toEqual({
        executionId: exec2Id,
        status: "QUEUED",
        attempts: 1,
        canRetry: false,
      });
      // Exactly 1 new OutboxEvent created by the winning retry
      expect(
        await prisma.outboxEvent.count({
          where: { workspaceId: actorA.workspaceId, executionId: exec2Id },
        }),
      ).toBe(outboxCountBeforeR13 + 1);

      // 3. R10: At attempts = 3, POST /retry MUST return 422 RETRY_NOT_ALLOWED
      await prisma.execution.update({
        where: { id: exec2Id },
        data: { status: "FAILED", attempts: 3, canRetry: true },
      });
      const attempt4Res = await h.postRetry(
        new Request(`${ORIGIN}/api/executions/${exec2Id}/retry`, {
          method: "POST",
          headers: makeHeaders(SESSION_TOKEN_A, true),
          body: JSON.stringify({ expectedAttempts: 3 }),
        }),
        { params: Promise.resolve({ id: exec2Id }) },
      );
      expect(attempt4Res.status).toBe(422);
      expect((await attempt4Res.json()).code).toBe("RETRY_NOT_ALLOWED");

      // 4. UNKNOWN / UNVERIFIED reject BOTH /retry and /abandon (422 RETRY_NOT_ALLOWED) and preserve quarantine!
      await prisma.execution.update({
        where: { id: exec2Id },
        data: { status: "UNVERIFIED", attempts: 1, canRetry: false },
      });
      await prisma.listingReservation.updateMany({
        where: { workspaceId: actorA.workspaceId, executionId: exec2Id, releasedAt: null },
        data: { reason: "UNVERIFIED_QUARANTINE" },
      });

      const [unverRetry, unverAbandon] = await Promise.all([
        h.postRetry(
          new Request(`${ORIGIN}/api/executions/${exec2Id}/retry`, {
            method: "POST",
            headers: makeHeaders(SESSION_TOKEN_A, true),
            body: JSON.stringify({ expectedAttempts: 1 }),
          }),
          { params: Promise.resolve({ id: exec2Id }) },
        ),
        h.postAbandon(
          new Request(`${ORIGIN}/api/executions/${exec2Id}/abandon`, {
            method: "POST",
            headers: makeHeaders(SESSION_TOKEN_A, true),
            body: JSON.stringify({ expectedAttempts: 1 }),
          }),
          { params: Promise.resolve({ id: exec2Id }) },
        ),
      ]);
      expect(unverRetry.status).toBe(422);
      expect(unverAbandon.status).toBe(422);
      // UNVERIFIED quarantine reservation MUST STILL BE ACTIVE!
      const stillQuarantined = await prisma.listingReservation.count({
        where: {
          workspaceId: actorA.workspaceId,
          executionId: exec2Id,
          reason: "UNVERIFIED_QUARANTINE",
          releasedAt: null,
        },
      });
      expect(stillQuarantined).toBe(1);

      // 5. Valid abandon on eligible FAILED releases reservation (`ABANDONED`) and sets retryDisabledAt
      await prisma.execution.update({
        where: { id: exec2Id },
        data: { status: "FAILED", attempts: 2, canRetry: true, retryDisabledAt: null },
      });
      await prisma.listingReservation.updateMany({
        where: { workspaceId: actorA.workspaceId, executionId: exec2Id, releasedAt: null },
        data: { reason: "FAILED_RETRYABLE" },
      });
      const abandonOkRes = await h.postAbandon(
        new Request(`${ORIGIN}/api/executions/${exec2Id}/abandon`, {
          method: "POST",
          headers: makeHeaders(SESSION_TOKEN_A, true, "abandon-key-1"),
          body: JSON.stringify({ expectedAttempts: 2 }),
        }),
        { params: Promise.resolve({ id: exec2Id }) },
      );
      expect(abandonOkRes.status).toBe(200);
      expect(abandonExecutionResponseDtoSchema.parse(await abandonOkRes.json()).canRetry).toBe(
        false,
      );
      expect(
        await prisma.listingReservation.count({
          where: { workspaceId: actorA.workspaceId, executionId: exec2Id, releasedAt: null },
        }),
      ).toBe(0);
    });

    it("Phase E (PHE-A04, PHE-A06, PHE-A08): rejects approval/retry on ARCHIVED product or missing GET_PRICE, and returns consistent 410 EXPIRED on repeat retries past executeBy", async () => {
      const h = createHandlers();
      const { proposalId } = await createTwoItemProposal(h);

      // 1. PHE-A04: Archive product A1 -> getProposalDetail marks canApprove=false & approveProposal rejects 422 STALE_DATA
      await prisma.product.update({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: productA1Id } },
        data: { status: "ARCHIVED" },
      });

      const detailArchivedRes = await h.getProposalDetail(
        new Request(`${ORIGIN}/api/proposals/${proposalId}`, {
          headers: makeHeaders(SESSION_TOKEN_A),
        }),
        { params: Promise.resolve({ id: proposalId }) },
      );
      expect(detailArchivedRes.status).toBe(200);
      const detailArchived = proposalDetailResponseDtoSchema.parse(await detailArchivedRes.json());
      expect(detailArchived.items.every((i) => i.canApprove === false)).toBe(true);
      expect(detailArchived.items[0]?.staleReasons).toContain("product_not_active");

      const approveArchivedRes = await h.postApprove(
        new Request(`${ORIGIN}/api/proposals/${proposalId}/approve`, {
          method: "POST",
          headers: makeHeaders(SESSION_TOKEN_A, true),
          body: JSON.stringify({ version: 1, selectedListingIds: [listingA1Id] }),
        }),
        { params: Promise.resolve({ id: proposalId }) },
      );
      expect(approveArchivedRes.status).toBe(422);
      expect((await approveArchivedRes.json()).code).toBe("STALE_DATA");

      // Restore product A1 ACTIVE, then test PHE-A08: strip GET_PRICE -> 422 CAPABILITY_UNAVAILABLE
      await prisma.product.update({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: productA1Id } },
        data: { status: "ACTIVE" },
      });
      const listing1 = await prisma.marketplaceListing.findUniqueOrThrow({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: listingA1Id } },
      });
      const origConn = await prisma.marketplaceConnection.findUniqueOrThrow({
        where: {
          workspaceId_id: { workspaceId: actorA.workspaceId, id: listing1.connectionId },
        },
      });
      await prisma.marketplaceConnection.update({
        where: {
          workspaceId_id: { workspaceId: actorA.workspaceId, id: listing1.connectionId },
        },
        data: { capabilities: ["LIST_PRODUCTS", "UPDATE_PRICE"] },
      });

      const approveNoGetRes = await h.postApprove(
        new Request(`${ORIGIN}/api/proposals/${proposalId}/approve`, {
          method: "POST",
          headers: makeHeaders(SESSION_TOKEN_A, true),
          body: JSON.stringify({ version: 1, selectedListingIds: [listingA1Id] }),
        }),
        { params: Promise.resolve({ id: proposalId }) },
      );
      expect(approveNoGetRes.status).toBe(422);
      expect((await approveNoGetRes.json()).code).toBe("CAPABILITY_UNAVAILABLE");

      // Restore capability & approve listingA1Id
      await prisma.marketplaceConnection.update({
        where: {
          workspaceId_id: { workspaceId: actorA.workspaceId, id: listing1.connectionId },
        },
        data: { capabilities: origConn.capabilities as string[] },
      });
      const approveOkRes = await h.postApprove(
        new Request(`${ORIGIN}/api/proposals/${proposalId}/approve`, {
          method: "POST",
          headers: makeHeaders(SESSION_TOKEN_A, true),
          body: JSON.stringify({ version: 1, selectedListingIds: [listingA1Id] }),
        }),
        { params: Promise.resolve({ id: proposalId }) },
      );
      expect(approveOkRes.status).toBe(200);
      const approveDto = approveProposalResponseDtoSchema.parse(await approveOkRes.json());
      const execId = approveDto.executions[0]!.executionId;

      // Transition execution to retryable FAILED
      await prisma.execution.update({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: execId } },
        data: { status: "FAILED", attempts: 1, canRetry: true },
      });
      await prisma.listingReservation.updateMany({
        where: { workspaceId: actorA.workspaceId, executionId: execId, releasedAt: null },
        data: { reason: "FAILED_RETRYABLE" },
      });

      // PHE-A04 on retry: ARCHIVED product rejects retry with 422 STALE_DATA
      await prisma.product.update({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: productA1Id } },
        data: { status: "ARCHIVED" },
      });
      const retryArchivedRes = await h.postRetry(
        new Request(`${ORIGIN}/api/executions/${execId}/retry`, {
          method: "POST",
          headers: makeHeaders(SESSION_TOKEN_A, true),
          body: JSON.stringify({ expectedAttempts: 1 }),
        }),
        { params: Promise.resolve({ id: execId }) },
      );
      expect(retryArchivedRes.status).toBe(422);
      expect((await retryArchivedRes.json()).code).toBe("STALE_DATA");

      // Restore product ACTIVE & advance clock past executeBy (+16m) -> BOTH 1st and 2nd retry MUST return 410 EXPIRED (PHE-A06)
      await prisma.product.update({
        where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: productA1Id } },
        data: { status: "ACTIVE" },
      });
      currentNow = new Date(currentNow.getTime() + 16 * 60_000);

      const firstExpiredRetry = await h.postRetry(
        new Request(`${ORIGIN}/api/executions/${execId}/retry`, {
          method: "POST",
          headers: makeHeaders(SESSION_TOKEN_A, true),
          body: JSON.stringify({ expectedAttempts: 1 }),
        }),
        { params: Promise.resolve({ id: execId }) },
      );
      expect(firstExpiredRetry.status).toBe(410);
      expect((await firstExpiredRetry.json()).code).toBe("EXPIRED");

      const secondExpiredRetry = await h.postRetry(
        new Request(`${ORIGIN}/api/executions/${execId}/retry`, {
          method: "POST",
          headers: makeHeaders(SESSION_TOKEN_A, true),
          body: JSON.stringify({ expectedAttempts: 1 }),
        }),
        { params: Promise.resolve({ id: execId }) },
      );
      expect(secondExpiredRetry.status).toBe(410);
      expect((await secondExpiredRetry.json()).code).toBe("EXPIRED");
    });
  },
);
