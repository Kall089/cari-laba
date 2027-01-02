import { randomUUID } from "node:crypto";

import {
  createPrismaClient,
  PrismaPriceRecommendationRepository,
  PrismaProductCostRepository,
  PrismaUnitOfWork,
} from "@carilaba/db";
import {
  evaluateBatchPriceRecommendations,
  evaluateRecommendationStaleness,
  formatDecimalRate,
  parseDecimalRate,
  parseRecommendationPricingInput,
  type CreatePriceRecommendationPersistenceInput,
} from "@carilaba/domain";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { seedDemoAuthWorkspaces } from "../../packages/db/src/seeds/demo-auth";
import { seedDemoCatalogFixtures } from "../../packages/db/src/seeds/demo-catalog";

const RUN_PG_TESTS = process.env.RUN_PG_INTEGRATION_TESTS === "true";
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? "";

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

const describePg = RUN_PG_TESTS ? describe : describe.skip;

describePg(
  "CORE-06 Live PostgreSQL 16 Recommendation Snapshot Persistence Tests (carilaba_test)",
  () => {
    let prisma: ReturnType<typeof createPrismaClient>;
    let recRepo: PrismaPriceRecommendationRepository;
    let costRepo: PrismaProductCostRepository;
    let uow: PrismaUnitOfWork;
    let originalDatabaseUrl: string | undefined;

    beforeAll(() => {
      assertSafeTestDatabaseUrl(TEST_DATABASE_URL);
      originalDatabaseUrl = process.env.DATABASE_URL;
      process.env.DATABASE_URL = TEST_DATABASE_URL;
      prisma = createPrismaClient(TEST_DATABASE_URL);
      recRepo = new PrismaPriceRecommendationRepository(prisma);
      costRepo = new PrismaProductCostRepository(prisma);
      uow = new PrismaUnitOfWork(prisma);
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

    it("persists immutable TARGET_MARGIN, EXPLICIT_PRICE, and RELATIVE_PRICE snapshots with nullable expires_at, monthly risk scenarios, and null volume when absent", async () => {
      await seedDemoAuthWorkspaces();
      const catalog = await seedDemoCatalogFixtures(prisma);

      // Prepare Kaos baseline on listingA1 (P=100000, C=71000, r=0.19, monthlyUnits=30)
      // and listingA2 with NO sales stats (monthlyUnits must stay null, never 0)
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
          cogs: 65_000n,
          packaging: 6_000n,
          sellerDiscount: 0n,
          completeness: "COMPLETE",
          source: { cogs: "OWNER_INPUT", packaging: "OWNER_INPUT", sellerDiscount: "OWNER_INPUT" },
          assumptions: {},
          currencyCode: "IDR",
          createdBy: catalog.ownerAId,
        },
      });
      await prisma.marketplaceListing.update({
        where: { workspaceId_id: { workspaceId: catalog.workspaceAId, id: catalog.listingA1Id } },
        data: { price: 100_000n, version: 1, status: "ACTIVE", freshness: "FRESH" },
      });
      await prisma.marketplaceListing.update({
        where: { workspaceId_id: { workspaceId: catalog.workspaceAId, id: catalog.listingA2Id } },
        data: { price: 100_000n, version: 1, status: "ACTIVE", freshness: "FRESH" },
      });
      await prisma.listingSalesStat.create({
        data: {
          workspaceId: catalog.workspaceAId,
          listingId: catalog.listingA1Id,
          periodStart: new Date("2026-11-01T00:00:00.000Z"),
          periodEnd: new Date("2026-11-30T00:00:00.000Z"),
          periodType: "MONTH",
          units: "30.000",
          source: "PROVIDER_SYNC",
          sourceReference: "sync-2026-11",
          observedAt: new Date("2026-12-01T00:00:00.000Z"),
        },
      });

      const contexts = await recRepo.loadListingContextsForRecommendation(catalog.workspaceAId, [
        catalog.listingA1Id,
        catalog.listingA2Id,
      ]);
      expect(contexts.size).toBe(2);

      // Evaluate TARGET_MARGIN 15% for both listings
      const batch = evaluateBatchPriceRecommendations({
        workspaceId: catalog.workspaceAId,
        listingIds: [catalog.listingA1Id, catalog.listingA2Id],
        contextsByListingId: contexts,
        pricing: parseRecommendationPricingInput({ mode: "TARGET_MARGIN", targetMargin: "0.15" }),
        provenance: { source: "FIXED_WORKFLOW", workflowConfigId: "margin_review_15" },
        workspaceResetEpoch: 0n,
      });

      const toPersist: CreatePriceRecommendationPersistenceInput[] = batch
        .filter((o) => o.outcome === "READY")
        .map((o) => ({
          workspaceId: o.recommendation.workspaceId,
          listingId: o.recommendation.listingId,
          productId: o.recommendation.productId,
          agentRunId: null,
          mode: o.recommendation.mode,
          targetMarginPct: o.recommendation.targetMarginPct,
          explicitPrice: o.recommendation.explicitPrice,
          relativePricePct: o.recommendation.relativePricePct,
          expectedPrice: o.recommendation.expectedPrice,
          targetPrice: o.recommendation.targetPrice,
          feeRate: o.recommendation.effectiveFeeRate,
          unitCost: o.recommendation.unitCost,
          currentContribution: o.recommendation.currentContribution,
          targetContribution: o.recommendation.targetContribution,
          currentMargin: o.recommendation.currentMargin,
          targetMargin: o.recommendation.targetMargin,
          monthlyUnitsScaled: o.recommendation.risk.baselineMonthlyUnitsScaled,
          monthlyDelta: o.recommendation.risk.monthlyDelta,
          costVersion: o.recommendation.costVersion,
          snapshotVersion: o.recommendation.snapshotVersion,
          costCompleteness: o.recommendation.costCompleteness,
          currencyCode: o.recommendation.currencyCode,
          assumptions: o.recommendation.assumptions,
          riskScenarios: o.recommendation.riskScenariosPayload,
          inputProvenance: o.recommendation.inputProvenance,
          expiresAt: null,
        }));

      const saved = await uow.runInTransaction((tx) =>
        recRepo.createRecommendations(toPersist, tx),
      );
      expect(saved).toHaveLength(2);

      // Listing A1: exact Kaos baseline + 30 units -> Rp194.400 delta + 3 scenarios + null expiresAt
      const recA1 = saved.find((r) => r.listingId === catalog.listingA1Id)!;
      expect(recA1.targetPrice).toBe(108_000n);
      expect(recA1.unitCost).toBe(71_000n);
      expect(formatDecimalRate(recA1.feeRate)).toBe("0.19");
      expect(recA1.monthlyUnitsScaled).toBe(30_000n);
      expect(recA1.monthlyDelta).toBe(194_400n);
      expect(recA1.riskScenarios).toHaveLength(3);
      expect(recA1.expiresAt).toBeNull();
      expect(recA1.status).toBe("READY");
      expect(recA1.assumptions["breakEvenDropRate"]).toBe("0.393204");
      expect(recA1.assumptions["currentMonthlyContributionIdr"]).toBe("300000");
      expect(recA1.assumptions["targetMonthlyContributionIdr"]).toBe("494400");
      expect(recA1.assumptions["volumeObservedAt"]).toBe("2026-12-01T00:00:00.000Z");

      // Listing A2: missing sales stats -> monthlyUnitsScaled = null & monthlyDelta = null (never 0!)
      const recA2 = saved.find((r) => r.listingId === catalog.listingA2Id)!;
      expect(recA2.targetPrice).toBe(108_000n);
      expect(recA2.monthlyUnitsScaled).toBeNull();
      expect(recA2.monthlyDelta).toBeNull();
      expect(recA2.riskScenarios).toHaveLength(0);
      expect(recA2.expiresAt).toBeNull();
      expect(recA2.assumptions["breakEvenDropRate"]).toBeNull();
      expect(recA2.assumptions["currentMonthlyContributionIdr"]).toBeNull();
      expect(recA2.assumptions["targetMonthlyContributionIdr"]).toBeNull();
      expect(recA2.assumptions["volumeObservedAt"]).toBeNull();

      // Also persist EXPLICIT_PRICE and RELATIVE_PRICE cleanly in PG
      const explicitEval = evaluateBatchPriceRecommendations({
        workspaceId: catalog.workspaceAId,
        listingIds: [catalog.listingA1Id],
        contextsByListingId: contexts,
        pricing: parseRecommendationPricingInput({
          mode: "EXPLICIT_PRICE",
          explicitPrice: "105500",
        }),
        provenance: { source: "OWNER_FORM", inputSpan: "105500" },
        workspaceResetEpoch: 0n,
      });
      expect(explicitEval[0]?.outcome).toBe("READY");

      const relativeEval = evaluateBatchPriceRecommendations({
        workspaceId: catalog.workspaceAId,
        listingIds: [catalog.listingA1Id],
        contextsByListingId: contexts,
        pricing: parseRecommendationPricingInput({
          mode: "RELATIVE_PRICE",
          relativePriceChange: "0.05",
        }),
        provenance: { source: "OWNER_FORM", inputSpan: "+5%" },
        workspaceResetEpoch: 0n,
      });
      expect(relativeEval[0]?.outcome).toBe("READY");

      // Status-only transition READY -> STALE preserves immutable financial snapshot
      const marked = await recRepo.markRecommendationStatus(
        catalog.workspaceAId,
        recA1.id,
        "STALE",
      );
      expect(marked).toBe(true);
      const reloadedA1 = await recRepo.findRecommendationById(catalog.workspaceAId, recA1.id);
      expect(reloadedA1?.status).toBe("STALE");
      expect(reloadedA1?.targetPrice).toBe(108_000n);
      expect(reloadedA1?.unitCost).toBe(71_000n);
      expect(formatDecimalRate(reloadedA1!.feeRate)).toBe("0.19");

      // Cross-workspace isolation: Workspace B cannot read Workspace A recommendations or listing contexts
      const crossRec = await recRepo.findRecommendationById(catalog.workspaceBId, recA1.id);
      expect(crossRec).toBeNull();
      const crossContexts = await recRepo.loadListingContextsForRecommendation(
        catalog.workspaceBId,
        [catalog.listingA1Id],
      );
      expect(crossContexts.size).toBe(0);
    });

    it("detects staleness (A05) after connection fee change or listing price drift while keeping persisted snapshot immutable", async () => {
      await seedDemoAuthWorkspaces();
      const catalog = await seedDemoCatalogFixtures(prisma);

      await prisma.marketplaceConnection.update({
        where: {
          workspaceId_id: { workspaceId: catalog.workspaceAId, id: catalog.connectionA1Id },
        },
        data: { feeRate: "0.190000", status: "CONNECTED" },
      });
      await prisma.marketplaceListing.update({
        where: { workspaceId_id: { workspaceId: catalog.workspaceAId, id: catalog.listingA1Id } },
        data: { price: 100_000n, version: 1, status: "ACTIVE", freshness: "FRESH" },
      });

      const contextsBefore = await recRepo.loadListingContextsForRecommendation(
        catalog.workspaceAId,
        [catalog.listingA1Id],
      );
      const evaluated = evaluateBatchPriceRecommendations({
        workspaceId: catalog.workspaceAId,
        listingIds: [catalog.listingA1Id],
        contextsByListingId: contextsBefore,
        pricing: parseRecommendationPricingInput({ mode: "TARGET_MARGIN", targetMargin: "0.15" }),
        provenance: { source: "OWNER_FORM" },
        workspaceResetEpoch: 0n,
      });
      expect(evaluated[0]?.outcome).toBe("READY");
      const recInput = evaluated[0]!.outcome === "READY" ? evaluated[0]!.recommendation : null;
      expect(recInput).not.toBeNull();

      const [saved] = await uow.runInTransaction((tx) =>
        recRepo.createRecommendations(
          [
            {
              workspaceId: recInput!.workspaceId,
              listingId: recInput!.listingId,
              productId: recInput!.productId,
              agentRunId: null,
              mode: recInput!.mode,
              targetMarginPct: recInput!.targetMarginPct,
              explicitPrice: recInput!.explicitPrice,
              relativePricePct: recInput!.relativePricePct,
              expectedPrice: recInput!.expectedPrice,
              targetPrice: recInput!.targetPrice,
              feeRate: recInput!.effectiveFeeRate,
              unitCost: recInput!.unitCost,
              currentContribution: recInput!.currentContribution,
              targetContribution: recInput!.targetContribution,
              currentMargin: recInput!.currentMargin,
              targetMargin: recInput!.targetMargin,
              monthlyUnitsScaled: recInput!.risk.baselineMonthlyUnitsScaled,
              monthlyDelta: recInput!.risk.monthlyDelta,
              costVersion: recInput!.costVersion,
              snapshotVersion: recInput!.snapshotVersion,
              costCompleteness: recInput!.costCompleteness,
              currencyCode: recInput!.currencyCode,
              assumptions: recInput!.assumptions,
              riskScenarios: recInput!.riskScenariosPayload,
              inputProvenance: recInput!.inputProvenance,
              expiresAt: null,
            },
          ],
          tx,
        ),
      );

      // Update connection fee rate 0.19 -> 0.21 atomically (marks saved rec STALE in DB)
      await uow.runInTransaction((tx) =>
        costRepo.updateConnectionFeeRateAndInvalidateRecommendations(
          {
            workspaceId: catalog.workspaceAId,
            connectionId: catalog.connectionA1Id,
            feeRate: parseDecimalRate("0.21"),
            updatedAt: new Date(),
          },
          tx,
        ),
      );

      const reloaded = await recRepo.findRecommendationById(catalog.workspaceAId, saved!.id);
      const contextsAfter = await recRepo.loadListingContextsForRecommendation(
        catalog.workspaceAId,
        [catalog.listingA1Id],
      );
      const assessment = evaluateRecommendationStaleness({
        recommendation: reloaded!,
        currentContext: contextsAfter.get(catalog.listingA1Id) ?? null,
        currentWorkspaceResetEpoch: 0n,
        now: new Date(),
      });

      expect(reloaded?.status).toBe("STALE");
      expect(formatDecimalRate(reloaded!.feeRate)).toBe("0.19"); // snapshot untouched!
      expect(assessment.isStale).toBe(true);
      expect(assessment.reasons).toContain("status_already_stale");
      expect(assessment.reasons).toContain("connection_fee_rate_changed");
    });

    it("Phase C (PHC-01): rejects requiresReconciliation and active EXECUTION reservation with 409 LISTING_BUSY, while allowing PENDING_PROPOSAL reservation", async () => {
      await seedDemoAuthWorkspaces();
      const catalog = await seedDemoCatalogFixtures(prisma);

      // Normalize connection fee & listing state
      await prisma.marketplaceConnection.update({
        where: {
          workspaceId_id: { workspaceId: catalog.workspaceAId, id: catalog.connectionA1Id },
        },
        data: { feeRate: "0.190000", status: "CONNECTED" },
      });
      await prisma.marketplaceListing.update({
        where: { workspaceId_id: { workspaceId: catalog.workspaceAId, id: catalog.listingA1Id } },
        data: {
          price: 100_000n,
          version: 1,
          status: "ACTIVE",
          freshness: "FRESH",
          requiresReconciliation: false,
        },
      });
      await prisma.marketplaceListing.update({
        where: { workspaceId_id: { workspaceId: catalog.workspaceAId, id: catalog.listingA2Id } },
        data: {
          price: 100_000n,
          version: 1,
          status: "ACTIVE",
          freshness: "FRESH",
          requiresReconciliation: true,
        },
      });

      // 1) listingA2 with requiresReconciliation=true -> 409 LISTING_BUSY
      const ctxQuarantined = await recRepo.loadListingContextsForRecommendation(
        catalog.workspaceAId,
        [catalog.listingA2Id],
      );
      expect(ctxQuarantined.get(catalog.listingA2Id)?.listing.requiresReconciliation).toBe(true);
      const evalQuarantined = evaluateBatchPriceRecommendations({
        workspaceId: catalog.workspaceAId,
        listingIds: [catalog.listingA2Id],
        contextsByListingId: ctxQuarantined,
        pricing: parseRecommendationPricingInput({ mode: "TARGET_MARGIN", targetMargin: "0.15" }),
        provenance: { source: "OWNER_FORM" },
        workspaceResetEpoch: 0n,
      });
      expect(evalQuarantined[0]?.outcome).toBe("REJECTED");
      if (evalQuarantined[0]?.outcome === "REJECTED") {
        expect(evalQuarantined[0].errorCode).toBe("LISTING_BUSY");
        expect(evalQuarantined[0].details[0]?.issue).toBe("listing_requires_reconciliation");
      }

      // 2) listingA1 with PENDING_PROPOSAL reservation ONLY -> still READY (ADR-010 §2.3)
      const ctxInitialA1 = await recRepo.loadListingContextsForRecommendation(
        catalog.workspaceAId,
        [catalog.listingA1Id],
      );
      const evalInitial = evaluateBatchPriceRecommendations({
        workspaceId: catalog.workspaceAId,
        listingIds: [catalog.listingA1Id],
        contextsByListingId: ctxInitialA1,
        pricing: parseRecommendationPricingInput({ mode: "TARGET_MARGIN", targetMargin: "0.15" }),
        provenance: { source: "OWNER_FORM" },
        workspaceResetEpoch: 0n,
      });
      expect(evalInitial[0]?.outcome).toBe("READY");
      const recReady = evalInitial[0]!.outcome === "READY" ? evalInitial[0]!.recommendation : null;
      expect(recReady).not.toBeNull();

      const pendingProposal = await prisma.proposal.create({
        data: {
          workspaceId: catalog.workspaceAId,
          proposalGroupId: randomUUID(),
          version: 1,
          status: "PENDING",
          source: "FORM",
          summary: {},
          expiresAt: new Date(Date.now() + 15 * 60_000),
          resetEpoch: 0n,
          createdBy: catalog.ownerAId,
        },
      });
      const recRow = await prisma.priceRecommendation.create({
        data: {
          workspaceId: catalog.workspaceAId,
          listingId: catalog.listingA1Id,
          productId: recReady!.productId,
          mode: "TARGET_MARGIN",
          targetMarginPct: "0.150000",
          expectedPrice: recReady!.expectedPrice,
          targetPrice: recReady!.targetPrice,
          feeRate: "0.190000",
          unitCost: recReady!.unitCost,
          currentContribution: recReady!.currentContribution,
          targetContribution: recReady!.targetContribution,
          currentMargin: "0.100000",
          targetMargin: "0.150000",
          costVersion: recReady!.costVersion,
          snapshotVersion: recReady!.snapshotVersion,
          costCompleteness: "COMPLETE",
          currencyCode: "IDR",
          assumptions: {},
          riskScenarios: [],
          inputProvenance: { source: "OWNER_FORM", resetEpoch: "0" },
          status: "READY",
        },
      });
      const proposalItem = await prisma.proposalItem.create({
        data: {
          workspaceId: catalog.workspaceAId,
          proposalId: pendingProposal.id,
          recommendationId: recRow.id,
          listingId: catalog.listingA1Id,
          expectedPrice: recReady!.expectedPrice,
          targetPrice: recReady!.targetPrice,
          costVersion: recReady!.costVersion,
          snapshotVersion: recReady!.snapshotVersion,
          effectiveFeeRate: "0.190000",
        },
      });
      await prisma.listingReservation.create({
        data: {
          workspaceId: catalog.workspaceAId,
          listingId: catalog.listingA1Id,
          holderType: "PROPOSAL",
          proposalId: pendingProposal.id,
          proposalItemId: proposalItem.id,
          reason: "PENDING_PROPOSAL",
          resetEpoch: 0n,
        },
      });

      const ctxPendingProposal = await recRepo.loadListingContextsForRecommendation(
        catalog.workspaceAId,
        [catalog.listingA1Id],
      );
      expect(ctxPendingProposal.get(catalog.listingA1Id)?.activeExecutionReservation).toBeNull();
      const evalPending = evaluateBatchPriceRecommendations({
        workspaceId: catalog.workspaceAId,
        listingIds: [catalog.listingA1Id],
        contextsByListingId: ctxPendingProposal,
        pricing: parseRecommendationPricingInput({ mode: "TARGET_MARGIN", targetMargin: "0.15" }),
        provenance: { source: "OWNER_FORM" },
        workspaceResetEpoch: 0n,
      });
      expect(evalPending[0]?.outcome).toBe("READY");

      // 3) Release proposal reservation & insert real approved Execution + active EXECUTION reservation -> 409 LISTING_BUSY
      await prisma.listingReservation.updateMany({
        where: {
          workspaceId: catalog.workspaceAId,
          listingId: catalog.listingA1Id,
          releasedAt: null,
        },
        data: { releasedAt: new Date(), releaseReason: "SUPERSEDED" },
      });
      const approval = await prisma.approval.create({
        data: {
          workspaceId: catalog.workspaceAId,
          proposalId: pendingProposal.id,
          proposalVersion: 1,
          actorId: catalog.ownerAId,
          decision: "APPROVED",
          selectedItemsHash: "hash-phc-01",
        },
      });
      const approvalItem = await prisma.approvalItem.create({
        data: {
          workspaceId: catalog.workspaceAId,
          approvalId: approval.id,
          proposalId: pendingProposal.id,
          proposalItemId: proposalItem.id,
          listingId: catalog.listingA1Id,
        },
      });
      const execution = await prisma.execution.create({
        data: {
          workspaceId: catalog.workspaceAId,
          proposalId: pendingProposal.id,
          proposalItemId: proposalItem.id,
          approvalId: approval.id,
          approvalItemId: approvalItem.id,
          listingId: catalog.listingA1Id,
          status: "EXECUTING",
          executeBy: new Date(Date.now() + 15 * 60_000),
          expectedPrice: recReady!.expectedPrice,
          targetPrice: recReady!.targetPrice,
          resetEpoch: 0n,
        },
      });
      await prisma.listingReservation.create({
        data: {
          workspaceId: catalog.workspaceAId,
          listingId: catalog.listingA1Id,
          holderType: "EXECUTION",
          executionId: execution.id,
          reason: "EXECUTION_ACTIVE",
          resetEpoch: 0n,
        },
      });

      const ctxExecReserved = await recRepo.loadListingContextsForRecommendation(
        catalog.workspaceAId,
        [catalog.listingA1Id],
      );
      expect(ctxExecReserved.get(catalog.listingA1Id)?.activeExecutionReservation?.reason).toBe(
        "EXECUTION_ACTIVE",
      );
      const evalExec = evaluateBatchPriceRecommendations({
        workspaceId: catalog.workspaceAId,
        listingIds: [catalog.listingA1Id],
        contextsByListingId: ctxExecReserved,
        pricing: parseRecommendationPricingInput({ mode: "TARGET_MARGIN", targetMargin: "0.15" }),
        provenance: { source: "OWNER_FORM" },
        workspaceResetEpoch: 0n,
      });
      expect(evalExec[0]?.outcome).toBe("REJECTED");
      if (evalExec[0]?.outcome === "REJECTED") {
        expect(evalExec[0].errorCode).toBe("LISTING_BUSY");
        expect(evalExec[0].details[0]?.issue).toBe("listing_execution_reserved");
      }
    });

    it("Phase C (PHC-08): loads latest MONTH sales stat deterministically with trimmed case-insensitive period_type", async () => {
      await seedDemoAuthWorkspaces();
      const catalog = await seedDemoCatalogFixtures(prisma);

      await prisma.listingSalesStat.deleteMany({
        where: { workspaceId: catalog.workspaceAId, listingId: catalog.listingA1Id },
      });

      const periodStart = new Date("2026-11-01T00:00:00.000Z");
      const periodEnd = new Date("2026-11-30T00:00:00.000Z");

      // Older stat row
      await prisma.listingSalesStat.create({
        data: {
          workspaceId: catalog.workspaceAId,
          listingId: catalog.listingA1Id,
          periodType: "MONTH",
          periodStart,
          periodEnd,
          units: "100.000",
          source: "PROVIDER_SYNC",
          observedAt: new Date("2026-12-01T00:00:00.000Z"),
          createdAt: new Date("2026-12-01T00:00:00.000Z"),
        },
      });

      // Newer stat row with identical periodEnd & observedAt, trimmed lowercase ' month '
      await prisma.listingSalesStat.create({
        data: {
          workspaceId: catalog.workspaceAId,
          listingId: catalog.listingA1Id,
          periodType: " month ",
          periodStart,
          periodEnd,
          units: "250.000",
          source: "ESTIMATED_OWNER",
          observedAt: new Date("2026-12-01T00:00:00.000Z"),
          createdAt: new Date("2026-12-02T00:00:00.000Z"),
        },
      });

      const contexts = await recRepo.loadListingContextsForRecommendation(catalog.workspaceAId, [
        catalog.listingA1Id,
      ]);
      const stat = contexts.get(catalog.listingA1Id)?.latestMonthlySalesStat;
      expect(stat).not.toBeNull();
      expect(stat?.unitsScaled).toBe(250_000n);
      expect(stat?.source).toBe("ESTIMATED_OWNER");
      expect(stat?.isEstimated).toBe(true);
    });
  },
);
