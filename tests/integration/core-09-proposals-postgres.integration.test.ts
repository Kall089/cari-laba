import { randomUUID } from "node:crypto";

import {
  createPrismaClient,
  PrismaAuditLogRepository,
  PrismaCatalogRepository,
  PrismaPriceRecommendationRepository,
  PrismaProductCostRepository,
  PrismaProposalLifecycleRepository,
  PrismaUnitOfWork,
} from "@carilaba/db";
import {
  AppError,
  listAgentRunEventsResponseDtoSchema,
  listProposalsResponseDtoSchema,
  proposalDetailResponseDtoSchema,
  rejectProposalResponseDtoSchema,
  reviseProposalResponseDtoSchema,
  summaryResponseDtoSchema,
  type ActorContext,
} from "@carilaba/domain";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createAgentRunEventsGetHandler } from "@/app/api/agent/runs/[id]/events/handler";
import { createAgentRunsPostHandler } from "@/app/api/agent/runs/handler";
import { createProposalDetailGetHandler } from "@/app/api/proposals/[id]/handler";
import { createProposalRejectPostHandler } from "@/app/api/proposals/[id]/reject/handler";
import { createProposalRevisePostHandler } from "@/app/api/proposals/[id]/revise/handler";
import { createProposalsGetHandler } from "@/app/api/proposals/handler";
import { createSummaryGetHandler } from "@/app/api/summary/handler";
import { createAgentDependencies } from "@/lib/agent/agent-dependencies";
import { DeferredAgentRunScheduler } from "@/lib/agent/scheduler";
import type { AuthRequestDependencies } from "@/lib/auth/actor-resolver";
import type { AuthService, ResolvedSessionResult } from "@/lib/auth/auth-service";
import { SESSION_COOKIE_NAME } from "@/lib/auth/session-cookie";
import { CatalogService } from "@/lib/catalog/catalog-service";
import type { FullCatalogRouteDependencies } from "@/lib/catalog/dependencies";
import { ProductCostService } from "@/lib/catalog/product-cost-service";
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

describe.skipIf(!RUN_PG_TESTS)("CORE-09 Proposals & Summary Live PostgreSQL 16 Integration", () => {
  let prisma: ReturnType<typeof createPrismaClient>;
  let currentNow: Date;
  let actorA: ActorContext;
  let actorB: ActorContext;
  let listingKopiAId: string;
  let listingKopiBId: string;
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

    const wsA = memberA.workspace;
    const wsB = memberB.workspace;

    actorA = {
      userId: memberA.userId,
      userEmail: memberA.user.email,
      workspaceId: wsA.id,
      workspaceName: wsA.name,
      isDemoWorkspace: wsA.isDemo,
      resetEpoch: wsA.resetEpoch,
      resetState: wsA.resetState,
      sessionId: randomUUID(),
      role: "OWNER",
      geminiConsentAt: null,
      geminiConsentRevokedAt: null,
      geminiConsentPolicyVersion: null,
    };

    actorB = {
      userId: memberB.userId,
      userEmail: memberB.user.email,
      workspaceId: wsB.id,
      workspaceName: wsB.name,
      isDemoWorkspace: wsB.isDemo,
      resetEpoch: wsB.resetEpoch,
      resetState: wsB.resetState,
      sessionId: randomUUID(),
      role: "OWNER",
      geminiConsentAt: null,
      geminiConsentRevokedAt: null,
      geminiConsentPolicyVersion: null,
    };

    listingKopiAId = seededCatalog.listingA1Id;
    listingKopiBId = seededCatalog.listingA2Id;

    // Give both seeded Kopi listings monthly sales stats so monthlyDelta is deterministic
    await prisma.listingSalesStat.createMany({
      data: [
        {
          workspaceId: wsA.id,
          listingId: listingKopiAId,
          periodStart: new Date("2026-11-01T00:00:00.000Z"),
          periodEnd: new Date("2026-11-30T00:00:00.000Z"),
          periodType: "MONTH",
          units: "30.000",
          source: "SIMULATOR_FIXTURE",
          sourceReference: "core09-test",
          observedAt: currentNow,
        },
        {
          workspaceId: wsA.id,
          listingId: listingKopiBId,
          periodStart: new Date("2026-11-01T00:00:00.000Z"),
          periodEnd: new Date("2026-11-30T00:00:00.000Z"),
          periodType: "MONTH",
          units: "20.000",
          source: "SIMULATOR_FIXTURE",
          sourceReference: "core09-test",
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
    const scheduler = new DeferredAgentRunScheduler();
    const agentDeps = createAgentDependencies({
      prisma,
      auth: authDeps,
      catalogDeps,
      scheduler,
      // Explicitly omit proposalCreationPort so default CORE-09 wiring is exercised end-to-end!
      now: () => currentNow,
    });

    return {
      proposalDeps,
      scheduler,
      postAgentRun: createAgentRunsPostHandler(() => agentDeps),
      getAgentEvents: createAgentRunEventsGetHandler(() => agentDeps),
      getProposals: createProposalsGetHandler(() => proposalDeps),
      getProposalDetail: createProposalDetailGetHandler(() => proposalDeps),
      postReject: createProposalRejectPostHandler(() => proposalDeps),
      postRevise: createProposalRevisePostHandler(() => proposalDeps),
      getSummary: createSummaryGetHandler(() => proposalDeps),
    };
  }

  async function runFixedProposeWorkflow(
    h: ReturnType<typeof createHandlers>,
    listingIds: readonly string[],
    targetMargin = "0.15",
  ): Promise<{ runId: string; proposalId: string }> {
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
            listingIds: [...listingIds],
            pricing: { mode: "TARGET_MARGIN", targetMargin },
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
    expect(evRes.status).toBe(200);
    const evBody = listAgentRunEventsResponseDtoSchema.parse(await evRes.json());
    expect(evBody.status).toBe("COMPLETED");
    const proposalRefEvent = evBody.events.find((e) => e.type === "proposal_ref");
    expect(proposalRefEvent).toBeDefined();
    const proposalId = (proposalRefEvent!.payload as { proposalId: string }).proposalId;
    return { runId, proposalId };
  }

  it("wires CORE-07 FIXED PROPOSE -> real persisted Proposal v1, reservations, CF05 atomic revise rollback, and D01 valid revise", async () => {
    const h = createHandlers();
    const { runId, proposalId: v1Id } = await runFixedProposeWorkflow(h, [
      listingKopiAId,
      listingKopiBId,
    ]);

    // 1. GET /api/proposals & GET /api/proposals/:id return persisted v1
    const listRes = await h.getProposals(
      new Request(`${ORIGIN}/api/proposals?status=PENDING`, {
        headers: makeHeaders(SESSION_TOKEN_A),
      }),
    );
    expect(listRes.status).toBe(200);
    const listDto = listProposalsResponseDtoSchema.parse(await listRes.json());
    expect(listDto.items.some((p) => p.id === v1Id && p.version === 1)).toBe(true);

    const detailV1Res = await h.getProposalDetail(
      new Request(`${ORIGIN}/api/proposals/${v1Id}`, { headers: makeHeaders(SESSION_TOKEN_A) }),
      { params: Promise.resolve({ id: v1Id }) },
    );
    expect(detailV1Res.status).toBe(200);
    const detailV1 = proposalDetailResponseDtoSchema.parse(await detailV1Res.json());
    expect(detailV1.proposal.status).toBe("PENDING");
    expect(detailV1.items).toHaveLength(2);
    expect(detailV1.items.every((i) => i.canApprove && !i.stale)).toBe(true);

    // Cross-tenant 404 check
    const crossTenantDetail = await h.getProposalDetail(
      new Request(`${ORIGIN}/api/proposals/${v1Id}`, { headers: makeHeaders(SESSION_TOKEN_B) }),
      { params: Promise.resolve({ id: v1Id }) },
    );
    expect(crossTenantDetail.status).toBe(404);

    // 2. CF05: Multi-listing revise where item 1 is valid and item 2 exceeds +30% -> 100% rollback
    const recCountBefore = await prisma.priceRecommendation.count({
      where: { workspaceId: actorA.workspaceId },
    });
    const proposalCountBefore = await prisma.proposal.count({
      where: { workspaceId: actorA.workspaceId },
    });

    const badReviseRes = await h.postRevise(
      new Request(`${ORIGIN}/api/proposals/${v1Id}/revise`, {
        method: "POST",
        headers: makeHeaders(SESSION_TOKEN_A, true),
        body: JSON.stringify({
          version: 1,
          changes: [
            { listingId: listingKopiAId, price: "112500" },
            { listingId: listingKopiBId, price: "250000" }, // > +30% bound!
          ],
        }),
      }),
      { params: Promise.resolve({ id: v1Id }) },
    );
    expect(badReviseRes.status).toBe(422);
    const badReviseBody = await badReviseRes.json();
    expect(badReviseBody.code).toBe("PRICE_BOUND");

    // Verify 0 partial writes committed and v1 stays PENDING with active reservations
    expect(
      await prisma.priceRecommendation.count({ where: { workspaceId: actorA.workspaceId } }),
    ).toBe(recCountBefore);
    expect(await prisma.proposal.count({ where: { workspaceId: actorA.workspaceId } })).toBe(
      proposalCountBefore,
    );
    const v1AfterFail = await prisma.proposal.findUniqueOrThrow({ where: { id: v1Id } });
    expect(v1AfterFail.status).toBe("PENDING");
    const activeResAfterFail = await prisma.listingReservation.count({
      where: { workspaceId: actorA.workspaceId, proposalId: v1Id, releasedAt: null },
    });
    expect(activeResAfterFail).toBe(2);

    // 3. D01: Valid revise on 1 of 2 items (with non-1000 explicit Rupiah price) + Idempotency-Key
    currentNow = new Date(currentNow.getTime() + 2 * 60_000);
    const validReviseRes = await h.postRevise(
      new Request(`${ORIGIN}/api/proposals/${v1Id}/revise`, {
        method: "POST",
        headers: makeHeaders(SESSION_TOKEN_A, true, "revise-key-001"),
        body: JSON.stringify({
          version: 1,
          changes: [{ listingId: listingKopiAId, price: "112500" }],
        }),
      }),
      { params: Promise.resolve({ id: v1Id }) },
    );
    expect(validReviseRes.status).toBe(200);
    const v2Dto = reviseProposalResponseDtoSchema.parse(await validReviseRes.json());
    expect(v2Dto.oldProposalId).toBe(v1Id);
    expect(v2Dto.version).toBe(2);
    expect(v2Dto.items).toHaveLength(2);
    expect(v2Dto.items.find((i) => i.listingId === listingKopiAId)?.targetPrice).toBe("112500");

    // Verify DB state: v1 SUPERSEDED + reservations released, v2 PENDING + reservations active
    const v1AfterOk = await prisma.proposal.findUniqueOrThrow({ where: { id: v1Id } });
    expect(v1AfterOk.status).toBe("SUPERSEDED");
    expect(
      await prisma.listingReservation.count({
        where: { workspaceId: actorA.workspaceId, proposalId: v1Id, releasedAt: null },
      }),
    ).toBe(0);
    expect(
      await prisma.listingReservation.count({
        where: {
          workspaceId: actorA.workspaceId,
          proposalId: v2Dto.newProposalId,
          releasedAt: null,
        },
      }),
    ).toBe(2);

    // Idempotency replay returns identical response without creating v3
    const replayReviseRes = await h.postRevise(
      new Request(`${ORIGIN}/api/proposals/${v1Id}/revise`, {
        method: "POST",
        headers: makeHeaders(SESSION_TOKEN_A, true, "revise-key-001"),
        body: JSON.stringify({
          version: 1,
          changes: [{ listingId: listingKopiAId, price: "112500" }],
        }),
      }),
      { params: Promise.resolve({ id: v1Id }) },
    );
    expect(replayReviseRes.status).toBe(200);
    expect(await replayReviseRes.json()).toEqual(v2Dto);

    // Summary ?runId preserves initial potensiAwal and reflects v2 potensi without double-count!
    const sumRes = await h.getSummary(
      new Request(`${ORIGIN}/api/summary?runId=${runId}`, {
        headers: makeHeaders(SESSION_TOKEN_A),
      }),
    );
    expect(sumRes.status).toBe(200);
    const sumDto = summaryResponseDtoSchema.parse(await sumRes.json());
    expect(sumDto.potensiAwal).toBe(detailV1.summary.potentialMonthlyDelta);
    expect(sumDto.potensi).toBe(v2Dto.summary.potentialMonthlyDelta);
    expect(sumDto.disetujui).toBe("0");
    expect(sumDto.terbukti).toBe("0");
  });

  it("enforces R05 competing proposal supersede (releasing all non-overlapping reservations) vs 409 LISTING_BUSY on execution reservation", async () => {
    const h = createHandlers();

    // Create Proposal 1 covering BOTH Kopi A & Kopi B
    const { proposalId: p1Id } = await runFixedProposeWorkflow(h, [listingKopiAId, listingKopiBId]);

    // Create Proposal 2 overlapping ONLY Kopi A -> must supersede Proposal 1 AND release Kopi B reservation too!
    const { proposalId: p2Id } = await runFixedProposeWorkflow(h, [listingKopiAId], "0.18");
    expect(p2Id).not.toBe(p1Id);

    const p1Row = await prisma.proposal.findUniqueOrThrow({ where: { id: p1Id } });
    expect(p1Row.status).toBe("SUPERSEDED");
    // Kopi B must NOT have an orphaned reservation from p1!
    expect(
      await prisma.listingReservation.count({
        where: { workspaceId: actorA.workspaceId, listingId: listingKopiBId, releasedAt: null },
      }),
    ).toBe(0);
    expect(
      await prisma.listingReservation.count({
        where: { workspaceId: actorA.workspaceId, proposalId: p2Id, releasedAt: null },
      }),
    ).toBe(1);

    // Now simulate an active EXECUTION reservation on Kopi B (e.g. UNVERIFIED_QUARANTINE)
    const fakeRec = await prisma.priceRecommendation.findFirstOrThrow({
      where: { workspaceId: actorA.workspaceId, listingId: listingKopiBId },
    });
    const approvedProposal = await prisma.proposal.create({
      data: {
        workspaceId: actorA.workspaceId,
        proposalGroupId: randomUUID(),
        version: 1,
        status: "APPROVED",
        source: "FORM",
        createdBy: actorA.userId,
        expiresAt: new Date(currentNow.getTime() + 15 * 60_000),
        resetEpoch: actorA.resetEpoch,
        createdAt: currentNow,
        updatedAt: currentNow,
      },
    });
    const pi = await prisma.proposalItem.create({
      data: {
        workspaceId: actorA.workspaceId,
        proposalId: approvedProposal.id,
        recommendationId: (
          await prisma.priceRecommendation.create({
            data: {
              workspaceId: actorA.workspaceId,
              listingId: listingKopiBId,
              productId: fakeRec.productId,
              mode: "EXPLICIT_PRICE",
              explicitPrice: 105_000n,
              expectedPrice: fakeRec.expectedPrice,
              targetPrice: 105_000n,
              feeRate: fakeRec.feeRate,
              unitCost: fakeRec.unitCost,
              currentContribution: fakeRec.currentContribution,
              targetContribution: fakeRec.targetContribution,
              currentMargin: fakeRec.currentMargin,
              targetMargin: fakeRec.targetMargin,
              costVersion: fakeRec.costVersion,
              snapshotVersion: fakeRec.snapshotVersion,
              costCompleteness: fakeRec.costCompleteness,
              currencyCode: "IDR",
              status: "READY",
            },
          })
        ).id,
        listingId: listingKopiBId,
        expectedPrice: fakeRec.expectedPrice,
        targetPrice: 105_000n,
        costVersion: fakeRec.costVersion,
        snapshotVersion: fakeRec.snapshotVersion,
        effectiveFeeRate: fakeRec.feeRate,
      },
    });
    const approval = await prisma.approval.create({
      data: {
        workspaceId: actorA.workspaceId,
        proposalId: approvedProposal.id,
        proposalVersion: 1,
        actorId: actorA.userId,
        decision: "APPROVED",
        selectedItemsHash: "hash-test",
      },
    });
    const approvalItem = await prisma.approvalItem.create({
      data: {
        workspaceId: actorA.workspaceId,
        approvalId: approval.id,
        proposalId: approvedProposal.id,
        proposalItemId: pi.id,
        listingId: listingKopiBId,
      },
    });
    const exec = await prisma.execution.create({
      data: {
        workspaceId: actorA.workspaceId,
        proposalId: approvedProposal.id,
        proposalItemId: pi.id,
        approvalId: approval.id,
        approvalItemId: approvalItem.id,
        listingId: listingKopiBId,
        status: "UNVERIFIED",
        attempts: 1,
        canRetry: false,
        executeBy: new Date(currentNow.getTime() + 15 * 60_000),
        expectedPrice: fakeRec.expectedPrice,
        targetPrice: 105_000n,
        resetEpoch: actorA.resetEpoch,
      },
    });
    // Pre-generate valid READY recommendations BEFORE Kopi B enters UNVERIFIED_QUARANTINE
    // (simulates TOCTOU race between recommendation generation and proposal creation)
    const preQuarantineRecs = await catalogDeps.recommendationService.generateRecommendations(
      actorA,
      {
        listingIds: [listingKopiAId, listingKopiBId],
        pricing: { mode: "TARGET_MARGIN", targetMargin: "0.16" },
        provenance: { source: "OWNER_FORM" },
      },
      { correlationId: randomUUID() },
    );
    const readyIds = preQuarantineRecs.items
      .filter((i): i is Extract<typeof i, { outcome: "READY" }> => i.outcome === "READY")
      .map((i) => i.recommendation.id);
    expect(readyIds).toHaveLength(2);

    await prisma.listingReservation.create({
      data: {
        workspaceId: actorA.workspaceId,
        listingId: listingKopiBId,
        holderType: "EXECUTION",
        executionId: exec.id,
        reason: "UNVERIFIED_QUARANTINE",
        resetEpoch: actorA.resetEpoch,
      },
    });

    // Layer 1 (Phase C PHC-01): Generating fresh recommendations AFTER Kopi B is quarantined
    // rejects Kopi B immediately with 409 LISTING_BUSY
    const postQuarantineRecs = await catalogDeps.recommendationService.generateRecommendations(
      actorA,
      {
        listingIds: [listingKopiAId, listingKopiBId],
        pricing: { mode: "TARGET_MARGIN", targetMargin: "0.17" },
        provenance: { source: "OWNER_FORM" },
      },
      { correlationId: randomUUID() },
    );
    const kopiBPostItem = postQuarantineRecs.items.find((i) => i.listingId === listingKopiBId);
    expect(kopiBPostItem?.outcome).toBe("REJECTED");
    if (kopiBPostItem?.outcome === "REJECTED") {
      expect(kopiBPostItem.errorCode).toBe("LISTING_BUSY");
      expect(kopiBPostItem.details[0]?.issue).toBe("listing_execution_reserved");
    }

    // Layer 2 (TOCTOU defense): Attempting to create a new proposal from pre-quarantine READY recs
    // including Kopi B MUST STILL fail closed with 409 LISTING_BUSY and must NOT supersede p2 on Kopi A!
    const repo = new PrismaProposalLifecycleRepository(prisma);
    const uow = new PrismaUnitOfWork(prisma);
    await expect(
      uow.runInTransaction((tx) =>
        repo.createProposalFromRecommendations(
          {
            workspaceId: actorA.workspaceId,
            actorId: actorA.userId,
            expectedResetEpoch: actorA.resetEpoch,
            agentRunId: null,
            source: "FORM",
            recommendationIds: readyIds,
            correlationId: randomUUID(),
            now: currentNow,
          },
          tx,
        ),
      ),
    ).rejects.toMatchObject({ code: "LISTING_BUSY", statusCode: 409 });

    // p2 on Kopi A remains untouched & PENDING!
    const p2AfterBusy = await prisma.proposal.findUniqueOrThrow({ where: { id: p2Id } });
    expect(p2AfterBusy.status).toBe("PENDING");
  });

  it("enforces D02 reject + idempotency + lazy 410 EXPIRED reservation release and CF08 summary transitions", async () => {
    const h = createHandlers();

    // 1. Create Proposal A and REJECT it (D02)
    const { runId: run1Id, proposalId: p1Id } = await runFixedProposeWorkflow(h, [listingKopiAId]);
    const rejectRes = await h.postReject(
      new Request(`${ORIGIN}/api/proposals/${p1Id}/reject`, {
        method: "POST",
        headers: makeHeaders(SESSION_TOKEN_A, true, "reject-key-001"),
        body: JSON.stringify({ version: 1 }),
      }),
      { params: Promise.resolve({ id: p1Id }) },
    );
    expect(rejectRes.status).toBe(200);
    const rejectDto = rejectProposalResponseDtoSchema.parse(await rejectRes.json());
    expect(rejectDto.status).toBe("REJECTED");

    // Reservation released immediately on REJECTED
    expect(
      await prisma.listingReservation.count({
        where: { workspaceId: actorA.workspaceId, proposalId: p1Id, releasedAt: null },
      }),
    ).toBe(0);

    // Idempotent replay succeeds; non-idempotent repeat fails 409 VERSION_CONFLICT
    const replayReject = await h.postReject(
      new Request(`${ORIGIN}/api/proposals/${p1Id}/reject`, {
        method: "POST",
        headers: makeHeaders(SESSION_TOKEN_A, true, "reject-key-001"),
        body: JSON.stringify({ version: 1 }),
      }),
      { params: Promise.resolve({ id: p1Id }) },
    );
    expect(replayReject.status).toBe(200);

    const repeatReject = await h.postReject(
      new Request(`${ORIGIN}/api/proposals/${p1Id}/reject`, {
        method: "POST",
        headers: makeHeaders(SESSION_TOKEN_A, true),
        body: JSON.stringify({ version: 1 }),
      }),
      { params: Promise.resolve({ id: p1Id }) },
    );
    expect(repeatReject.status).toBe(409);

    // CF08: Rejected run preserves potensiAwal > 0, while potensi = "0"
    const run1SummaryRes = await h.getSummary(
      new Request(`${ORIGIN}/api/summary?runId=${run1Id}`, {
        headers: makeHeaders(SESSION_TOKEN_A),
      }),
    );
    const run1Summary = summaryResponseDtoSchema.parse(await run1SummaryRes.json());
    expect(BigInt(run1Summary.potensiAwal ?? "0") > 0n).toBe(true);
    expect(run1Summary.potensi).toBe("0");
    expect(run1Summary.disetujui).toBe("0");
    expect(run1Summary.terbukti).toBe("0");

    // 2. Create Proposal B and advance clock +16 minutes -> lazy EXPIRED on list, detail, reject & revise!
    const { proposalId: p2Id } = await runFixedProposeWorkflow(h, [listingKopiBId]);
    currentNow = new Date(currentNow.getTime() + 16 * 60_000);

    // GET /api/proposals?status=PENDING excludes expired; ?status=EXPIRED includes it
    const pendingList = listProposalsResponseDtoSchema.parse(
      await (
        await h.getProposals(
          new Request(`${ORIGIN}/api/proposals?status=PENDING`, {
            headers: makeHeaders(SESSION_TOKEN_A),
          }),
        )
      ).json(),
    );
    expect(pendingList.items.some((i) => i.id === p2Id)).toBe(false);

    const expiredList = listProposalsResponseDtoSchema.parse(
      await (
        await h.getProposals(
          new Request(`${ORIGIN}/api/proposals?status=EXPIRED`, {
            headers: makeHeaders(SESSION_TOKEN_A),
          }),
        )
      ).json(),
    );
    expect(expiredList.items.some((i) => i.id === p2Id && i.status === "EXPIRED")).toBe(true);

    // POST /api/proposals/:id/revise returns 410 EXPIRED AND commits EXPIRED + releases reservation!
    const expReviseRes = await h.postRevise(
      new Request(`${ORIGIN}/api/proposals/${p2Id}/revise`, {
        method: "POST",
        headers: makeHeaders(SESSION_TOKEN_A, true),
        body: JSON.stringify({
          version: 1,
          changes: [{ listingId: listingKopiBId, price: "112500" }],
        }),
      }),
      { params: Promise.resolve({ id: p2Id }) },
    );
    expect(expReviseRes.status).toBe(410);
    const p2Row = await prisma.proposal.findUniqueOrThrow({ where: { id: p2Id } });
    expect(p2Row.status).toBe("EXPIRED");
    expect(
      await prisma.listingReservation.count({
        where: { workspaceId: actorA.workspaceId, proposalId: p2Id, releasedAt: null },
      }),
    ).toBe(0);

    // 3. Workspace Beranda GET /api/summary returns operational counters & honest freshness
    const wsSummaryRes = await h.getSummary(
      new Request(`${ORIGIN}/api/summary`, { headers: makeHeaders(SESSION_TOKEN_A) }),
    );
    expect(wsSummaryRes.status).toBe(200);
    const wsSummary = summaryResponseDtoSchema.parse(await wsSummaryRes.json());
    expect(wsSummary.runId).toBeNull();
    expect(wsSummary.pendingProposalCount).toBe(0);
    expect(wsSummary.incompleteCostCount).toBeGreaterThanOrEqual(1); // Seeded Madu has incomplete cost
    expect(wsSummary.potensi).toBe("0");
  });

  it("Phase B (REV-09 + OBS-05): enforces exact unrounded < 10% boundary in GET /api/summary lowMarginListingCount and skips corrupted non-IDR cost rows safely", async () => {
    const h = createHandlers();

    // Isolate Workspace A active listings by archiving seeded products first
    await prisma.product.updateMany({
      where: { workspaceId: actorA.workspaceId },
      data: { status: "ARCHIVED" },
    });

    const conn = await prisma.marketplaceConnection.findFirstOrThrow({
      where: { workspaceId: actorA.workspaceId, status: "CONNECTED" },
    });
    await prisma.marketplaceConnection.update({
      where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: conn.id } },
      data: { feeRate: "0.000000" },
    });

    const createBoundaryProduct = async (input: {
      name: string;
      price: bigint;
      cogs: bigint;
      currencyCode?: string;
    }) => {
      const product = await prisma.product.create({
        data: {
          workspaceId: actorA.workspaceId,
          name: input.name,
          unit: "pcs",
          status: "ACTIVE",
        },
      });
      await prisma.productCost.create({
        data: {
          workspaceId: actorA.workspaceId,
          productId: product.id,
          version: 1,
          cogs: input.cogs,
          completeness: "COMPLETE",
          source: { cogs: "OWNER_INPUT" },
          assumptions: {},
          currencyCode: input.currencyCode ?? "IDR",
          createdBy: actorA.userId,
        },
      });
      await prisma.marketplaceListing.create({
        data: {
          workspaceId: actorA.workspaceId,
          connectionId: conn.id,
          productId: product.id,
          externalListingId: `ext-${randomUUID()}`,
          title: input.name,
          price: input.price,
          currencyCode: "IDR",
          status: "ACTIVE",
          freshness: "FRESH",
          version: 1,
        },
      });
    };

    // 1) Exact 9.9999666...% (rounds to 0.100000 in NUMERIC(9,6) but strictly < 10%) -> MUST COUNT
    await createBoundaryProduct({
      name: "Strictly Below 10%",
      price: 3_000_000n,
      cogs: 2_700_001n,
    });
    // 2) Exact 10.000000% -> MUST NOT COUNT (ADR-010 strict < 10%)
    await createBoundaryProduct({
      name: "Exact 10%",
      price: 100_000n,
      cogs: 90_000n,
    });
    // 3) Exact 10.0000333...% (rounds to 0.100000 in NUMERIC(9,6) and > 10%) -> MUST NOT COUNT
    await createBoundaryProduct({
      name: "Strictly Above 10%",
      price: 3_000_000n,
      cogs: 2_699_999n,
    });
    // 4) Corrupted non-IDR cost row -> MUST NOT 500 GET /api/summary (OBS-05)
    await createBoundaryProduct({
      name: "Corrupt USD Cost",
      price: 100_000n,
      cogs: 95_000n,
      currencyCode: "USD",
    });

    const summaryRes = await h.getSummary(
      new Request(`${ORIGIN}/api/summary`, { headers: makeHeaders(SESSION_TOKEN_A) }),
    );
    expect(summaryRes.status).toBe(200);
    const summary = summaryResponseDtoSchema.parse(await summaryRes.json());
    expect(summary.lowMarginListingCount).toBe(1);
  });

  it("Phase C (PHC-08 + PHC-05): fences RECOMMEND-only ?runId by inputProvenance.resetEpoch (404 after reset) and keeps initial vs latest recs distinct for potensiAwal vs potensi", async () => {
    const h = createHandlers();

    const listing = await prisma.marketplaceListing.findFirstOrThrow({
      where: { workspaceId: actorA.workspaceId, status: "ACTIVE" },
    });
    const cost = await prisma.productCost.findFirstOrThrow({
      where: { workspaceId: actorA.workspaceId, productId: listing.productId },
      orderBy: { version: "desc" },
    });

    // Create a RECOMMEND-only agent run whose sanitizedContext is empty {} (no resetEpoch key)
    const staleRun = await prisma.agentRun.create({
      data: {
        workspaceId: actorA.workspaceId,
        userId: actorA.userId,
        mode: "FIXED",
        status: "COMPLETED",
        userMessage: "Rekomendasikan harga target margin 15%",
        sanitizedContext: {},
        startedAt: currentNow,
        endedAt: currentNow,
      },
    });

    // Two sequential recommendations for the same listing in the same run (epoch 0)
    await prisma.priceRecommendation.create({
      data: {
        workspaceId: actorA.workspaceId,
        listingId: listing.id,
        productId: listing.productId,
        agentRunId: staleRun.id,
        mode: "TARGET_MARGIN",
        targetMarginPct: "0.150000",
        expectedPrice: 100_000n,
        targetPrice: 112_000n,
        feeRate: "0.190000",
        unitCost: 75_000n,
        currentContribution: 6_000n,
        targetContribution: 15_720n,
        currentMargin: "0.060000",
        targetMargin: "0.140357",
        monthlyUnits: "100.00",
        monthlyDelta: 972_000n,
        costVersion: cost.version,
        snapshotVersion: 1,
        costCompleteness: "COMPLETE",
        currencyCode: "IDR",
        assumptions: {},
        riskScenarios: [],
        inputProvenance: { source: "USER_MESSAGE", resetEpoch: "0" },
        status: "READY",
        createdAt: new Date("2026-12-21T10:00:00.000Z"),
      },
    });
    await prisma.priceRecommendation.create({
      data: {
        workspaceId: actorA.workspaceId,
        listingId: listing.id,
        productId: listing.productId,
        agentRunId: staleRun.id,
        mode: "EXPLICIT_PRICE",
        explicitPrice: 120_000n,
        expectedPrice: 100_000n,
        targetPrice: 120_000n,
        feeRate: "0.190000",
        unitCost: 75_000n,
        currentContribution: 6_000n,
        targetContribution: 22_200n,
        currentMargin: "0.060000",
        targetMargin: "0.185000",
        monthlyUnits: "100.00",
        monthlyDelta: 1_620_000n,
        costVersion: cost.version,
        snapshotVersion: 1,
        costCompleteness: "COMPLETE",
        currencyCode: "IDR",
        assumptions: {},
        riskScenarios: [],
        inputProvenance: { source: "USER_MESSAGE", resetEpoch: "0" },
        status: "READY",
        createdAt: new Date("2026-12-21T10:01:00.000Z"),
      },
    });

    // At resetEpoch 0: potensiAwal uses initial rec (972_000), potensi uses latest rec (1_620_000)
    const beforeResetRes = await h.getSummary(
      new Request(`${ORIGIN}/api/summary?runId=${staleRun.id}`, {
        headers: makeHeaders(SESSION_TOKEN_A),
      }),
    );
    expect(beforeResetRes.status).toBe(200);
    const beforeResetSummary = summaryResponseDtoSchema.parse(await beforeResetRes.json());
    expect(beforeResetSummary.potensiAwal).toBe("972000");
    expect(beforeResetSummary.potensi).toBe("1620000");
    expect(beforeResetSummary.disetujui).toBe("0");
    expect(beforeResetSummary.terbukti).toBe("0");

    // Advance workspace resetEpoch to 1 -> RECOMMEND-only run from epoch 0 MUST return 404 NOT_FOUND
    await prisma.workspace.update({
      where: { id: actorA.workspaceId },
      data: { resetEpoch: 1n },
    });
    // Reflect live session resolution reading the updated workspace.resetEpoch
    actorA = { ...actorA, resetEpoch: 1n };
    authDeps = makeAuthDeps(
      new Map([
        [SESSION_TOKEN_A, actorA],
        [SESSION_TOKEN_B, actorB],
      ]),
    );
    const hAfterReset = createHandlers();

    const afterResetRes = await hAfterReset.getSummary(
      new Request(`${ORIGIN}/api/summary?runId=${staleRun.id}`, {
        headers: makeHeaders(SESSION_TOKEN_A),
      }),
    );
    expect(afterResetRes.status).toBe(404);
  });

  it("Phase E (PHE-A01, PHE-A03, PHE-A08, PHE-A09): eliminates AB-BA deadlocks, enforces idempotency create() conflict, GET_PRICE capability, and resetEpoch provenance", async () => {
    const h = createHandlers();
    const repo = new PrismaProposalLifecycleRepository(prisma);
    const uow = new PrismaUnitOfWork(prisma);

    // 1. PHE-A01: Concurrent createProposalFromRecommendations superseding a 2-listing PENDING
    // proposal vs concurrent rejectProposal MUST NEVER throw PostgreSQL 40P01 deadlock!
    const { proposalId: pMultiId } = await runFixedProposeWorkflow(h, [
      listingKopiAId,
      listingKopiBId,
    ]);
    const recResult = await catalogDeps.recommendationService.generateRecommendations(
      actorA,
      {
        listingIds: [listingKopiAId],
        pricing: { mode: "TARGET_MARGIN", targetMargin: "0.17" },
        provenance: { source: "OWNER_FORM" },
      },
      { correlationId: randomUUID() },
    );
    const readyRecIds = recResult.items
      .filter(
        (item): item is Extract<typeof item, { outcome: "READY" }> => item.outcome === "READY",
      )
      .map((item) => item.recommendation.id);
    expect(readyRecIds).toHaveLength(1);

    const [createSettled, rejectSettled] = await Promise.allSettled([
      uow.runInTransaction((tx) =>
        repo.createProposalFromRecommendations(
          {
            workspaceId: actorA.workspaceId,
            actorId: actorA.userId,
            expectedResetEpoch: actorA.resetEpoch,
            agentRunId: null,
            source: "FORM",
            recommendationIds: readyRecIds,
            correlationId: randomUUID(),
            now: currentNow,
          },
          tx,
        ),
      ),
      h.postReject(
        new Request(`${ORIGIN}/api/proposals/${pMultiId}/reject`, {
          method: "POST",
          headers: makeHeaders(SESSION_TOKEN_A, true),
          body: JSON.stringify({ version: 1 }),
        }),
        { params: Promise.resolve({ id: pMultiId }) },
      ),
    ]);

    // Neither call may fail with 500 INTERNAL_ERROR / deadlock (40P01)
    if (createSettled.status === "rejected") {
      expect(createSettled.reason).toMatchObject({ statusCode: 409 });
    }
    expect(rejectSettled.status).toBe("fulfilled");
    if (rejectSettled.status === "fulfilled") {
      expect([200, 409]).toContain(rejectSettled.value.status);
    }

    // 2. PHE-A03: Reusing the same Idempotency-Key for a different proposal reject MUST return 409 IDEMPOTENCY_CONFLICT
    // and MUST NOT overwrite the original stored responseSnapshot!
    const { proposalId: pAId } = await runFixedProposeWorkflow(h, [listingKopiAId]);
    const { proposalId: pBId } = await runFixedProposeWorkflow(h, [listingKopiBId]);
    const sharedKey = `reject-collision-${randomUUID()}`;

    const [rejA, rejB] = await Promise.all([
      h.postReject(
        new Request(`${ORIGIN}/api/proposals/${pAId}/reject`, {
          method: "POST",
          headers: makeHeaders(SESSION_TOKEN_A, true, sharedKey),
          body: JSON.stringify({ version: 1 }),
        }),
        { params: Promise.resolve({ id: pAId }) },
      ),
      h.postReject(
        new Request(`${ORIGIN}/api/proposals/${pBId}/reject`, {
          method: "POST",
          headers: makeHeaders(SESSION_TOKEN_A, true, sharedKey),
          body: JSON.stringify({ version: 1 }),
        }),
        { params: Promise.resolve({ id: pBId }) },
      ),
    ]);
    const statuses = [rejA.status, rejB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const storedIdem = await prisma.idempotencyRecord.findUniqueOrThrow({
      where: {
        workspaceId_operation_idempotencyKey: {
          workspaceId: actorA.workspaceId,
          operation: "PROPOSAL_REJECT",
          idempotencyKey: sharedKey,
        },
      },
    });
    const winnerId = rejA.status === 200 ? pAId : pBId;
    expect(storedIdem.resourceId).toBe(winnerId);

    // 3. PHE-A08: Missing GET_PRICE capability blocks proposal creation & sets canApprove: false on detail
    const { proposalId: pCapId } = await runFixedProposeWorkflow(h, [listingKopiAId]);
    const kopiAListing = await prisma.marketplaceListing.findUniqueOrThrow({
      where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: listingKopiAId } },
    });
    const origConn = await prisma.marketplaceConnection.findUniqueOrThrow({
      where: {
        workspaceId_id: { workspaceId: actorA.workspaceId, id: kopiAListing.connectionId },
      },
    });
    await prisma.marketplaceConnection.update({
      where: {
        workspaceId_id: { workspaceId: actorA.workspaceId, id: kopiAListing.connectionId },
      },
      data: { capabilities: ["LIST_PRODUCTS", "UPDATE_PRICE"] },
    });

    const detailNoGetPriceRes = await h.getProposalDetail(
      new Request(`${ORIGIN}/api/proposals/${pCapId}`, {
        headers: makeHeaders(SESSION_TOKEN_A),
      }),
      { params: Promise.resolve({ id: pCapId }) },
    );
    expect(detailNoGetPriceRes.status).toBe(200);
    const detailNoGetPrice = proposalDetailResponseDtoSchema.parse(
      await detailNoGetPriceRes.json(),
    );
    expect(detailNoGetPrice.items[0]?.canApprove).toBe(false);
    expect(detailNoGetPrice.items[0]?.staleReasons).toContain("get_price_capability_unavailable");

    // Generate a READY rec first while capabilities are restored, then strip GET_PRICE to test creation fence
    await prisma.marketplaceConnection.update({
      where: {
        workspaceId_id: { workspaceId: actorA.workspaceId, id: kopiAListing.connectionId },
      },
      data: { capabilities: origConn.capabilities as string[] },
    });
    const freshRecRes = await catalogDeps.recommendationService.generateRecommendations(
      actorA,
      {
        listingIds: [listingKopiAId],
        pricing: { mode: "TARGET_MARGIN", targetMargin: "0.18" },
        provenance: { source: "OWNER_FORM" },
      },
      { correlationId: randomUUID() },
    );
    const freshRecId = freshRecRes.items
      .filter(
        (item): item is Extract<typeof item, { outcome: "READY" }> => item.outcome === "READY",
      )
      .map((item) => item.recommendation.id)[0]!;

    await prisma.marketplaceConnection.update({
      where: {
        workspaceId_id: { workspaceId: actorA.workspaceId, id: kopiAListing.connectionId },
      },
      data: { capabilities: ["LIST_PRODUCTS", "UPDATE_PRICE"] },
    });
    await expect(
      uow.runInTransaction((tx) =>
        repo.createProposalFromRecommendations(
          {
            workspaceId: actorA.workspaceId,
            actorId: actorA.userId,
            expectedResetEpoch: actorA.resetEpoch,
            agentRunId: null,
            source: "FORM",
            recommendationIds: [freshRecId],
            correlationId: randomUUID(),
            now: currentNow,
          },
          tx,
        ),
      ),
    ).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE", statusCode: 422 });

    // Restore capability & test PHE-A09: mismatched inputProvenance.resetEpoch -> 409 RESET_EPOCH_MISMATCH
    await prisma.marketplaceConnection.update({
      where: {
        workspaceId_id: { workspaceId: actorA.workspaceId, id: kopiAListing.connectionId },
      },
      data: { capabilities: origConn.capabilities as string[] },
    });
    await prisma.priceRecommendation.update({
      where: { workspaceId_id: { workspaceId: actorA.workspaceId, id: freshRecId } },
      data: { inputProvenance: { source: "OWNER_FORM", resetEpoch: "99" } },
    });
    await expect(
      uow.runInTransaction((tx) =>
        repo.createProposalFromRecommendations(
          {
            workspaceId: actorA.workspaceId,
            actorId: actorA.userId,
            expectedResetEpoch: actorA.resetEpoch,
            agentRunId: null,
            source: "FORM",
            recommendationIds: [freshRecId],
            correlationId: randomUUID(),
            now: currentNow,
          },
          tx,
        ),
      ),
    ).rejects.toMatchObject({ code: "RESET_EPOCH_MISMATCH", statusCode: 409 });
  });
});
