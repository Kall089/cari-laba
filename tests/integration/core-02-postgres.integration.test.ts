import {
  createPrismaClient,
  mapPrismaErrorToAppError,
  PrismaAgentRunRepository,
  PrismaApprovalRepository,
  PrismaAuditLogRepository,
  PrismaBudgetLedgerRepository,
  PrismaExecutionRepository,
  PrismaIdempotencyRepository,
  PrismaListingReservationRepository,
  PrismaMarketplaceConnectionRepository,
  PrismaMarketplaceListingRepository,
  PrismaOutboxRepository,
  PrismaProductRepository,
  PrismaProposalRepository,
  PrismaRateLimitRepository,
  PrismaRecommendationRepository,
  PrismaUnitOfWork,
} from "@carilaba/db";
import {
  buildAttemptIdempotencyKey,
  formatDecimalRate,
  isAppError,
  toProductCostDto,
  verificationEvidenceSchema,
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
  // Delete strictly in reverse FK dependency order (ON DELETE RESTRICT enforced on every table).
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

describePg("CORE-02 Live PostgreSQL 16 Foundation Integration Tests (carilaba_test)", () => {
  let prisma: ReturnType<typeof createPrismaClient>;
  let uow: PrismaUnitOfWork;
  let connectionRepo: PrismaMarketplaceConnectionRepository;
  let productRepo: PrismaProductRepository;
  let listingRepo: PrismaMarketplaceListingRepository;
  let recRepo: PrismaRecommendationRepository;
  let proposalRepo: PrismaProposalRepository;
  let approvalRepo: PrismaApprovalRepository;
  let executionRepo: PrismaExecutionRepository;
  let reservationRepo: PrismaListingReservationRepository;
  let outboxRepo: PrismaOutboxRepository;
  let auditRepo: PrismaAuditLogRepository;
  let agentRunRepo: PrismaAgentRunRepository;
  let budgetRepo: PrismaBudgetLedgerRepository;
  let idempotencyRepo: PrismaIdempotencyRepository;
  let rateLimitRepo: PrismaRateLimitRepository;

  let originalDatabaseUrl: string | undefined;

  beforeAll(() => {
    assertSafeTestDatabaseUrl(TEST_DATABASE_URL);
    originalDatabaseUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    prisma = createPrismaClient(TEST_DATABASE_URL);
    uow = new PrismaUnitOfWork(prisma);
    connectionRepo = new PrismaMarketplaceConnectionRepository(prisma);
    productRepo = new PrismaProductRepository(prisma);
    listingRepo = new PrismaMarketplaceListingRepository(prisma);
    recRepo = new PrismaRecommendationRepository(prisma);
    proposalRepo = new PrismaProposalRepository(prisma);
    approvalRepo = new PrismaApprovalRepository(prisma);
    executionRepo = new PrismaExecutionRepository(prisma);
    reservationRepo = new PrismaListingReservationRepository(prisma);
    outboxRepo = new PrismaOutboxRepository(prisma);
    auditRepo = new PrismaAuditLogRepository(prisma);
    agentRunRepo = new PrismaAgentRunRepository(prisma);
    budgetRepo = new PrismaBudgetLedgerRepository(prisma);
    idempotencyRepo = new PrismaIdempotencyRepository(prisma);
    rateLimitRepo = new PrismaRateLimitRepository(prisma);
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

  it("enforces DG-2.1 canonical ProductCost, null != 0 preservation, DecimalRate, and CHECK constraints", async () => {
    await seedDemoAuthWorkspaces();
    const catalog = await seedDemoCatalogFixtures(prisma);

    // Complete cost version preserves exact BigInt & null fields through domain DTO
    const completeCost = await productRepo.findLatestCost(
      catalog.workspaceAId,
      catalog.productA1Id,
    );
    expect(completeCost).not.toBeNull();
    const completeDto = toProductCostDto(completeCost);
    expect(completeDto).toMatchObject({
      version: 1,
      completeness: "COMPLETE",
      cogs: "71000",
      packaging: "5000",
      sellerDiscount: "0",
      adsPerUnit: null,
      returnsPerUnit: null,
      otherFixedPerUnit: "0",
      currencyCode: "IDR",
    });

    // Incomplete cost version keeps cogs=null (NEVER coerced to "0")
    const incompleteCost = await productRepo.findLatestCost(
      catalog.workspaceAId,
      catalog.productA2Id,
    );
    expect(incompleteCost?.cogs).toBeNull();
    expect(incompleteCost?.completeness).toBe("INCOMPLETE");
    expect(toProductCostDto(incompleteCost)?.cogs).toBeNull();

    // DB CHECK rejects COMPLETE cost with null cogs
    await expect(
      prisma.productCost.create({
        data: {
          workspaceId: catalog.workspaceAId,
          productId: catalog.productA1Id,
          version: 2,
          cogs: null,
          completeness: "COMPLETE",
        },
      }),
    ).rejects.toThrow();

    // DB CHECK rejects negative cost component
    await expect(
      prisma.productCost.create({
        data: {
          workspaceId: catalog.workspaceAId,
          productId: catalog.productA1Id,
          version: 3,
          cogs: 50_000n,
          packaging: -1n,
          completeness: "COMPLETE",
        },
      }),
    ).rejects.toThrow();

    // Connection feeRate maps losslessly to fixed-point DecimalRate
    const connA1 = await connectionRepo.findById(catalog.workspaceAId, catalog.connectionA1Id);
    expect(connA1?.feeRate).not.toBeNull();
    expect(connA1?.feeRate && formatDecimalRate(connA1.feeRate)).toBe("0.19");
  });

  it("enforces ADR-003 listing partial unique, composite cross-tenant FK rejection, and workspace isolation", async () => {
    await seedDemoAuthWorkspaces();
    const catalog = await seedDemoCatalogFixtures(prisma);

    // ADR-003 partial unique: duplicate (workspace_id, connection_id, external_listing_id) with NULL variant fails
    await expect(
      prisma.marketplaceListing.create({
        data: {
          workspaceId: catalog.workspaceAId,
          connectionId: catalog.connectionA1Id,
          productId: catalog.productA1Id,
          externalListingId: "EXT-SIM-A-KOPI-01",
          externalVariantId: null,
          price: 99_000n,
        },
      }),
    ).rejects.toThrow();

    // Cross-workspace composite FK rejection: Workspace A listing CANNOT reference Workspace B's product
    await expect(
      prisma.marketplaceListing.create({
        data: {
          workspaceId: catalog.workspaceAId,
          connectionId: catalog.connectionA1Id,
          productId: catalog.productB1Id, // belongs to Workspace B!
          externalListingId: "EXT-CROSS-TENANT-ATTEMPT",
          externalVariantId: null,
          price: 99_000n,
        },
      }),
    ).rejects.toThrow();

    // Tenant isolation on repositories: Workspace B cannot read Workspace A's products, listings, or connections
    const crossProduct = await productRepo.findById(catalog.workspaceBId, catalog.productA1Id);
    expect(crossProduct).toBeNull();

    const crossListing = await listingRepo.findById(catalog.workspaceBId, catalog.listingA1Id);
    expect(crossListing).toBeNull();

    const crossConn = await connectionRepo.findById(catalog.workspaceBId, catalog.connectionA1Id);
    expect(crossConn).toBeNull();

    const wsBProducts = await productRepo.list(catalog.workspaceBId, {}, { limit: 20 });
    expect(wsBProducts.items).toHaveLength(1);
    expect(wsBProducts.items[0]?.workspaceId).toBe(catalog.workspaceBId);
  });

  it("enforces DG-2.2 outbox/rate_limits, DG-2.3 single listing_reservations, DG-2.4 uniqueness & audit RESTRICT, and ADR-004 execution_attempts", async () => {
    await seedDemoAuthWorkspaces();
    const catalog = await seedDemoCatalogFixtures(prisma);

    const wsA = catalog.workspaceAId;
    const wsB = catalog.workspaceBId;
    const ownerA = catalog.ownerAId;
    const productA1 = catalog.productA1Id;
    const connA1 = catalog.connectionA1Id;
    const listingA1 = catalog.listingA1Id;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 15 * 60 * 1000);

    const run = await prisma.agentRun.create({
      data: {
        workspaceId: wsA,
        userId: ownerA,
        mode: "FIXED",
        status: "COMPLETED",
        startedAt: now,
        endedAt: now,
      },
    });
    await prisma.agentEvent.create({
      data: {
        workspaceId: wsA,
        runId: run.id,
        seq: 1,
        type: "RUN_STARTED",
        payload: { mode: "FIXED" },
      },
    });
    expect(await agentRunRepo.findById(wsB, run.id)).toBeNull();
    expect(await agentRunRepo.listEventsAfterSeq(wsA, run.id, 0)).toHaveLength(1);

    const rec = await prisma.priceRecommendation.create({
      data: {
        workspaceId: wsA,
        listingId: listingA1,
        productId: productA1,
        agentRunId: run.id,
        mode: "TARGET_MARGIN",
        targetMarginPct: "15.000000",
        expectedPrice: 100_000n,
        targetPrice: 116_000n,
        feeRate: "0.190000",
        unitCost: 76_000n,
        currentContribution: 5_000n,
        targetContribution: 17_960n,
        currentMargin: "0.050000",
        targetMargin: "0.154828",
        costVersion: 1,
        snapshotVersion: 1,
        costCompleteness: "COMPLETE",
        expiresAt,
      },
    });
    expect((await recRepo.findById(wsA, rec.id))?.targetPrice).toBe(116_000n);
    expect(await recRepo.findById(wsB, rec.id)).toBeNull();

    const proposalGroupId = "70000000-0000-4000-8000-000000000001";
    const proposal = await prisma.proposal.create({
      data: {
        workspaceId: wsA,
        proposalGroupId,
        version: 1,
        status: "APPROVED",
        source: "FIXED_FLOW",
        createdBy: ownerA,
        agentRunId: run.id,
        expiresAt,
        resetEpoch: 0n,
      },
    });
    const proposalItem = await prisma.proposalItem.create({
      data: {
        workspaceId: wsA,
        proposalId: proposal.id,
        recommendationId: rec.id,
        listingId: listingA1,
        expectedPrice: 100_000n,
        targetPrice: 116_000n,
        costVersion: 1,
        snapshotVersion: 1,
        effectiveFeeRate: "0.190000",
      },
    });
    expect((await proposalRepo.findById(wsA, proposal.id))?.version).toBe(1);
    expect(await proposalRepo.listItems(wsA, proposal.id)).toHaveLength(1);

    // DG-2.4: UNIQUE (workspace_id, recommendation_id) prevents reusing a recommendation across proposals
    const proposal2 = await prisma.proposal.create({
      data: {
        workspaceId: wsA,
        proposalGroupId,
        version: 2,
        status: "PENDING",
        source: "FORM",
        createdBy: ownerA,
        supersedesId: proposal.id,
        expiresAt,
        resetEpoch: 0n,
      },
    });
    await expect(
      prisma.proposalItem.create({
        data: {
          workspaceId: wsA,
          proposalId: proposal2.id,
          recommendationId: rec.id, // duplicate recommendationId!
          listingId: listingA1,
          expectedPrice: 100_000n,
          targetPrice: 116_000n,
          costVersion: 1,
          snapshotVersion: 1,
          effectiveFeeRate: "0.190000",
        },
      }),
    ).rejects.toThrow();

    const approval = await prisma.approval.create({
      data: {
        workspaceId: wsA,
        proposalId: proposal.id,
        proposalVersion: 1,
        actorId: ownerA,
        decision: "APPROVED",
        selectedItemsHash: "sha256:canonical-selected-items",
      },
    });
    expect((await approvalRepo.findByProposalId(wsA, proposal.id))?.decision).toBe("APPROVED");

    const approvalItem = await prisma.approvalItem.create({
      data: {
        workspaceId: wsA,
        approvalId: approval.id,
        proposalId: proposal.id,
        proposalItemId: proposalItem.id,
        listingId: listingA1,
      },
    });

    const execution = await prisma.execution.create({
      data: {
        workspaceId: wsA,
        proposalId: proposal.id,
        proposalItemId: proposalItem.id,
        approvalId: approval.id,
        approvalItemId: approvalItem.id,
        listingId: listingA1,
        status: "VERIFIED",
        attempts: 1,
        canRetry: false,
        executeBy: expiresAt,
        expectedPrice: 100_000n,
        targetPrice: 116_000n,
        readBackPrice: 116_000n,
        readBackAt: now,
        resetEpoch: 0n,
      },
    });
    expect((await executionRepo.findById(wsA, execution.id))?.status).toBe("VERIFIED");
    expect(await executionRepo.findById(wsB, execution.id)).toBeNull();

    // ADR-004: ExecutionAttempt + strict VerificationEvidence + CHECK attempt_number BETWEEN 1 AND 3
    const validEvidence = verificationEvidenceSchema.parse({
      source: "ADAPTER_GET_PRICE",
      listingId: listingA1,
      connectionId: connA1,
      observedPrice: "116000",
      expectedPrice: "100000",
      targetPrice: "116000",
      observedAt: now.toISOString(),
      providerRequestId: "sim-a-req-001",
      resetEpochObserved: 0,
      comparisonResult: "MATCHED_TARGET",
      reason: "Read-back matched approved target price.",
    });

    await prisma.executionAttempt.create({
      data: {
        workspaceId: wsA,
        executionId: execution.id,
        attemptNumber: 1,
        triggerType: "INITIAL",
        idempotencyKey: buildAttemptIdempotencyKey(execution.id, 1),
        status: "VERIFIED",
        expectedPrice: 100_000n,
        targetPrice: 116_000n,
        observedPriceBefore: 100_000n,
        observedPriceAfter: 116_000n,
        providerRequestId: "sim-a-req-001",
        providerHttpStatus: 200,
        readBackAt: now,
        verificationEvidence: validEvidence,
      },
    });

    const attempts = await executionRepo.listAttempts(wsA, execution.id);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]?.verificationEvidence?.comparisonResult).toBe("MATCHED_TARGET");

    // 4th attempt MUST be rejected by PostgreSQL CHECK constraint
    await expect(
      prisma.executionAttempt.create({
        data: {
          workspaceId: wsA,
          executionId: execution.id,
          attemptNumber: 4,
          triggerType: "MANUAL_RETRY",
          idempotencyKey: `${execution.id}:4`,
          status: "STARTED",
          expectedPrice: 100_000n,
          targetPrice: 116_000n,
        },
      }),
    ).rejects.toThrow();

    // DG-2.3: Single authoritative listing_reservations partial unique WHERE released_at IS NULL
    const res1 = await prisma.listingReservation.create({
      data: {
        workspaceId: wsA,
        listingId: listingA1,
        holderType: "EXECUTION",
        proposalId: proposal.id,
        proposalItemId: proposalItem.id,
        executionId: execution.id,
        reason: "EXECUTION_ACTIVE",
        resetEpoch: 0n,
      },
    });
    expect((await reservationRepo.findActiveByListing(wsA, listingA1))?.id).toBe(res1.id);
    expect(await reservationRepo.findActiveByListing(wsB, listingA1)).toBeNull();

    // Competing active reservation for same (workspace_id, listing_id) MUST fail -> mapped to 409 LISTING_BUSY
    let duplicateReservationErr: unknown = null;
    try {
      await prisma.listingReservation.create({
        data: {
          workspaceId: wsA,
          listingId: listingA1,
          holderType: "PROPOSAL",
          proposalId: proposal2.id,
          proposalItemId: proposalItem.id,
          reason: "PENDING_PROPOSAL",
          resetEpoch: 0n,
        },
      });
    } catch (err) {
      duplicateReservationErr = err;
    }
    expect(duplicateReservationErr).not.toBeNull();
    expect(mapPrismaErrorToAppError(duplicateReservationErr).code).toBe("LISTING_BUSY");

    // Releasing reservation #1 unlocks acquiring a new reservation #2 cleanly
    await prisma.listingReservation.update({
      where: { id: res1.id },
      data: { releasedAt: now, releaseReason: "VERIFIED" },
    });
    expect(await reservationRepo.findActiveByListing(wsA, listingA1)).toBeNull();

    const res2 = await prisma.listingReservation.create({
      data: {
        workspaceId: wsA,
        listingId: listingA1,
        holderType: "EXECUTION",
        executionId: execution.id,
        reason: "UNKNOWN_RECONCILING",
        resetEpoch: 0n,
      },
    });
    expect((await reservationRepo.findActiveByListing(wsA, listingA1))?.id).toBe(res2.id);

    // DG-2.2: Single outbox table + UNIQUE (workspace_id, event_id) + generic rate_limits
    const outbox = await prisma.outboxEvent.create({
      data: {
        workspaceId: wsA,
        executionId: execution.id,
        type: "PRICE_EXECUTION_REQUESTED",
        payload: { executionId: execution.id },
        status: "PENDING",
      },
    });
    expect((await outboxRepo.findByEventId(wsA, outbox.eventId))?.type).toBe(
      "PRICE_EXECUTION_REQUESTED",
    );
    expect(await outboxRepo.findByEventId(wsB, outbox.eventId)).toBeNull();

    await prisma.rateLimit.create({
      data: {
        key: "api:sync:hashed-key",
        windowStart: now,
        count: 1,
        expiresAt,
      },
    });
    expect((await rateLimitRepo.findWindow("api:sync:hashed-key", now))?.count).toBe(1);

    // IdempotencyRecord & GeminiBudgetPeriod adapters
    await prisma.idempotencyRecord.create({
      data: {
        workspaceId: wsA,
        actorId: ownerA,
        operation: "APPROVE_PROPOSAL",
        idempotencyKey: "idem-key-001",
        requestHash: "sha256:req-001",
        status: "COMPLETED",
        expiresAt,
      },
    });
    expect((await idempotencyRepo.find(wsA, "APPROVE_PROPOSAL", "idem-key-001"))?.status).toBe(
      "COMPLETED",
    );

    await prisma.geminiBudgetPeriod.create({
      data: {
        billingProject: "carilaba-mvp",
        billingMonth: new Date("2026-12-01T00:00:00.000Z"),
        budgetLimitMicroUsd: 9_000_000n,
        reservedMicroUsd: 100_000n,
        actualMicroUsd: 50_000n,
        status: "OPEN",
      },
    });
    expect((await budgetRepo.findPeriod("carilaba-mvp", "2026-12"))?.capMicrosUsd).toBe(9_000_000n);

    // DG-2.4: audit_logs.actor_id -> users(id) ON DELETE RESTRICT preserves audit history
    const auditOnlyUser = await prisma.user.create({
      data: {
        email: "audit-actor-restrict@demo.carilaba.local",
        emailNormalized: "audit-actor-restrict@demo.carilaba.local",
        passwordHash: "scrypt$16384$8$5$00000000000000000000000000000000$00",
        status: "ACTIVE",
      },
    });
    const audit = await auditRepo.append({
      workspaceId: wsA,
      actorType: "USER",
      actorId: auditOnlyUser.id,
      event: "PROPOSAL_APPROVED",
      entityType: "Proposal",
      entityId: proposal.id,
      proposalId: proposal.id,
      executionId: execution.id,
      version: 1,
      payloadRedacted: { actorRole: "OWNER", actorType: "USER" },
      correlationId: "80000000-0000-4000-8000-000000000001",
      resetEpoch: 0n,
    });
    expect(audit.actorId).toBe(auditOnlyUser.id);
    await expect(prisma.user.delete({ where: { id: auditOnlyUser.id } })).rejects.toThrow(
      /audit_logs_actor_id_fkey/,
    );
  });

  it("enforces UnitOfWork atomic rollback on error and atomic commit on success", async () => {
    await seedDemoAuthWorkspaces();
    const catalog = await seedDemoCatalogFixtures(prisma);

    await expect(
      uow.runInTransaction(async (tx) => {
        await auditRepo.append(
          {
            workspaceId: catalog.workspaceAId,
            actorType: "SYSTEM",
            actorId: null,
            event: "TX_SHOULD_ROLLBACK",
            entityType: null,
            entityId: null,
            proposalId: null,
            executionId: null,
            version: null,
            payloadRedacted: {},
            correlationId: null,
            resetEpoch: 0n,
          },
          tx,
        );
        throw new Error("Simulated failure inside transaction");
      }),
    ).rejects.toThrow();

    const afterRollback = await auditRepo.listByWorkspace(catalog.workspaceAId, { limit: 10 });
    expect(afterRollback.items).toHaveLength(0);

    await uow.runInTransaction(async (tx) => {
      await auditRepo.append(
        {
          workspaceId: catalog.workspaceAId,
          actorType: "WORKER",
          actorId: null,
          event: "TX_COMMITTED",
          entityType: null,
          entityId: null,
          proposalId: null,
          executionId: null,
          version: null,
          payloadRedacted: { ok: true },
          correlationId: null,
          resetEpoch: 0n,
        },
        tx,
      );
    });

    const afterCommit = await auditRepo.listByWorkspace(catalog.workspaceAId, { limit: 10 });
    expect(afterCommit.items).toHaveLength(1);
    expect(afterCommit.items[0]?.event).toBe("TX_COMMITTED");
  });

  it("proves demo catalog seed idempotency against live PostgreSQL without duplication", async () => {
    await seedDemoAuthWorkspaces();
    const first = await seedDemoCatalogFixtures(prisma);
    const second = await seedDemoCatalogFixtures(prisma);

    expect(first).toEqual(second);
    expect(await prisma.marketplaceConnection.count()).toBe(3);
    expect(await prisma.product.count()).toBe(3);
    expect(await prisma.productCost.count()).toBe(2);
    expect(await prisma.marketplaceListing.count()).toBe(3);
  });

  it("fails closed without leaking raw input when PostgreSQL stores non-IDR currency_code in product_costs or marketplace_listings", async () => {
    await seedDemoAuthWorkspaces();
    const catalog = await seedDemoCatalogFixtures(prisma);

    // Insert a non-IDR cost version directly into PostgreSQL CHAR(3) column
    await prisma.productCost.create({
      data: {
        workspaceId: catalog.workspaceAId,
        productId: catalog.productA1Id,
        version: 2,
        cogs: 71_000n,
        completeness: "COMPLETE",
        currencyCode: "USD",
      },
    });

    let costErr: unknown = null;
    try {
      await productRepo.findLatestCost(catalog.workspaceAId, catalog.productA1Id);
    } catch (error) {
      costErr = error;
    }
    expect(isAppError(costErr)).toBe(true);
    if (isAppError(costErr)) {
      expect(costErr.code).toBe("INTERNAL_ERROR");
      expect(costErr.statusCode).toBe(500);
      expect(costErr.category).toBe("PERSISTENCE");
      expect(JSON.stringify(costErr.toPublicBody())).not.toContain("USD");
      expect(JSON.stringify(costErr.toPublicBody())).not.toContain("product_costs");
    }

    // Insert a non-IDR marketplace listing directly into PostgreSQL CHAR(3) column
    const nonIdrListing = await prisma.marketplaceListing.create({
      data: {
        workspaceId: catalog.workspaceAId,
        connectionId: catalog.connectionA1Id,
        productId: catalog.productA1Id,
        externalListingId: "EXT-SIM-A-NON-IDR-01",
        externalVariantId: null,
        price: 100_000n,
        currencyCode: "SGD",
      },
    });

    let listingErr: unknown = null;
    try {
      await listingRepo.findById(catalog.workspaceAId, nonIdrListing.id);
    } catch (error) {
      listingErr = error;
    }
    expect(isAppError(listingErr)).toBe(true);
    if (isAppError(listingErr)) {
      expect(listingErr.code).toBe("INTERNAL_ERROR");
      expect(listingErr.statusCode).toBe(500);
      expect(listingErr.category).toBe("PERSISTENCE");
      expect(JSON.stringify(listingErr.toPublicBody())).not.toContain("SGD");
      expect(JSON.stringify(listingErr.toPublicBody())).not.toContain("marketplace_listings");
    }

    // Existing valid IDR listing remains completely unaffected
    const validListing = await listingRepo.findById(catalog.workspaceAId, catalog.listingA1Id);
    expect(validListing?.currencyCode).toBe("IDR");
  });
});
