import { randomUUID } from "node:crypto";

import {
  createPrismaClient,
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
  agentConversationDetailDtoSchema,
  createAgentRunResponseDtoSchema,
  DEFAULT_GEMINI_3_1_FLASH_LITE_PRICING,
  DEFAULT_GEMINI_BILLING_PROJECT,
  formatUtcBillingMonthStart,
  GEMINI_CONSENT_POLICY_VERSION,
  GEMINI_MONTHLY_EARLY_WARNING_MICROUSD,
  listAgentConversationsResponseDtoSchema,
  listAgentRunEventsResponseDtoSchema,
  PINNED_GEMINI_MODEL_ID,
  updateGeminiConsentResponseDtoSchema,
  type ActorContext,
  type AgentGeminiGatewayPort,
  type GeminiModelGenerateRequest,
  type GeminiModelTurnResponse,
} from "@carilaba/domain";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { createAgentConversationDetailGetHandler } from "@/app/api/agent/conversations/[id]/handler";
import { createAgentConversationsGetHandler } from "@/app/api/agent/conversations/handler";
import { createAgentRunEventsGetHandler } from "@/app/api/agent/runs/[id]/events/handler";
import { createAgentRunsPostHandler } from "@/app/api/agent/runs/handler";
import { createConsentPostHandler } from "@/app/api/consent/handler";
import { createAgentDependencies } from "@/lib/agent/agent-dependencies";
import { DeferredAgentRunScheduler } from "@/lib/agent/scheduler";
import type { AuthRequestDependencies } from "@/lib/auth/actor-resolver";
import type { AuthService, ResolvedSessionResult } from "@/lib/auth/auth-service";
import { SESSION_COOKIE_NAME } from "@/lib/auth/session-cookie";
import { CatalogService } from "@/lib/catalog/catalog-service";
import type { FullCatalogRouteDependencies } from "@/lib/catalog/dependencies";
import { ProductCostService } from "@/lib/catalog/product-cost-service";
import { createConsentDependencies } from "@/lib/consent/gemini-consent-service";
import { PriceRecommendationService } from "@/lib/recommendations/price-recommendation-service";
import { hashToken } from "@/lib/security/tokens";

import { seedDemoAuthWorkspaces } from "../../packages/db/src/seeds/demo-auth";
import { seedDemoCatalogFixtures } from "../../packages/db/src/seeds/demo-catalog";
import { seedDemoShowcase } from "../../packages/db/src/seeds/demo-showcase";

const RUN_PG_TESTS = process.env.RUN_PG_INTEGRATION_TESTS === "true";
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? "";
const ORIGIN = "http://localhost:3000";
const SESSION_TOKEN_A = "a".repeat(64);
const SESSION_TOKEN_B = "b".repeat(64);
const SESSION_TOKEN_STAFF = "s".repeat(64);
const CSRF_TOKEN = "c".repeat(64);
const CSRF_HASH = hashToken(CSRF_TOKEN);

function assertSafeTestDatabaseUrl(url: string): void {
  if (!url.includes("carilaba_test")) {
    throw new Error(
      "Refusing to run destructive live PostgreSQL integration tests unless TEST_DATABASE_URL targets carilaba_test.",
    );
  }
}

/**
 * Full 26-table FK-safe cleanup matching `ON DELETE RESTRICT` across all Prisma models
 * (`tests/integration/core-07-agent-postgres.integration.test.ts`).
 */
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

const describePg = RUN_PG_TESTS && TEST_DATABASE_URL ? describe : describe.skip;

describePg(
  "CORE-08 Live PostgreSQL 16 Consent, Budget Ledger, Tool Reads & AGENT Mode Integration (carilaba_test)",
  () => {
    let prisma: ReturnType<typeof createPrismaClient>;
    let originalDatabaseUrl: string | undefined;

    beforeAll(async () => {
      assertSafeTestDatabaseUrl(TEST_DATABASE_URL);
      originalDatabaseUrl = process.env.DATABASE_URL;
      process.env.DATABASE_URL = TEST_DATABASE_URL;
      prisma = createPrismaClient(TEST_DATABASE_URL);
      await prisma.$connect();
    });

    beforeEach(async () => {
      await cleanTestDatabase(prisma);
    });

    afterAll(async () => {
      if (prisma) {
        await cleanTestDatabase(prisma);
        await prisma.$disconnect();
      }
      if (originalDatabaseUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = originalDatabaseUrl;
      }
    });

    async function seedActorsAndCatalog(options?: {
      readonly geminiGateway?: AgentGeminiGatewayPort | null;
      readonly now?: () => Date;
    }) {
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

      const actorA: ActorContext = {
        userId: memberA.userId,
        userEmail: memberA.user.email,
        workspaceId: memberA.workspaceId,
        workspaceName: memberA.workspace.name,
        isDemoWorkspace: memberA.workspace.isDemo,
        resetEpoch: memberA.workspace.resetEpoch,
        resetState: memberA.workspace.resetState,
        sessionId: "70000000-0000-4000-8000-000000000001",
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
        sessionId: "70000000-0000-4000-8000-000000000002",
        role: "OWNER",
        geminiConsentAt: null,
        geminiConsentRevokedAt: null,
        geminiConsentPolicyVersion: null,
      };

      // Non-Owner actor to verify assertOwnerRole() RBAC rejection before DB mutation
      const actorStaff: ActorContext = {
        userId: "70000000-0000-4000-8000-000000000099",
        userEmail: "staff-a@demo.carilaba.local",
        workspaceId: memberA.workspaceId,
        workspaceName: memberA.workspace.name,
        isDemoWorkspace: memberA.workspace.isDemo,
        resetEpoch: memberA.workspace.resetEpoch,
        resetState: memberA.workspace.resetState,
        sessionId: "70000000-0000-4000-8000-000000000003",
        role: "STAFF",
        geminiConsentAt: null,
        geminiConsentRevokedAt: null,
        geminiConsentPolicyVersion: null,
      };

      const auth = makeAuthDeps(
        new Map([
          [SESSION_TOKEN_A, actorA],
          [SESSION_TOKEN_B, actorB],
          [SESSION_TOKEN_STAFF, actorStaff],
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

      const nowFn = options?.now ?? (() => new Date("2026-12-21T08:00:00.000Z"));
      const consentDeps = createConsentDependencies({ prisma, auth, now: nowFn });
      const scheduler = new DeferredAgentRunScheduler();
      const agentDeps = createAgentDependencies({
        prisma,
        auth,
        catalogDeps,
        scheduler,
        proposalCreationPort: null,
        geminiGateway: options?.geminiGateway ?? null,
        now: nowFn,
      });

      return {
        catalog,
        actorA,
        actorB,
        actorStaff,
        scheduler,
        consentPostHandler: createConsentPostHandler(() => consentDeps),
        agentRunsPostHandler: createAgentRunsPostHandler(() => agentDeps),
        agentRunEventsGetHandler: createAgentRunEventsGetHandler(() => agentDeps),
        agentConversationsGetHandler: createAgentConversationsGetHandler(() => agentDeps),
        agentConversationDetailGetHandler: createAgentConversationDetailGetHandler(() => agentDeps),
      };
    }

    it("1) handles live HTTP POST /api/consent grant & revoke atomically with audit_logs and enforces CSRF/Origin/Owner RBAC", async () => {
      let currentTime = new Date("2026-12-21T08:00:00.000Z");
      const { actorA, consentPostHandler } = await seedActorsAndCatalog({
        now: () => currentTime,
      });

      // Missing CSRF token -> 403
      const noCsrfRes = await consentPostHandler(
        new Request(`${ORIGIN}/api/consent`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: ORIGIN,
            cookie: `${SESSION_COOKIE_NAME}=${SESSION_TOKEN_A}`,
          },
          body: JSON.stringify({ gemini: true }),
        }),
      );
      expect(noCsrfRes.status).toBe(403);

      // Invalid Origin -> 403
      const badOriginRes = await consentPostHandler(
        new Request(`${ORIGIN}/api/consent`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://evil.example.com",
            cookie: `${SESSION_COOKIE_NAME}=${SESSION_TOKEN_A}`,
            "x-csrf-token": CSRF_TOKEN,
          },
          body: JSON.stringify({ gemini: true }),
        }),
      );
      expect(badOriginRes.status).toBe(403);

      // Non-Owner STAFF -> 403
      const staffRes = await consentPostHandler(
        new Request(`${ORIGIN}/api/consent`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: ORIGIN,
            cookie: `${SESSION_COOKIE_NAME}=${SESSION_TOKEN_STAFF}`,
            "x-csrf-token": CSRF_TOKEN,
          },
          body: JSON.stringify({ gemini: true }),
        }),
      );
      expect(staffRes.status).toBe(403);

      // Owner grants consent -> 200 + workspace_members + GEMINI_CONSENT_GRANTED audit
      const grantRes = await consentPostHandler(
        new Request(`${ORIGIN}/api/consent`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: ORIGIN,
            cookie: `${SESSION_COOKIE_NAME}=${SESSION_TOKEN_A}`,
            "x-csrf-token": CSRF_TOKEN,
          },
          body: JSON.stringify({ gemini: true }),
        }),
      );
      expect(grantRes.status).toBe(200);
      const parsedGrant = updateGeminiConsentResponseDtoSchema.parse(await grantRes.json());
      expect(parsedGrant.geminiConsent.granted).toBe(true);
      expect(parsedGrant.geminiConsent.policyVersion).toBe(GEMINI_CONSENT_POLICY_VERSION);

      const memberAfterGrant = await prisma.workspaceMember.findUniqueOrThrow({
        where: { workspaceId_userId: { workspaceId: actorA.workspaceId, userId: actorA.userId } },
      });
      expect(memberAfterGrant.geminiConsentAt).not.toBeNull();
      expect(memberAfterGrant.geminiConsentRevokedAt).toBeNull();

      // Advance clock and revoke consent -> 200 + GEMINI_CONSENT_REVOKED audit
      currentTime = new Date("2026-12-21T08:05:00.000Z");
      const revokeRes = await consentPostHandler(
        new Request(`${ORIGIN}/api/consent`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: ORIGIN,
            cookie: `${SESSION_COOKIE_NAME}=${SESSION_TOKEN_A}`,
            "x-csrf-token": CSRF_TOKEN,
          },
          body: JSON.stringify({ gemini: false }),
        }),
      );
      expect(revokeRes.status).toBe(200);
      const parsedRevoke = updateGeminiConsentResponseDtoSchema.parse(await revokeRes.json());
      expect(parsedRevoke.geminiConsent.granted).toBe(false);
      expect(parsedRevoke.geminiConsent.revokedAt).not.toBeNull();

      const audits = await prisma.auditLog.findMany({
        where: { workspaceId: actorA.workspaceId },
        orderBy: { createdAt: "asc" },
      });
      expect(audits.map((a) => a.event)).toEqual([
        "GEMINI_CONSENT_GRANTED",
        "GEMINI_CONSENT_REVOKED",
      ]);
    });

    it("2) enforces serialized FOR UPDATE concurrent budget cap, HOLD retention, SETTLE accounting, and 40->41 UTC daily cap", async () => {
      const { actorA } = await seedActorsAndCatalog();
      const ledger = new PrismaAgentBudgetLedgerRepository(prisma);
      const now = new Date("2026-12-21T08:00:00.000Z");
      const billingMonth = formatUtcBillingMonthStart(now);

      const run = await prisma.agentRun.create({
        data: {
          workspaceId: actorA.workspaceId,
          userId: actorA.userId,
          mode: "AGENT",
          status: "RUNNING",
          modelId: PINNED_GEMINI_MODEL_ID,
          promptVersion: "agent-gemini-v1",
        },
      });

      // Concurrent 2 reserves against a 3,000 micro-USD cap where each asks 2,000 -> exactly 1 wins, 1 BUDGET_LIMIT
      const results = await Promise.allSettled([
        ledger.reserveCallBudget({
          billingProject: DEFAULT_GEMINI_BILLING_PROJECT,
          billingMonth,
          monthlyLimitMicroUsd: 3_000n,
          earlyWarningMicroUsd: GEMINI_MONTHLY_EARLY_WARNING_MICROUSD,
          workspaceId: actorA.workspaceId,
          agentRunId: run.id,
          modelId: PINNED_GEMINI_MODEL_ID,
          pricingVersion: DEFAULT_GEMINI_3_1_FLASH_LITE_PRICING.pricingVersion,
          estimatedInputTokens: 1000,
          maxOutputTokens: 800,
          reserveMicroUsd: 2_000n,
          idempotencyKey: "pg-test-res-1",
          now,
        }),
        ledger.reserveCallBudget({
          billingProject: DEFAULT_GEMINI_BILLING_PROJECT,
          billingMonth,
          monthlyLimitMicroUsd: 3_000n,
          earlyWarningMicroUsd: GEMINI_MONTHLY_EARLY_WARNING_MICROUSD,
          workspaceId: actorA.workspaceId,
          agentRunId: run.id,
          modelId: PINNED_GEMINI_MODEL_ID,
          pricingVersion: DEFAULT_GEMINI_3_1_FLASH_LITE_PRICING.pricingVersion,
          estimatedInputTokens: 1000,
          maxOutputTokens: 800,
          reserveMicroUsd: 2_000n,
          idempotencyKey: "pg-test-res-2",
          now,
        }),
      ]);

      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]?.reason).toBeInstanceOf(AppError);
      expect((rejected[0]?.reason as AppError).code).toBe("BUDGET_LIMIT");

      const winnerKey = results[0]?.status === "fulfilled" ? "pg-test-res-1" : "pg-test-res-2";

      // HOLD retains reservedMicroUsd === 2_000n (unknown usage is NOT zero)
      await ledger.holdCallBudgetOnUnknownUsage({
        billingProject: DEFAULT_GEMINI_BILLING_PROJECT,
        billingMonth,
        workspaceId: actorA.workspaceId,
        agentRunId: run.id,
        modelId: PINNED_GEMINI_MODEL_ID,
        pricingVersion: DEFAULT_GEMINI_3_1_FLASH_LITE_PRICING.pricingVersion,
        heldMicroUsd: 2_000n,
        reason: "TIMEOUT",
        reserveIdempotencyKey: winnerKey,
        holdIdempotencyKey: "pg-test-hold-1",
        now,
      });

      const periodAfterHold = await prisma.geminiBudgetPeriod.findFirstOrThrow({
        where: { billingProject: DEFAULT_GEMINI_BILLING_PROJECT, billingMonth },
      });
      expect(periodAfterHold.reservedMicroUsd).toBe(2_000n);
      expect(periodAfterHold.actualMicroUsd).toBe(0n);

      // Reserve remaining 1,000 micro-USD and SETTLE 800 micro-USD -> reserved stays 2_000n, actual becomes 800n
      await ledger.reserveCallBudget({
        billingProject: DEFAULT_GEMINI_BILLING_PROJECT,
        billingMonth,
        monthlyLimitMicroUsd: 3_000n,
        earlyWarningMicroUsd: GEMINI_MONTHLY_EARLY_WARNING_MICROUSD,
        workspaceId: actorA.workspaceId,
        agentRunId: run.id,
        modelId: PINNED_GEMINI_MODEL_ID,
        pricingVersion: DEFAULT_GEMINI_3_1_FLASH_LITE_PRICING.pricingVersion,
        estimatedInputTokens: 400,
        maxOutputTokens: 400,
        reserveMicroUsd: 1_000n,
        idempotencyKey: "pg-test-res-3",
        now,
      });

      const settled = await ledger.settleCallBudget({
        billingProject: DEFAULT_GEMINI_BILLING_PROJECT,
        billingMonth,
        monthlyLimitMicroUsd: 3_000n,
        earlyWarningMicroUsd: GEMINI_MONTHLY_EARLY_WARNING_MICROUSD,
        workspaceId: actorA.workspaceId,
        agentRunId: run.id,
        modelId: PINNED_GEMINI_MODEL_ID,
        pricingVersion: DEFAULT_GEMINI_3_1_FLASH_LITE_PRICING.pricingVersion,
        reservedMicroUsd: 1_000n,
        actualMicroUsd: 800n,
        actualInputTokens: 350,
        actualOutputTokens: 250,
        thoughtsTokens: 0,
        providerRequestId: "resp-pg-1",
        reserveIdempotencyKey: "pg-test-res-3",
        settleIdempotencyKey: "pg-test-settle-3",
        now,
      });
      expect(settled.actualMicroUsd).toBe(800n);
      expect(settled.releasedMicroUsd).toBe(200n);
      expect(settled.committedAfterSettleMicroUsd).toBe(2_800n);

      const periodAfterSettle = await prisma.geminiBudgetPeriod.findFirstOrThrow({
        where: { billingProject: DEFAULT_GEMINI_BILLING_PROJECT, billingMonth },
      });
      expect(periodAfterSettle.reservedMicroUsd).toBe(2_000n);
      expect(periodAfterSettle.actualMicroUsd).toBe(800n);

      // Daily cap on rate_limits: 40 allowed, 41st blocked
      for (let i = 0; i < 40; i += 1) {
        const slot = await ledger.consumeDailyPaidRunSlot({
          billingProject: DEFAULT_GEMINI_BILLING_PROJECT,
          dailyCap: 40,
          now,
        });
        expect(slot.allowed).toBe(true);
      }
      const slot41 = await ledger.consumeDailyPaidRunSlot({
        billingProject: DEFAULT_GEMINI_BILLING_PROJECT,
        dailyCap: 40,
        now,
      });
      expect(slot41.allowed).toBe(false);
      expect(slot41.count).toBe(40);
    });

    it("3) enforces tenant isolation, null != 0 sales semantics, cost completeness, proposal view, and cursor pagination in PrismaAgentToolReadRepository", async () => {
      const { catalog, actorA, actorB } = await seedActorsAndCatalog();
      const repo = new PrismaAgentToolReadRepository(prisma);
      const now = new Date("2026-12-21T08:00:00.000Z");

      // Sales summary: remove sales stats for listingA2 and insert ONLY a WEEK stat -> 30d MUST return null (REV-02)
      await prisma.listingSalesStat.deleteMany({
        where: { workspaceId: catalog.workspaceAId, listingId: catalog.listingA2Id },
      });
      await prisma.listingSalesStat.create({
        data: {
          workspaceId: catalog.workspaceAId,
          listingId: catalog.listingA2Id,
          periodStart: new Date("2026-12-14T00:00:00.000Z"),
          periodEnd: new Date("2026-12-20T00:00:00.000Z"),
          periodType: "WEEK",
          units: "15.500",
          source: "SIMULATOR_SYNTHETIC",
          observedAt: now,
        },
      });
      const salesA30d = await repo.getSalesSummary(catalog.workspaceAId, { period: "30d" });
      const itemA2For30d = salesA30d.items.find((i) => i.listingId === catalog.listingA2Id);
      expect(itemA2For30d).toBeDefined();
      expect(itemA2For30d?.unitsSold).toBeNull();
      expect(itemA2For30d?.periodType).toBeNull();
      expect(salesA30d.items.every((i) => i.listingId !== catalog.listingB1Id)).toBe(true);

      const salesA7d = await repo.getSalesSummary(catalog.workspaceAId, { period: "7d" });
      const itemA2For7d = salesA7d.items.find((i) => i.listingId === catalog.listingA2Id);
      expect(itemA2For7d?.unitsSold).toBe("15.5");
      expect(itemA2For7d?.periodType).toBe("WEEK");

      // REV-08: preserve string[] ESTIMATE assumption bases in getProductCostConfig
      await prisma.productCost.updateMany({
        where: { workspaceId: catalog.workspaceAId, productId: catalog.productA1Id },
        data: {
          completeness: "ESTIMATED",
          assumptions: {
            adsPerUnit: ["ROAS 30 hari", "Rata-rata kampanye utama"],
            sampleDays: 30,
          },
        },
      });

      // Cost config: ESTIMATED with array assumption preserved for productA1, INCOMPLETE for productA2, cross-tenant null for productB1
      const costA1 = await repo.getProductCostConfig(catalog.workspaceAId, catalog.productA1Id);
      expect(costA1?.costCompleteness).toBe("ESTIMATED");
      expect(costA1?.cost?.assumptions.adsPerUnit).toBe("ROAS 30 hari; Rata-rata kampanye utama");
      expect(costA1?.cost?.assumptions.sampleDays).toBe("30");
      const costA2 = await repo.getProductCostConfig(catalog.workspaceAId, catalog.productA2Id);
      expect(costA2?.costCompleteness).toBe("INCOMPLETE");
      const crossCost = await repo.getProductCostConfig(catalog.workspaceAId, catalog.productB1Id);
      expect(crossCost).toBeNull();

      // Proposal view: create a Workspace B proposal -> Workspace A gets null, Workspace B sees it
      const proposalB = await prisma.proposal.create({
        data: {
          workspaceId: catalog.workspaceBId,
          proposalGroupId: "80000000-0000-4000-8000-000000000001",
          createdBy: actorB.userId,
          status: "PENDING",
          version: 1,
          source: "AGENT",
          expiresAt: new Date(now.getTime() + 15 * 60_000),
          resetEpoch: 0n,
          createdAt: now,
          updatedAt: now,
        },
      });
      expect(await repo.getProposalStatusView(catalog.workspaceAId, proposalB.id, now)).toBeNull();
      const ownProposalB = await repo.getProposalStatusView(
        catalog.workspaceBId,
        proposalB.id,
        now,
      );
      expect(ownProposalB?.proposalId).toBe(proposalB.id);
      expect(ownProposalB?.status).toBe("PENDING");

      // Sanitized activity: seed 3 Workspace A logs + 1 Workspace B log -> cursor pagination & cross-tenant cursor rejection
      const logA1 = await prisma.auditLog.create({
        data: {
          workspaceId: catalog.workspaceAId,
          actorType: "USER",
          actorId: actorA.userId,
          event: "AGENT_RUN_STARTED",
          entityType: "agent_run",
          entityId: "11111111-1111-4111-8111-111111111111",
          payloadRedacted: {},
          resetEpoch: 0n,
          createdAt: new Date("2026-12-21T07:00:00.000Z"),
        },
      });
      const logA2 = await prisma.auditLog.create({
        data: {
          workspaceId: catalog.workspaceAId,
          actorType: "USER",
          actorId: actorA.userId,
          event: "AGENT_RUN_COMPLETED",
          entityType: "agent_run",
          entityId: "11111111-1111-4111-8111-111111111111",
          payloadRedacted: {},
          resetEpoch: 0n,
          createdAt: new Date("2026-12-21T07:01:00.000Z"),
        },
      });
      const logB = await prisma.auditLog.create({
        data: {
          workspaceId: catalog.workspaceBId,
          actorType: "USER",
          actorId: actorB.userId,
          event: "GEMINI_CONSENT_GRANTED",
          entityType: "workspace_member",
          entityId: actorB.userId,
          payloadRedacted: {},
          resetEpoch: 0n,
          createdAt: new Date("2026-12-21T07:02:00.000Z"),
        },
      });

      const page1 = await repo.listSanitizedActivity(catalog.workspaceAId, { limit: 1 });
      expect(page1.items).toHaveLength(1);
      expect(page1.items[0]?.id).toBe(logA2.id);
      expect(page1.hasMore).toBe(true);
      // PHD-07: canonical ADR-013 opaque filter-bound cursor (not raw audit_log UUID)
      expect(page1.nextCursor).toBeTruthy();
      expect(page1.nextCursor).not.toBe(logA2.id);

      const page2 = await repo.listSanitizedActivity(catalog.workspaceAId, {
        limit: 5,
        cursor: page1.nextCursor ?? undefined,
      });
      expect(page2.items.map((i) => i.id)).toContain(logA1.id);
      expect(page2.items.every((i) => i.id !== logB.id)).toBe(true);

      await expect(
        repo.listSanitizedActivity(catalog.workspaceAId, { limit: 5, cursor: logB.id }),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    });

    it("4) executes live POST /api/agent/runs (mode=AGENT) with PostgreSQL ledger & stops turn 2 immediately on mid-run consent revocation (CF07)", async () => {
      let currentTime = new Date("2026-12-21T08:00:00.000Z");
      let gatewayTurnCount = 0;

      // Gateway mock whose turn 1 requests `get_products` and turn 2 returns grounded text.
      // For the second run, we revoke consent via HTTP POST /api/consent inside turn 1 callback!
      let onTurn1Complete: (() => Promise<void>) | null = null;

      const geminiGateway: AgentGeminiGatewayPort = {
        providerId: "gemini",
        modelId: PINNED_GEMINI_MODEL_ID,
        pricing: DEFAULT_GEMINI_3_1_FLASH_LITE_PRICING,
        isCircuitOpen: () => false,
        generateTurn: vi.fn(
          async (_req: GeminiModelGenerateRequest): Promise<GeminiModelTurnResponse> => {
            gatewayTurnCount += 1;
            const hasToolResponse = _req.contents.some(
              (c) => c.role === "user" && c.parts.some((p) => p.kind === "function_response"),
            );
            if (!hasToolResponse) {
              if (onTurn1Complete) {
                await onTurn1Complete();
              }
              return {
                modelId: PINNED_GEMINI_MODEL_ID,
                finishReason: "STOP",
                parts: [
                  {
                    kind: "function_call",
                    callId: "call-1",
                    name: "get_products",
                    args: { limit: 10 },
                    thoughtSignature: "sig-turn-1",
                  },
                ],
                usage: {
                  inputTokens: 420,
                  outputTokens: 60,
                  thoughtsTokens: 10,
                  totalBillableOutputTokens: 70,
                  providerRequestId: `req-turn1-${gatewayTurnCount}`,
                },
              };
            }
            return {
              modelId: PINNED_GEMINI_MODEL_ID,
              finishReason: "STOP",
              parts: [
                {
                  kind: "text",
                  text: "Ringkasan katalog aktif berhasil diambil dari backend. Tidak ada perubahan harga yang dieksekusi.",
                },
              ],
              usage: {
                inputTokens: 610,
                outputTokens: 55,
                thoughtsTokens: 0,
                totalBillableOutputTokens: 55,
                providerRequestId: `req-turn2-${gatewayTurnCount}`,
              },
            };
          },
        ),
      };

      const {
        actorA,
        scheduler,
        consentPostHandler,
        agentRunsPostHandler,
        agentRunEventsGetHandler,
      } = await seedActorsAndCatalog({
        geminiGateway,
        now: () => currentTime,
      });

      // Step A: Grant consent via live HTTP POST /api/consent
      const grantRes = await consentPostHandler(
        new Request(`${ORIGIN}/api/consent`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: ORIGIN,
            cookie: `${SESSION_COOKIE_NAME}=${SESSION_TOKEN_A}`,
            "x-csrf-token": CSRF_TOKEN,
          },
          body: JSON.stringify({ gemini: true }),
        }),
      );
      expect(grantRes.status).toBe(200);

      // Step B: Full 2-turn AGENT run -> COMPLETED + RESERVE/SETTLE rows persisted in PostgreSQL
      const run1Post = await agentRunsPostHandler(
        new Request(`${ORIGIN}/api/agent/runs`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: ORIGIN,
            cookie: `${SESSION_COOKIE_NAME}=${SESSION_TOKEN_A}`,
            "x-csrf-token": CSRF_TOKEN,
          },
          body: JSON.stringify({
            message: "Tolong tampilkan ringkasan produk aktif saya saat ini",
            mode: "AGENT",
          }),
        }),
      );
      expect(run1Post.status).toBe(202);
      const run1Payload = createAgentRunResponseDtoSchema.parse(await run1Post.json());
      expect(run1Payload.status).toBe("QUEUED");

      await scheduler.drain();

      const persistedRun1 = await prisma.agentRun.findUniqueOrThrow({
        where: { id: run1Payload.runId },
      });
      expect(persistedRun1.mode).toBe("AGENT");
      expect(persistedRun1.modelId).toBe(PINNED_GEMINI_MODEL_ID);

      const run1EventsRes = await agentRunEventsGetHandler(
        new Request(`${ORIGIN}/api/agent/runs/${run1Payload.runId}/events`, {
          method: "GET",
          headers: {
            cookie: `${SESSION_COOKIE_NAME}=${SESSION_TOKEN_A}`,
          },
        }),
        { params: Promise.resolve({ id: run1Payload.runId }) },
      );
      expect(run1EventsRes.status).toBe(200);
      const run1Events = listAgentRunEventsResponseDtoSchema.parse(await run1EventsRes.json());
      expect(run1Events.status).toBe("COMPLETED");
      expect(
        run1Events.events.some(
          (e) =>
            e.type === "progress" &&
            e.payload.type === "progress" &&
            e.payload.toolName === "get_products",
        ),
      ).toBe(true);
      expect(run1Events.events.some((e) => e.type === "response_summary")).toBe(true);

      const ledgerRowsRun1 = await prisma.geminiBudgetLedger.findMany({
        where: { agentRunId: run1Payload.runId },
        orderBy: { createdAt: "asc" },
      });
      expect(ledgerRowsRun1.filter((r) => r.entryType === "RESERVE")).toHaveLength(2);
      expect(ledgerRowsRun1.filter((r) => r.entryType === "SETTLE")).toHaveLength(2);

      // Step C (CF07): Mid-run consent revocation after Turn 1 -> Turn 2 MUST halt with CONSENT_REQUIRED
      const callsBeforeRun2 = gatewayTurnCount;
      onTurn1Complete = async () => {
        currentTime = new Date("2026-12-21T08:00:05.000Z");
        const revokeRes = await consentPostHandler(
          new Request(`${ORIGIN}/api/consent`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              origin: ORIGIN,
              cookie: `${SESSION_COOKIE_NAME}=${SESSION_TOKEN_A}`,
              "x-csrf-token": CSRF_TOKEN,
            },
            body: JSON.stringify({ gemini: false }),
          }),
        );
        expect(revokeRes.status).toBe(200);
      };

      const run2Post = await agentRunsPostHandler(
        new Request(`${ORIGIN}/api/agent/runs`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: ORIGIN,
            cookie: `${SESSION_COOKIE_NAME}=${SESSION_TOKEN_A}`,
            "x-csrf-token": CSRF_TOKEN,
          },
          body: JSON.stringify({
            message: "Bandingkan produk aktif dan jelaskan ringkasannya",
            mode: "AGENT",
          }),
        }),
      );
      expect(run2Post.status).toBe(202);
      const run2Payload = createAgentRunResponseDtoSchema.parse(await run2Post.json());

      await scheduler.drain();

      // Gateway was called ONLY once for Run 2 (turn 2 blocked before outbound call!)
      expect(gatewayTurnCount).toBe(callsBeforeRun2 + 1);

      const run2EventsRes = await agentRunEventsGetHandler(
        new Request(`${ORIGIN}/api/agent/runs/${run2Payload.runId}/events`, {
          method: "GET",
          headers: {
            cookie: `${SESSION_COOKIE_NAME}=${SESSION_TOKEN_A}`,
          },
        }),
        { params: Promise.resolve({ id: run2Payload.runId }) },
      );
      expect(run2EventsRes.status).toBe(200);
      const run2Events = listAgentRunEventsResponseDtoSchema.parse(await run2EventsRes.json());
      expect(run2Events.status).toBe("FAILED");
      const errorEvent = run2Events.events.find((e) => e.type === "error");
      expect(errorEvent).toBeDefined();
      expect(JSON.stringify(errorEvent?.payload)).toContain("CONSENT_REQUIRED");

      // Cross-tenant isolation: Workspace B cannot read Workspace A's AGENT run events
      const crossTenantEvents = await agentRunEventsGetHandler(
        new Request(`${ORIGIN}/api/agent/runs/${run1Payload.runId}/events`, {
          method: "GET",
          headers: {
            cookie: `${SESSION_COOKIE_NAME}=${SESSION_TOKEN_B}`,
          },
        }),
        { params: Promise.resolve({ id: run1Payload.runId }) },
      );
      expect(crossTenantEvents.status).toBe(404);
      expect(actorA.workspaceId).not.toBe(
        (await prisma.workspace.findFirstOrThrow({ where: { name: { contains: "Beta" } } })).id,
      );
    });

    it("5) Phase D (PHD-02 + PHD-07 + PHD-09): enforces ADR-013 get_proposal_status (lazy EXPIRED, mixed VERIFIED+UNVERIFIED -> PARTIAL, unknownAt/verifyBy/requiresReconciliation), ADR-013 get_activity links/evidence/resetEpoch, and getProductCostConfig missingRequiredFields", async () => {
      const { catalog, actorA } = await seedActorsAndCatalog();
      const repo = new PrismaAgentToolReadRepository(prisma);
      const now = new Date("2026-12-25T10:00:00.000Z");

      // A) PHD-09: getProductCostConfig exposes missingRequiredFields on INCOMPLETE cost
      const incompleteCost = await repo.getProductCostConfig(
        catalog.workspaceAId,
        catalog.productA2Id,
      );
      expect(incompleteCost?.costCompleteness).toBe("INCOMPLETE");
      expect(incompleteCost?.missingRequiredFields).toEqual(["cogs"]);

      // B) PHD-02: Expired PENDING proposal returns effective status EXPIRED (not stale PENDING)
      const expiredProp = await prisma.proposal.create({
        data: {
          workspaceId: catalog.workspaceAId,
          proposalGroupId: randomUUID(),
          version: 1,
          status: "PENDING",
          source: "AGENT",
          createdAt: new Date("2026-12-25T09:30:00.000Z"),
          expiresAt: new Date("2026-12-25T09:45:00.000Z"),
          resetEpoch: 0n,
          summary: {},
          createdBy: actorA.userId,
        },
      });
      const expiredView = await repo.getProposalStatusView(
        catalog.workspaceAId,
        expiredProp.id,
        now,
      );
      expect(expiredView?.status).toBe("EXPIRED");

      // C) PHD-02: Mixed VERIFIED + UNVERIFIED approved proposal -> canonical ADR-013 PARTIAL + unknownAt/verifyBy/requiresReconciliation
      const mixedProp = await prisma.proposal.create({
        data: {
          workspaceId: catalog.workspaceAId,
          proposalGroupId: randomUUID(),
          version: 1,
          status: "APPROVED",
          source: "AGENT",
          createdAt: new Date("2026-12-25T09:50:00.000Z"),
          expiresAt: new Date("2026-12-25T10:15:00.000Z"),
          resetEpoch: 0n,
          summary: {},
          createdBy: actorA.userId,
        },
      });
      const [rec1, rec2] = await Promise.all([
        prisma.priceRecommendation.create({
          data: {
            workspaceId: catalog.workspaceAId,
            listingId: catalog.listingA1Id,
            productId: catalog.productA1Id,
            mode: "TARGET_MARGIN",
            targetMarginPct: "0.150000",
            expectedPrice: 100_000n,
            targetPrice: 112_000n,
            feeRate: "0.190000",
            unitCost: 71_000n,
            currentContribution: 10_000n,
            targetContribution: 19_720n,
            currentMargin: "0.100000",
            targetMargin: "0.176071",
            costVersion: 1,
            snapshotVersion: 1,
            costCompleteness: "COMPLETE",
            currencyCode: "IDR",
            assumptions: {},
            riskScenarios: [],
            inputProvenance: { source: "OWNER_FORM", resetEpoch: "0" },
            status: "READY",
          },
        }),
        prisma.priceRecommendation.create({
          data: {
            workspaceId: catalog.workspaceAId,
            listingId: catalog.listingA2Id,
            productId: catalog.productA1Id,
            mode: "TARGET_MARGIN",
            targetMarginPct: "0.150000",
            expectedPrice: 100_000n,
            targetPrice: 112_000n,
            feeRate: "0.190000",
            unitCost: 71_000n,
            currentContribution: 10_000n,
            targetContribution: 19_720n,
            currentMargin: "0.100000",
            targetMargin: "0.176071",
            costVersion: 1,
            snapshotVersion: 1,
            costCompleteness: "COMPLETE",
            currencyCode: "IDR",
            assumptions: {},
            riskScenarios: [],
            inputProvenance: { source: "OWNER_FORM", resetEpoch: "0" },
            status: "READY",
          },
        }),
      ]);
      const [pi1, pi2] = await Promise.all([
        prisma.proposalItem.create({
          data: {
            workspaceId: catalog.workspaceAId,
            proposalId: mixedProp.id,
            recommendationId: rec1.id,
            listingId: catalog.listingA1Id,
            expectedPrice: 100_000n,
            targetPrice: 112_000n,
            costVersion: 1,
            snapshotVersion: 1,
            effectiveFeeRate: "0.190000",
          },
        }),
        prisma.proposalItem.create({
          data: {
            workspaceId: catalog.workspaceAId,
            proposalId: mixedProp.id,
            recommendationId: rec2.id,
            listingId: catalog.listingA2Id,
            expectedPrice: 100_000n,
            targetPrice: 112_000n,
            costVersion: 1,
            snapshotVersion: 1,
            effectiveFeeRate: "0.190000",
          },
        }),
      ]);
      const approval = await prisma.approval.create({
        data: {
          workspaceId: catalog.workspaceAId,
          proposalId: mixedProp.id,
          proposalVersion: 1,
          actorId: actorA.userId,
          decision: "APPROVED",
          selectedItemsHash: "hash-phd-02",
        },
      });
      const [ai1, ai2] = await Promise.all([
        prisma.approvalItem.create({
          data: {
            workspaceId: catalog.workspaceAId,
            approvalId: approval.id,
            proposalId: mixedProp.id,
            proposalItemId: pi1.id,
            listingId: catalog.listingA1Id,
          },
        }),
        prisma.approvalItem.create({
          data: {
            workspaceId: catalog.workspaceAId,
            approvalId: approval.id,
            proposalId: mixedProp.id,
            proposalItemId: pi2.id,
            listingId: catalog.listingA2Id,
          },
        }),
      ]);
      await prisma.marketplaceListing.update({
        where: { workspaceId_id: { workspaceId: catalog.workspaceAId, id: catalog.listingA2Id } },
        data: { requiresReconciliation: true },
      });
      const unknownAt = new Date("2026-12-25T09:58:00.000Z");
      const verifyBy = new Date("2026-12-25T09:59:00.000Z");
      const [execVerified, execUnverified] = await Promise.all([
        prisma.execution.create({
          data: {
            workspaceId: catalog.workspaceAId,
            proposalId: mixedProp.id,
            proposalItemId: pi1.id,
            approvalId: approval.id,
            approvalItemId: ai1.id,
            listingId: catalog.listingA1Id,
            status: "VERIFIED",
            attempts: 1,
            canRetry: false,
            executeBy: new Date("2026-12-25T10:15:00.000Z"),
            expectedPrice: 100_000n,
            targetPrice: 112_000n,
            readBackPrice: 112_000n,
            readBackAt: now,
            resetEpoch: 0n,
          },
        }),
        prisma.execution.create({
          data: {
            workspaceId: catalog.workspaceAId,
            proposalId: mixedProp.id,
            proposalItemId: pi2.id,
            approvalId: approval.id,
            approvalItemId: ai2.id,
            listingId: catalog.listingA2Id,
            status: "UNVERIFIED",
            attempts: 1,
            canRetry: false,
            executeBy: new Date("2026-12-25T10:15:00.000Z"),
            expectedPrice: 100_000n,
            targetPrice: 112_000n,
            unknownAt,
            verifyBy,
            resetEpoch: 0n,
          },
        }),
      ]);

      const mixedView = await repo.getProposalStatusView(catalog.workspaceAId, mixedProp.id, now);
      expect(mixedView?.status).toBe("APPROVED");
      expect(mixedView?.derivedExecutionOutcome).toBe("PARTIAL");
      const unverifiedDto = mixedView?.executions.find((e) => e.executionId === execUnverified.id);
      expect(unverifiedDto?.canRetry).toBe(false);
      expect(unverifiedDto?.unknownAt).toBe(unknownAt.toISOString());
      expect(unverifiedDto?.verifyBy).toBe(verifyBy.toISOString());
      expect(unverifiedDto?.requiresReconciliation).toBe(true);

      // D) PHD-07: listSanitizedActivity returns ADR-013 resetEpoch, links, hydrated execution evidence, and filter-bound opaque cursor
      await prisma.auditLog.create({
        data: {
          workspaceId: catalog.workspaceAId,
          actorType: "WORKER",
          actorId: null,
          event: "EXECUTION_VERIFIED",
          entityType: "Execution",
          entityId: execVerified.id,
          proposalId: mixedProp.id,
          executionId: execVerified.id,
          version: 1,
          payloadRedacted: { secretShouldNeverAppear: "hidden" },
          resetEpoch: 0n,
          createdAt: now,
        },
      });
      await prisma.auditLog.create({
        data: {
          workspaceId: catalog.workspaceAId,
          actorType: "USER",
          actorId: actorA.userId,
          event: "PRICE_RECOMMENDATIONS_GENERATED",
          entityType: "PriceRecommendation",
          entityId: rec1.id,
          proposalId: mixedProp.id,
          executionId: null,
          version: 1,
          payloadRedacted: {},
          resetEpoch: 0n,
          createdAt: new Date(now.getTime() - 1000),
        },
      });

      const page1 = await repo.listSanitizedActivity(catalog.workspaceAId, {
        proposalId: mixedProp.id,
        limit: 1,
      });
      expect(page1.items).toHaveLength(1);
      expect(page1.hasMore).toBe(true);
      expect(page1.nextCursor).not.toBeNull();
      expect(page1.items[0]?.event).toBe("EXECUTION_VERIFIED");
      expect(page1.items[0]?.resetEpoch).toBe("0");
      expect(page1.items[0]?.links?.proposalId).toBe(mixedProp.id);
      expect(page1.items[0]?.links?.executionId).toBe(execVerified.id);
      expect(page1.items[0]?.evidence?.observedPrice).toBe("112000");
      expect(JSON.stringify(page1)).not.toContain("secretShouldNeverAppear");

      // Cursor is bound to proposalId filter: using it without proposalId MUST reject
      await expect(
        repo.listSanitizedActivity(catalog.workspaceAId, {
          cursor: page1.nextCursor!,
          limit: 1,
        }),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

      // Valid next page with matching proposalId succeeds
      const page2 = await repo.listSanitizedActivity(catalog.workspaceAId, {
        proposalId: mixedProp.id,
        cursor: page1.nextCursor!,
        limit: 5,
      });
      expect(page2.items.some((i) => i.event === "PRICE_RECOMMENDATIONS_GENERATED")).toBe(true);
    });

    it("6) PART A & PART F: persists full multi-turn conversations across APIs with tenant/epoch fencing AND seeds 27 showcase products idempotently", async () => {
      let turnCounter = 0;
      const gateway: AgentGeminiGatewayPort = {
        providerId: "gemini",
        modelId: PINNED_GEMINI_MODEL_ID,
        pricing: DEFAULT_GEMINI_3_1_FLASH_LITE_PRICING,
        generateTurn: async () => {
          turnCounter += 1;
          if (turnCounter === 1) {
            return {
              modelId: PINNED_GEMINI_MODEL_ID,
              finishReason: "STOP",
              parts: [{ kind: "function_call", name: "get_products", args: {} }],
              usage: {
                inputTokens: 420,
                outputTokens: 60,
                thoughtsTokens: 0,
                totalBillableOutputTokens: 60,
                providerRequestId: "conv-req-1",
              },
            };
          }
          if (turnCounter === 2) {
            return {
              modelId: PINNED_GEMINI_MODEL_ID,
              finishReason: "STOP",
              parts: [
                {
                  kind: "text",
                  text: "Saat ini katalog memiliki **Kopi Arabika Gayo** dengan harga Rp100.000 di Toko Simulator A.",
                },
              ],
              usage: {
                inputTokens: 520,
                outputTokens: 90,
                thoughtsTokens: 0,
                totalBillableOutputTokens: 90,
                providerRequestId: "conv-req-2",
              },
            };
          }
          return {
            modelId: PINNED_GEMINI_MODEL_ID,
            finishReason: "STOP",
            parts: [
              {
                kind: "text",
                text: "Margin kontribusi mengukur sisa harga jual setelah potongan marketplace dan biaya variabel/unit, berbeda dari laba bersih usaha.",
              },
            ],
            usage: {
              inputTokens: 480,
              outputTokens: 80,
              thoughtsTokens: 0,
              totalBillableOutputTokens: 80,
              providerRequestId: `conv-req-${turnCounter}`,
            },
          };
        },
      };

      let clockMs = Date.parse("2026-12-21T08:00:00.000Z");
      const advancingNow = () => {
        clockMs += 1_000;
        return new Date(clockMs);
      };

      const {
        catalog,
        scheduler,
        consentPostHandler,
        agentRunsPostHandler: postRun,
        agentConversationsGetHandler: listConvs,
        agentConversationDetailGetHandler: getConv,
      } = await seedActorsAndCatalog({ geminiGateway: gateway, now: advancingNow });

      // Grant consent for Owner A
      const grantRes = await consentPostHandler(
        new Request(`${ORIGIN}/api/consent`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: ORIGIN,
            cookie: `${SESSION_COOKIE_NAME}=${SESSION_TOKEN_A}`,
            "x-csrf-token": CSRF_TOKEN,
          },
          body: JSON.stringify({ gemini: true }),
        }),
      );
      expect(grantRes.status).toBe(200);

      const postAgentJson = (body: unknown, token = SESSION_TOKEN_A) =>
        new Request(`${ORIGIN}/api/agent/runs`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: ORIGIN,
            cookie: `${SESSION_COOKIE_NAME}=${token}`,
            "x-csrf-token": CSRF_TOKEN,
          },
          body: JSON.stringify(body),
        });

      // Turn 1: creates a new conversation automatically
      const r1 = await postRun(
        postAgentJson({
          message: "Apa saja yang aku jual sekarang?",
          mode: "AGENT",
        }),
      );
      expect(r1.status).toBe(202);
      const r1Body = createAgentRunResponseDtoSchema.parse(await r1.json());
      expect(r1Body.conversationId).toBeDefined();
      const conv1Id = r1Body.conversationId!;
      await scheduler.drain();

      // Turn 2: continues the same conversation via conversationId + previousRunId
      const r2 = await postRun(
        postAgentJson({
          message: "Apa beda margin kontribusi dan laba bersih?",
          mode: "AGENT",
          conversationId: conv1Id,
          previousRunId: r1Body.runId,
        }),
      );
      expect(r2.status).toBe(202);
      const r2Body = createAgentRunResponseDtoSchema.parse(await r2.json());
      expect(r2Body.conversationId).toBe(conv1Id);
      await scheduler.drain();

      // Start a second separate conversation (must NOT overwrite conv1)
      const r3 = await postRun(
        postAgentJson({
          message: "Halo CariLaba",
          mode: "AGENT",
        }),
      );
      expect(r3.status).toBe(202);
      const r3Body = createAgentRunResponseDtoSchema.parse(await r3.json());
      expect(r3Body.conversationId).toBeDefined();
      expect(r3Body.conversationId).not.toBe(conv1Id);
      await scheduler.drain();

      // List conversations chronologically (newest first)
      const listRes = await listConvs(
        new Request("http://localhost:3000/api/agent/conversations?limit=10", {
          method: "GET",
          headers: { cookie: `${SESSION_COOKIE_NAME}=${SESSION_TOKEN_A}` },
        }),
      );
      expect(listRes.status).toBe(200);
      const listBody = listAgentConversationsResponseDtoSchema.parse(await listRes.json());
      expect(listBody.items).toHaveLength(2);
      const conv1Summary = listBody.items.find((c) => c.conversationId === conv1Id);
      expect(conv1Summary?.turnCount).toBe(2);
      expect(conv1Summary?.title).toContain("Apa saja yang aku jual");

      // Restore full conv1 (both turns, user messages, assistant responses, AND structured blocks!)
      const detailRes = await getConv(
        new Request(`http://localhost:3000/api/agent/conversations/${conv1Id}`, {
          method: "GET",
          headers: { cookie: `${SESSION_COOKIE_NAME}=${SESSION_TOKEN_A}` },
        }),
        { params: Promise.resolve({ id: conv1Id }) },
      );
      expect(detailRes.status).toBe(200);
      const detail = agentConversationDetailDtoSchema.parse(await detailRes.json());
      expect(detail.turns).toHaveLength(2);
      expect(detail.turns[0]?.userMessage).toBe("Apa saja yang aku jual sekarang?");
      expect(detail.turns[1]?.userMessage).toBe("Apa beda margin kontribusi dan laba bersih?");
      const turn1Summary = detail.turns[0]?.events.find((e) => e.type === "response_summary");
      expect(turn1Summary?.payload.type).toBe("response_summary");
      if (turn1Summary?.payload.type === "response_summary") {
        expect((turn1Summary.payload.blocks ?? []).length).toBeGreaterThan(0);
      }

      // Cross-workspace isolation: Owner B MUST receive 404 NOT_FOUND
      const crossWsRes = await getConv(
        new Request(`http://localhost:3000/api/agent/conversations/${conv1Id}`, {
          method: "GET",
          headers: { cookie: `${SESSION_COOKIE_NAME}=${SESSION_TOKEN_B}` },
        }),
        { params: Promise.resolve({ id: conv1Id }) },
      );
      expect(crossWsRes.status).toBe(404);

      // PART F: seedDemoShowcase idempotency & rich catalog verification on carilaba_test
      const firstSeed = await seedDemoShowcase(prisma);
      expect(firstSeed.productsReady).toBeGreaterThanOrEqual(24);
      expect(firstSeed.listingsReady).toBeGreaterThanOrEqual(30);

      const secondSeed = await seedDemoShowcase(prisma);
      expect(secondSeed.costsCreated).toBe(0);

      const wsAProducts = await prisma.product.count({
        where: { workspaceId: catalog.workspaceAId, status: "ACTIVE" },
      });
      const wsAListings = await prisma.marketplaceListing.count({
        where: { workspaceId: catalog.workspaceAId, status: "ACTIVE" },
      });
      const incompleteCount = await prisma.productCost.count({
        where: { workspaceId: catalog.workspaceAId, completeness: "INCOMPLETE", cogs: null },
      });
      const estimatedCount = await prisma.productCost.count({
        where: { workspaceId: catalog.workspaceAId, completeness: "ESTIMATED" },
      });
      expect(wsAProducts).toBeGreaterThanOrEqual(25);
      expect(wsAListings).toBeGreaterThanOrEqual(30);
      expect(incompleteCount).toBeGreaterThanOrEqual(3);
      expect(estimatedCount).toBeGreaterThanOrEqual(3);
    });
  },
);
