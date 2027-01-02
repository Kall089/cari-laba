import {
  AppError,
  parseDecimalRate,
  type ActorContext,
  type ListingProviderConstraintPort,
  type ProposalPersistencePort,
  type ProposalPreReviseSnapshot,
  type RecommendationListingContext,
  type TransactionScope,
  type UnitOfWork,
} from "@carilaba/domain";
import { describe, expect, it, vi } from "vitest";

import { ProposalService } from "./proposal-service";

const WS_A = "20000000-0000-4000-8000-000000000001";
const USER_A = "10000000-0000-4000-8000-000000000001";
const PROPOSAL_1 = "40000000-0000-4000-8000-000000000001";
const PROPOSAL_2 = "40000000-0000-4000-8000-000000000002";
const GROUP_1 = "41000000-0000-4000-8000-000000000001";
const LISTING_1 = "30000000-0000-4000-8000-000000000001";
const LISTING_2 = "30000000-0000-4000-8000-000000000002";
const LISTING_OTHER = "30000000-0000-4000-8000-000000000099";
const PRODUCT_1 = "50000000-0000-4000-8000-000000000001";
const CONN_1 = "60000000-0000-4000-8000-000000000001";
const REC_1 = "70000000-0000-4000-8000-000000000001";
const REC_2 = "70000000-0000-4000-8000-000000000002";
const RUN_1 = "80000000-0000-4000-8000-000000000001";

const NOW = new Date("2026-12-21T10:00:00.000Z");

function makeActor(overrides: Partial<ActorContext> = {}): ActorContext {
  return {
    userId: USER_A,
    userEmail: "owner@demo.carilaba.local",
    workspaceId: WS_A,
    workspaceName: "Demo UMKM Alpha",
    isDemoWorkspace: true,
    resetEpoch: 1n,
    resetState: "ACTIVE",
    sessionId: "90000000-0000-4000-8000-000000000001",
    role: "OWNER",
    geminiConsentAt: null,
    geminiConsentRevokedAt: null,
    geminiConsentPolicyVersion: null,
    ...overrides,
  };
}

function makeListingContext(listingId: string, price: bigint): RecommendationListingContext {
  return {
    listing: {
      id: listingId,
      workspaceId: WS_A,
      connectionId: CONN_1,
      productId: PRODUCT_1,
      externalListingId: `EXT-${listingId.slice(-2)}`,
      externalVariantId: null,
      variantLabel: null,
      title: "Kopi Arabika 250g",
      price,
      currencyCode: "IDR",
      status: "ACTIVE",
      version: 1,
      freshness: "FRESH",
      observedAt: NOW,
    },
    product: {
      id: PRODUCT_1,
      workspaceId: WS_A,
      name: "Kopi Arabika 250g",
      unit: "pcs",
      status: "ACTIVE",
    },
    connection: {
      id: CONN_1,
      workspaceId: WS_A,
      provider: "simulator-a",
      displayName: "Toko A",
      isSimulator: true,
      status: "CONNECTED",
      feeRate: parseDecimalRate("0.15", "feeRate"),
      capabilities: ["LIST_PRODUCTS", "GET_PRICE", "UPDATE_PRICE"],
    },
    latestCost: {
      id: "55000000-0000-4000-8000-000000000001",
      workspaceId: WS_A,
      productId: PRODUCT_1,
      version: 1,
      cogs: 60_000n,
      packaging: 5_000n,
      sellerDiscount: 0n,
      adsPerUnit: 5_000n,
      returnsPerUnit: 0n,
      otherFixedPerUnit: 0n,
      completeness: "COMPLETE",
      source: { cogs: "MANUAL" },
      assumptions: {},
      currencyCode: "IDR",
      createdBy: USER_A,
      createdAt: NOW,
    },
    latestMonthlySalesStat: {
      id: "66000000-0000-4000-8000-000000000001",
      workspaceId: WS_A,
      listingId,
      periodStart: "2026-11-01",
      periodEnd: "2026-11-30",
      periodType: "MONTH",
      unitsScaled: 30_000n, // 30 units/month
      source: "SIMULATOR_FIXTURE",
      sourceReference: "fixture-v1",
      observedAt: NOW,
      isEstimated: false,
    },
  };
}

function makePreReviseSnapshot(): ProposalPreReviseSnapshot {
  return {
    proposal: {
      id: PROPOSAL_1,
      workspaceId: WS_A,
      proposalGroupId: GROUP_1,
      version: 1,
      status: "PENDING",
      source: "FIXED_FLOW",
      agentRunId: RUN_1,
      expiresAt: new Date(NOW.getTime() + 10 * 60_000),
      resetEpoch: 1n,
    },
    items: [
      {
        proposalItemId: "42000000-0000-4000-8000-000000000001",
        listingId: LISTING_1,
        recommendationId: REC_1,
        expectedPrice: 100_000n,
        targetPrice: 110_000n,
        costVersion: 1,
        snapshotVersion: 1,
        effectiveFeeRate: parseDecimalRate("0.15", "feeRate"),
        context: makeListingContext(LISTING_1, 100_000n),
      },
      {
        proposalItemId: "42000000-0000-4000-8000-000000000002",
        listingId: LISTING_2,
        recommendationId: REC_2,
        expectedPrice: 100_000n,
        targetPrice: 112_000n,
        costVersion: 1,
        snapshotVersion: 1,
        effectiveFeeRate: parseDecimalRate("0.15", "feeRate"),
        context: makeListingContext(LISTING_2, 100_000n),
      },
    ],
  };
}

function makeStubRepo(overrides: Partial<ProposalPersistencePort> = {}): ProposalPersistencePort {
  return {
    createProposalFromRecommendations: vi.fn(),
    expireProposalIfPastDeadline: vi.fn(async () => ({ found: true, isExpired: false })),
    findIdempotencyRecord: vi.fn(async () => null),
    rejectProposal: vi.fn(),
    loadPreReviseSnapshot: vi.fn(async () => makePreReviseSnapshot()),
    commitRevisedProposal: vi.fn(),
    listProposals: vi.fn(async () => ({ rows: [], hasMore: false })),
    getProposalDetail: vi.fn(async () => null),
    loadSummaryData: vi.fn(async () => ({
      runId: null,
      initialRunRecommendations: [],
      proposalVersions: [],
      counters: {
        pendingProposalCount: 0,
        incompleteCostCount: 0,
        lowMarginListingCount: 0,
        freshness: "FRESH" as const,
      },
    })),
    ...overrides,
  };
}

describe("CORE-09 ProposalService unit tests", () => {
  it("fetches read-only provider constraints strictly OUTSIDE runInTransaction during revise (D01)", async () => {
    let insideTx = false;
    const txCalls: string[] = [];

    const unitOfWork: UnitOfWork = {
      runInTransaction: vi.fn(async (work) => {
        insideTx = true;
        txCalls.push("tx_start");
        try {
          return await work({} as TransactionScope);
        } finally {
          insideTx = false;
          txCalls.push("tx_end");
        }
      }),
    };

    const providerConstraintPort: ListingProviderConstraintPort = {
      getListingPriceConstraints: vi.fn(async () => {
        expect(insideTx).toBe(false);
        txCalls.push("provider_read");
        return {
          minPrice: 50_000n,
          maxPrice: 500_000n,
          priceStep: 500n,
          currencyCode: "IDR" as const,
          observedAt: NOW,
          source: "PROVIDER_ADAPTER" as const,
        };
      }),
    };

    const repo = makeStubRepo({
      commitRevisedProposal: vi.fn(async (input) => {
        expect(insideTx).toBe(true);
        const snap = makePreReviseSnapshot();
        const items = snap.items.map((item) => {
          const evalResult = input.evaluateItem({
            listingId: item.listingId,
            context: {
              ...item.context!,
              providerConstraints: input.providerConstraintsByListingId.get(item.listingId) ?? null,
            },
            requestedPrice: input.targetPriceByListingId.get(item.listingId)!,
            isChanged: input.changedListingIds.has(item.listingId),
          });
          // Verify revised recommendations set agentRunId: null to preserve CP06-F05 & potensiAwal
          expect(evalResult.persistenceInput.agentRunId).toBeNull();
          return {
            ...evalResult.responseItem,
            recommendationId: item.recommendationId,
          };
        });

        return {
          oldProposalId: PROPOSAL_1,
          newProposalId: PROPOSAL_2,
          proposalGroupId: GROUP_1,
          version: 2,
          status: "PENDING" as const,
          items,
          summary: { potentialMonthlyDelta: "500000", currencyCode: "IDR" as const },
          expiresAt: new Date(NOW.getTime() + 15 * 60_000).toISOString(),
        };
      }),
    });

    const service = new ProposalService({
      proposalRepo: repo,
      unitOfWork,
      providerConstraintPort,
      now: () => NOW,
    });

    const result = await service.reviseProposal(
      makeActor(),
      PROPOSAL_1,
      {
        version: 1,
        changes: [{ listingId: LISTING_1, price: "108500" }], // explicit non-1000 multiple preserved!
      },
      { correlationId: "corr-1" },
    );

    expect(result.version).toBe(2);
    expect(result.items[0]?.targetPrice).toBe("108500"); // EXPLICIT_PRICE never silently rounded!
    expect(result.items[1]?.targetPrice).toBe("112000"); // Carried forward item revalidated
    expect(txCalls).toEqual(["provider_read", "provider_read", "tx_start", "tx_end"]);
  });

  it("aborts all-or-nothing revise when 1 item violates ±30% guardrail or is outside proposal (CF05)", async () => {
    const unitOfWork: UnitOfWork = {
      runInTransaction: vi.fn(async (work) => work({} as TransactionScope)),
    };

    const repo = makeStubRepo({
      commitRevisedProposal: vi.fn(async (input) => {
        const snap = makePreReviseSnapshot();
        for (const item of snap.items) {
          input.evaluateItem({
            listingId: item.listingId,
            context: item.context!,
            requestedPrice: input.targetPriceByListingId.get(item.listingId)!,
            isChanged: input.changedListingIds.has(item.listingId),
          });
        }
        throw new Error("should not reach commit");
      }),
    });

    const service = new ProposalService({
      proposalRepo: repo,
      unitOfWork,
      providerConstraintPort: null,
      now: () => NOW,
    });

    // Listing outside proposal -> 400 VALIDATION_ERROR before even starting TX
    await expect(
      service.reviseProposal(
        makeActor(),
        PROPOSAL_1,
        {
          version: 1,
          changes: [{ listingId: LISTING_OTHER, price: "108000" }],
        },
        { correlationId: "corr-2" },
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR", statusCode: 400 });
    expect(unitOfWork.runInTransaction).not.toHaveBeenCalled();

    // Item 1 valid, item 2 violates +30% (>130_000 on 100_000) -> 422 PRICE_BOUND aborts all
    await expect(
      service.reviseProposal(
        makeActor(),
        PROPOSAL_1,
        {
          version: 1,
          changes: [
            { listingId: LISTING_1, price: "108000" },
            { listingId: LISTING_2, price: "145000" },
          ],
        },
        { correlationId: "corr-3" },
      ),
    ).rejects.toMatchObject({ code: "PRICE_BOUND", statusCode: 422 });
  });

  it("commits lazy expiry BEFORE throwing 410 EXPIRED on reject & revise", async () => {
    const unitOfWork: UnitOfWork = {
      runInTransaction: vi.fn(),
    };
    const repo = makeStubRepo({
      expireProposalIfPastDeadline: vi.fn(async () => ({ found: true, isExpired: true })),
    });

    const service = new ProposalService({
      proposalRepo: repo,
      unitOfWork,
      providerConstraintPort: null,
      now: () => NOW,
    });

    await expect(
      service.rejectProposal(makeActor(), PROPOSAL_1, { version: 1 }, { correlationId: "c-exp-1" }),
    ).rejects.toMatchObject({ code: "EXPIRED", statusCode: 410 });

    await expect(
      service.reviseProposal(
        makeActor(),
        PROPOSAL_1,
        { version: 1, changes: [{ listingId: LISTING_1, price: "108000" }] },
        { correlationId: "c-exp-2" },
      ),
    ).rejects.toMatchObject({ code: "EXPIRED", statusCode: 410 });

    expect(unitOfWork.runInTransaction).not.toHaveBeenCalled();
  });

  it("enforces Idempotency-Key replay and 409 IDEMPOTENCY_CONFLICT on reject (D02)", async () => {
    const cachedResponse = {
      proposalId: PROPOSAL_1,
      version: 1,
      status: "REJECTED" as const,
      rejectedAt: NOW.toISOString(),
    };

    let storedHash: string | null = null;
    const repo = makeStubRepo({
      findIdempotencyRecord: vi.fn(async () =>
        storedHash
          ? {
              requestHash: storedHash,
              status: "COMPLETED" as const,
              responseSnapshot: cachedResponse as never,
            }
          : null,
      ),
      rejectProposal: vi.fn(async (input) => {
        storedHash = input.requestHash;
        return cachedResponse;
      }),
    });
    const unitOfWork: UnitOfWork = {
      runInTransaction: vi.fn(async (work) => work({} as TransactionScope)),
    };

    const service = new ProposalService({
      proposalRepo: repo,
      unitOfWork,
      providerConstraintPort: null,
      now: () => NOW,
    });

    const first = await service.rejectProposal(
      makeActor(),
      PROPOSAL_1,
      { version: 1 },
      { correlationId: "c1", idempotencyKey: "reject-key-1" },
    );
    expect(first).toEqual(cachedResponse);

    // Same key + same payload -> replay cached without touching TX
    const replay = await service.rejectProposal(
      makeActor(),
      PROPOSAL_1,
      { version: 1 },
      { correlationId: "c2", idempotencyKey: "reject-key-1" },
    );
    expect(replay).toEqual(cachedResponse);
    expect(unitOfWork.runInTransaction).toHaveBeenCalledTimes(1);

    // Same key + different version -> 409 IDEMPOTENCY_CONFLICT
    await expect(
      service.rejectProposal(
        makeActor(),
        PROPOSAL_1,
        { version: 2 },
        { correlationId: "c3", idempotencyKey: "reject-key-1" },
      ),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT", statusCode: 409 });
  });

  it("computes GET /api/summary without double-counting superseded versions and excludes UNVERIFIED from terbukti (CF08)", async () => {
    const repo = makeStubRepo({
      loadSummaryData: vi.fn(async () => ({
        runId: RUN_1,
        initialRunRecommendations: [
          {
            listingId: LISTING_1,
            expectedPrice: 100_000n,
            targetPrice: 110_000n,
            status: "READY",
            expiresAt: null,
            monthlyDelta: 300_000n,
          },
          {
            listingId: LISTING_2,
            expectedPrice: 100_000n,
            targetPrice: 110_000n,
            status: "READY",
            expiresAt: null,
            monthlyDelta: 200_000n,
          },
        ],
        proposalVersions: [
          {
            proposalId: PROPOSAL_1,
            proposalGroupId: GROUP_1,
            version: 1,
            status: "SUPERSEDED" as const,
            expiresAt: new Date(NOW.getTime() + 10 * 60_000),
            agentRunId: RUN_1,
            items: [
              { listingId: LISTING_1, monthlyDelta: 300_000n },
              { listingId: LISTING_2, monthlyDelta: 200_000n },
            ],
            approvalItems: [],
          },
          {
            proposalId: PROPOSAL_2,
            proposalGroupId: GROUP_1,
            version: 2,
            status: "APPROVED" as const,
            expiresAt: new Date(NOW.getTime() + 10 * 60_000),
            agentRunId: RUN_1,
            items: [
              { listingId: LISTING_1, monthlyDelta: 250_000n },
              { listingId: LISTING_2, monthlyDelta: 150_000n },
            ],
            approvalItems: [
              {
                listingId: LISTING_1,
                monthlyDelta: 250_000n,
                executionStatus: "VERIFIED" as const,
              },
              {
                listingId: LISTING_2,
                monthlyDelta: 150_000n,
                executionStatus: "UNVERIFIED" as const,
              },
            ],
          },
        ],
        counters: {
          pendingProposalCount: 0,
          incompleteCostCount: 1,
          lowMarginListingCount: 2,
          freshness: "FRESH" as const,
        },
      })),
    });

    const service = new ProposalService({
      proposalRepo: repo,
      unitOfWork: { runInTransaction: vi.fn() },
      providerConstraintPort: null,
      now: () => NOW,
    });

    const summary = await service.getSummary(makeActor(), { runId: RUN_1 });
    expect(summary.potensiAwal).toBe("500000");
    expect(summary.potensi).toBe("400000");
    expect(summary.disetujui).toBe("400000");
    expect(summary.terbukti).toBe("250000"); // UNVERIFIED never counted as terbukti!
    expect(summary.incompleteCostCount).toBe(1);
    expect(summary.lowMarginListingCount).toBe(2);
    expect(summary.isSensitivitySimulation).toBe(true);
  });

  it("blocks mutations when workspace is RESETTING (409 RESET_BUSY)", async () => {
    const service = new ProposalService({
      proposalRepo: makeStubRepo(),
      unitOfWork: { runInTransaction: vi.fn() },
      providerConstraintPort: null,
      now: () => NOW,
    });

    await expect(
      service.rejectProposal(
        makeActor({ resetState: "RESETTING" }),
        PROPOSAL_1,
        { version: 1 },
        { correlationId: "c-reset" },
      ),
    ).rejects.toBeInstanceOf(AppError);
  });

  it("re-samples timestamp after outbound provider constraint reads and rejects with 410 EXPIRED if proposal expired mid-flight (PHE-A07)", async () => {
    let currentTime = new Date(NOW.getTime() + 14 * 60_000 + 55_000); // 5s before expiresAt
    const unitOfWork: UnitOfWork = {
      runInTransaction: vi.fn(async (work) => work({} as TransactionScope)),
    };
    const providerConstraintPort: ListingProviderConstraintPort = {
      getListingPriceConstraints: vi.fn(async () => {
        // Simulate 10s outbound provider HTTP latency crossing expiresAt
        currentTime = new Date(NOW.getTime() + 15 * 60_000 + 5_000);
        return {
          minPrice: 50_000n,
          maxPrice: 300_000n,
          priceStep: 500n,
          currencyCode: "IDR" as const,
          observedAt: currentTime,
          source: "PROVIDER_ADAPTER" as const,
        };
      }),
    };
    const repo = makeStubRepo({
      expireProposalIfPastDeadline: vi.fn(async (_ws, _id, _actor, _epoch, _corr, checkNow) => ({
        found: true,
        isExpired: checkNow.getTime() >= NOW.getTime() + 15 * 60_000,
      })),
    });

    const service = new ProposalService({
      proposalRepo: repo,
      unitOfWork,
      providerConstraintPort,
      now: () => currentTime,
    });

    await expect(
      service.reviseProposal(
        makeActor(),
        PROPOSAL_1,
        { version: 1, changes: [{ listingId: LISTING_1, price: "108500" }] },
        { correlationId: "corr-expire-midflight" },
      ),
    ).rejects.toMatchObject({ code: "EXPIRED", statusCode: 410 });

    expect(repo.expireProposalIfPastDeadline).toHaveBeenCalledTimes(2);
    expect(unitOfWork.runInTransaction).not.toHaveBeenCalled();
  });
});
