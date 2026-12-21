import {
  AppError,
  parseDecimalRate,
  parseSalesUnitsToScaled,
  type ActorContext,
  type AuditLogRepository,
  type CreatePriceRecommendationPersistenceInput,
  type PersistedPriceRecommendationRecord,
  type RecommendationListingContext,
  type RecommendationPersistencePort,
  type TransactionScope,
  type UnitOfWork,
} from "@carilaba/domain";
import {
  IntegrationError,
  SimulatorPriceConstraintAdapter,
  type MarketplaceAdapter,
} from "@carilaba/integrations";
import { describe, expect, it, vi } from "vitest";

import { PriceRecommendationService } from "./price-recommendation-service";

const WS_A = "20000000-0000-4000-8000-000000000001";
const WS_B = "20000000-0000-4000-8000-000000000002";
const USER_A = "10000000-0000-4000-8000-000000000001";
const CONN_A = "30000000-0000-4000-8000-000000000001";
const PROD_A = "40000000-0000-4000-8000-000000000001";
const LISTING_A = "50000000-0000-4000-8000-000000000001";
const LISTING_B = "50000000-0000-4000-8000-000000000002";
const LISTING_WS_B = "50000000-0000-4000-8000-000000000099";
const NOW = new Date("2026-12-21T05:00:00.000Z");

function makeActor(overrides: Partial<ActorContext> = {}): ActorContext {
  return {
    userId: USER_A,
    userEmail: "owner-a@demo.carilaba.local",
    workspaceId: WS_A,
    workspaceName: "Demo UMKM Alpha",
    isDemoWorkspace: true,
    resetEpoch: 0n,
    resetState: "ACTIVE",
    sessionId: "60000000-0000-4000-8000-000000000001",
    role: "OWNER",
    geminiConsentAt: null,
    geminiConsentRevokedAt: null,
    geminiConsentPolicyVersion: null,
    ...overrides,
  };
}

function makeListingContext(
  listingId: string,
  overrides: {
    price?: bigint;
    completeness?: "COMPLETE" | "INCOMPLETE";
    cogs?: bigint | null;
    units?: string | null;
    externalListingId?: string;
    capabilities?: readonly ("LIST_PRODUCTS" | "GET_PRICE" | "UPDATE_PRICE")[];
  } = {},
): RecommendationListingContext {
  return {
    listing: {
      id: listingId,
      workspaceId: WS_A,
      connectionId: CONN_A,
      productId: PROD_A,
      externalListingId: overrides.externalListingId ?? "EXT-KAOS-A",
      externalVariantId: null,
      variantLabel: null,
      title: "Kaos Polos Hitam",
      price: overrides.price ?? 100_000n,
      currencyCode: "IDR",
      status: "ACTIVE",
      version: 1,
      freshness: "FRESH",
      observedAt: NOW,
    },
    product: {
      id: PROD_A,
      workspaceId: WS_A,
      name: "Kaos Polos Hitam",
      unit: "pcs",
      status: "ACTIVE",
    },
    connection: {
      id: CONN_A,
      workspaceId: WS_A,
      provider: "simulator-a",
      displayName: "Toko Simulator A",
      isSimulator: true,
      status: "CONNECTED",
      feeRate: parseDecimalRate("0.19"),
      capabilities: overrides.capabilities ?? ["LIST_PRODUCTS", "GET_PRICE", "UPDATE_PRICE"],
    },
    latestCost: {
      id: "61000000-0000-4000-8000-000000000001",
      workspaceId: WS_A,
      productId: PROD_A,
      version: 1,
      cogs: overrides.cogs !== undefined ? overrides.cogs : 65_000n,
      packaging: 6_000n,
      sellerDiscount: 0n,
      adsPerUnit: null,
      returnsPerUnit: null,
      otherFixedPerUnit: null,
      completeness: overrides.completeness ?? "COMPLETE",
      source: { cogs: "OWNER_INPUT", packaging: "OWNER_INPUT", sellerDiscount: "OWNER_INPUT" },
      assumptions: {},
      currencyCode: "IDR",
      createdBy: USER_A,
      createdAt: NOW,
    },
    latestMonthlySalesStat:
      overrides.units === null
        ? null
        : {
            id: "90000000-0000-4000-8000-000000000001",
            workspaceId: WS_A,
            listingId,
            periodStart: "2026-11-01",
            periodEnd: "2026-11-30",
            periodType: "MONTH",
            unitsScaled: parseSalesUnitsToScaled(overrides.units ?? "30"),
            source: "PROVIDER_SYNC",
            sourceReference: "sync-11",
            observedAt: NOW,
            isEstimated: false,
          },
  };
}

function createServiceHarness(options: {
  contexts?: Map<string, RecommendationListingContext>;
  adapter?: MarketplaceAdapter | null;
}) {
  const contexts =
    options.contexts ??
    new Map<string, RecommendationListingContext>([
      [LISTING_A, makeListingContext(LISTING_A, { units: "30", externalListingId: "EXT-KAOS-A" })],
      [
        LISTING_B,
        makeListingContext(LISTING_B, {
          completeness: "INCOMPLETE",
          cogs: null,
          units: null,
          externalListingId: "EXT-KAOS-B",
        }),
      ],
    ]);

  const stored = new Map<string, PersistedPriceRecommendationRecord>();
  let seq = 1;

  const recommendationRepo: RecommendationPersistencePort = {
    loadListingContextsForRecommendation: vi.fn(
      async (workspaceId: string, ids: readonly string[]) => {
        const out = new Map<string, RecommendationListingContext>();
        for (const id of ids) {
          const ctx = contexts.get(id);
          if (ctx && ctx.listing.workspaceId === workspaceId) {
            out.set(id, ctx);
          }
        }
        return out;
      },
    ),
    createRecommendations: vi.fn(
      async (inputs: readonly CreatePriceRecommendationPersistenceInput[]) => {
        const created: PersistedPriceRecommendationRecord[] = [];
        for (const input of inputs) {
          const rec: PersistedPriceRecommendationRecord = {
            id: `70000000-0000-4000-8000-${String(seq++).padStart(12, "0")}`,
            ...input,
            status: "READY",
            createdAt: NOW,
          };
          stored.set(rec.id, rec);
          created.push(rec);
        }
        return created;
      },
    ),
    findRecommendationById: vi.fn(async (workspaceId: string, id: string) => {
      const rec = stored.get(id);
      return rec && rec.workspaceId === workspaceId ? rec : null;
    }),
    findRecommendationsByIds: vi.fn(async (workspaceId: string, ids: readonly string[]) => {
      return ids
        .map((id) => stored.get(id))
        .filter(
          (r): r is PersistedPriceRecommendationRecord => !!r && r.workspaceId === workspaceId,
        );
    }),
    markRecommendationStatus: vi.fn(
      async (workspaceId: string, id: string, status: "STALE" | "EXPIRED") => {
        const rec = stored.get(id);
        if (!rec || rec.workspaceId !== workspaceId || rec.status !== "READY") {
          return false;
        }
        stored.set(id, { ...rec, status });
        return true;
      },
    ),
  };

  const auditLogRepo: AuditLogRepository = {
    append: vi.fn().mockResolvedValue(undefined),
    listByWorkspace: vi.fn().mockResolvedValue({ items: [], nextCursor: null, hasMore: false }),
  };

  const unitOfWork: UnitOfWork = {
    runInTransaction: async <T>(fn: (tx: TransactionScope) => Promise<T>): Promise<T> => {
      return fn({} as TransactionScope);
    },
  };

  const providerConstraintPort = options.adapter
    ? new SimulatorPriceConstraintAdapter(options.adapter)
    : null;

  const service = new PriceRecommendationService({
    recommendationRepo,
    auditLogRepo,
    unitOfWork,
    providerConstraintPort,
    now: () => NOW,
  });

  return { service, recommendationRepo, auditLogRepo, stored, contexts };
}

describe("CORE-06 CP-05 — PriceRecommendationService Application Integration & Boundary Verification", () => {
  it("orchestrates read-only provider constraint validation, persists READY recommendations with nullable expiresAt, preserves per-listing rejections (A06), audits safely, and NEVER calls updatePrice", async () => {
    const updatePriceSpy = vi.fn();
    const getPriceSpy = vi.fn().mockResolvedValue({
      externalListingId: "EXT-KAOS-A",
      externalVariantId: null,
      price: "100000",
      currencyCode: "IDR",
      minPrice: "1000",
      maxPrice: "100000000",
      priceStep: "1000",
      status: "ACTIVE",
      resetEpoch: 0,
      observedAt: NOW,
      providerRequestId: "sim-req-1",
    });

    const adapter: MarketplaceAdapter = {
      getCapabilities: () => ["LIST_PRODUCTS", "GET_PRICE", "UPDATE_PRICE"],
      listProducts: vi.fn(),
      getPrice: getPriceSpy,
      updatePrice: updatePriceSpy,
    };

    const { service, auditLogRepo } = createServiceHarness({ adapter });
    const result = await service.generateRecommendations(
      makeActor(),
      {
        listingIds: [LISTING_A, LISTING_B, LISTING_WS_B],
        pricing: { mode: "TARGET_MARGIN", targetMargin: "0.15" },
        provenance: { source: "FIXED_WORKFLOW", workflowConfigId: "margin_review_15" },
      },
      { correlationId: "90000000-0000-4000-8000-000000000001" },
    );

    // 1. ZERO external marketplace writes
    expect(updatePriceSpy).not.toHaveBeenCalled();
    expect(getPriceSpy).toHaveBeenCalledTimes(2); // only loaded WS_A listings, never WS_B!

    // 2. Per-listing outcomes preserved cleanly (A06): A=READY, B=COST_INCOMPLETE, WS_B=404 NOT_FOUND
    expect(result.summary.requestedCount).toBe(3);
    expect(result.summary.readyCount).toBe(1);
    expect(result.summary.rejectedCount).toBe(2);
    expect(result.summary.aggregatedMonthlyImpact.totalMonthlyDelta).toBe(194_400n);

    expect(result.items[0]?.outcome).toBe("READY");
    if (result.items[0]?.outcome === "READY") {
      expect(result.items[0].recommendation.targetPrice).toBe(108_000n);
      expect(result.items[0].recommendation.expiresAt).toBeNull();
      expect(result.items[0].recommendation.inputProvenance["providerConstraints"]).toBeDefined();
    }

    expect(result.items[1]?.outcome).toBe("REJECTED");
    if (result.items[1]?.outcome === "REJECTED") {
      expect(result.items[1].errorCode).toBe("COST_INCOMPLETE");
    }

    expect(result.items[2]?.outcome).toBe("REJECTED");
    if (result.items[2]?.outcome === "REJECTED") {
      expect(result.items[2].errorCode).toBe("NOT_FOUND");
      expect(result.items[2].statusCode).toBe(404);
    }

    // 3. Audit log recorded with 0 external writes
    expect(auditLogRepo.append).toHaveBeenCalledTimes(1);
    expect(auditLogRepo.append).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: WS_A,
        event: "PRICE_RECOMMENDATIONS_GENERATED",
        payloadRedacted: expect.objectContaining({
          readyCount: 1,
          rejectedCount: 2,
          externalWritesTriggered: 0,
        }),
      }),
      expect.anything(),
    );
  });

  it("enforces Owner role (403), workspace active state (409 RESET_BUSY), fail-closed provider constraints (503), and provider error normalization per listing", async () => {
    const { service } = createServiceHarness({ adapter: null });

    await expect(
      service.generateRecommendations(
        makeActor({ role: "VIEWER" as ActorContext["role"] }),
        {
          listingIds: [LISTING_A],
          pricing: { mode: "TARGET_MARGIN", targetMargin: "0.15" },
          provenance: { source: "OWNER_FORM" },
        },
        { correlationId: "90000000-0000-4000-8000-000000000002" },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN", statusCode: 403 });

    await expect(
      service.generateRecommendations(
        makeActor({ resetState: "RESETTING" }),
        {
          listingIds: [LISTING_A],
          pricing: { mode: "TARGET_MARGIN", targetMargin: "0.15" },
          provenance: { source: "OWNER_FORM" },
        },
        { correlationId: "90000000-0000-4000-8000-000000000003" },
      ),
    ).rejects.toMatchObject({ code: "RESET_BUSY", statusCode: 409 });

    await expect(
      service.generateRecommendations(
        makeActor(),
        {
          listingIds: [LISTING_A],
          pricing: { mode: "TARGET_MARGIN", targetMargin: "0.15" },
          provenance: { source: "OWNER_FORM" },
        },
        {
          correlationId: "90000000-0000-4000-8000-000000000004",
          requireProviderConstraints: true,
        },
      ),
    ).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE", statusCode: 503 });

    // Provider error on live getPrice fails closed for that listing rather than fabricating limits
    const failingAdapter: MarketplaceAdapter = {
      getCapabilities: () => ["LIST_PRODUCTS", "GET_PRICE", "UPDATE_PRICE"],
      listProducts: vi.fn(),
      getPrice: vi.fn().mockRejectedValue(
        new IntegrationError({
          code: "PROVIDER_UNAVAILABLE",
          safeMessage: "Simulator sementara tidak dapat dijangkau.",
          retryHint: "SAFE_READ_RETRY",
        }),
      ),
      updatePrice: vi.fn(),
    };
    const harnessFail = createServiceHarness({ adapter: failingAdapter });
    const resFail = await harnessFail.service.generateRecommendations(
      makeActor(),
      {
        listingIds: [LISTING_A],
        pricing: { mode: "TARGET_MARGIN", targetMargin: "0.15" },
        provenance: { source: "OWNER_FORM" },
      },
      { correlationId: "90000000-0000-4000-8000-000000000005" },
    );
    expect(resFail.summary.readyCount).toBe(0);
    expect(resFail.items[0]?.outcome).toBe("REJECTED");
    if (resFail.items[0]?.outcome === "REJECTED") {
      expect(resFail.items[0].errorCode).toBe("PROVIDER_UNAVAILABLE");
    }
  });

  it("checks recommendation freshness (A05) and transitions READY -> STALE without mutating calculation snapshot", async () => {
    const { service, contexts, stored } = createServiceHarness({ adapter: null });
    const gen = await service.generateRecommendations(
      makeActor(),
      {
        listingIds: [LISTING_A],
        pricing: { mode: "TARGET_MARGIN", targetMargin: "0.15" },
        provenance: { source: "OWNER_FORM" },
      },
      { correlationId: "90000000-0000-4000-8000-000000000006" },
    );

    const recId = gen.items[0]?.outcome === "READY" ? gen.items[0].recommendation.id : "";
    expect(recId).not.toBe("");

    // Mutate current listing price to simulate provider drift
    contexts.set(LISTING_A, makeListingContext(LISTING_A, { price: 105_000n }));

    const assessment = await service.checkRecommendationFreshness(makeActor(), recId, {
      markStaleIfOutdated: true,
    });
    expect(assessment.isStale).toBe(true);
    expect(assessment.reasons).toContain("listing_price_changed");
    expect(stored.get(recId)?.status).toBe("STALE");
    expect(stored.get(recId)?.targetPrice).toBe(108_000n); // immutable snapshot preserved!

    // Cross-workspace freshness check rejected with 404 NOT_FOUND
    let crossErr: unknown;
    try {
      await service.checkRecommendationFreshness(makeActor({ workspaceId: WS_B }), recId);
    } catch (err) {
      crossErr = err;
    }
    expect(crossErr).toBeInstanceOf(AppError);
    expect((crossErr as AppError).code).toBe("NOT_FOUND");
  });

  it("CP06-F02: enforces assertOwnerRole and assertWorkspaceActiveForMutation on checkRecommendationFreshness mutations while preserving read-only checks", async () => {
    const { service, contexts, recommendationRepo, stored } = createServiceHarness({
      adapter: null,
    });
    const gen = await service.generateRecommendations(
      makeActor(),
      {
        listingIds: [LISTING_A],
        pricing: { mode: "TARGET_MARGIN", targetMargin: "0.15" },
        provenance: { source: "OWNER_FORM" },
      },
      { correlationId: "90000000-0000-4000-8000-000000000020" },
    );
    const recId = gen.items[0]?.outcome === "READY" ? gen.items[0].recommendation.id : "";
    expect(recId).not.toBe("");

    // Drift price so freshness check detects stale
    contexts.set(LISTING_A, makeListingContext(LISTING_A, { price: 105_000n }));

    // 1. Non-Owner rejected with 403 FORBIDDEN and ZERO mutations
    await expect(
      service.checkRecommendationFreshness(
        makeActor({ role: "VIEWER" as ActorContext["role"] }),
        recId,
        { markStaleIfOutdated: true },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN", statusCode: 403 });
    expect(recommendationRepo.markRecommendationStatus).not.toHaveBeenCalled();

    // 2. RESETTING workspace rejects status mutation with 409 RESET_BUSY and ZERO mutations
    await expect(
      service.checkRecommendationFreshness(makeActor({ resetState: "RESETTING" }), recId, {
        markStaleIfOutdated: true,
      }),
    ).rejects.toMatchObject({ code: "RESET_BUSY", statusCode: 409 });
    expect(recommendationRepo.markRecommendationStatus).not.toHaveBeenCalled();

    // 3. RESET_FAILED workspace rejects status mutation with 503 RESET_FAILED and ZERO mutations
    await expect(
      service.checkRecommendationFreshness(makeActor({ resetState: "RESET_FAILED" }), recId, {
        markStaleIfOutdated: true,
      }),
    ).rejects.toMatchObject({ code: "RESET_FAILED", statusCode: 503 });
    expect(recommendationRepo.markRecommendationStatus).not.toHaveBeenCalled();

    // 4. Read-only check (markStaleIfOutdated false/omitted) succeeds without mutating persistence
    const readOnlyAssessment = await service.checkRecommendationFreshness(
      makeActor({ resetState: "RESETTING" }),
      recId,
    );
    expect(readOnlyAssessment.isStale).toBe(true);
    expect(recommendationRepo.markRecommendationStatus).not.toHaveBeenCalled();
    expect(stored.get(recId)?.status).toBe("READY");

    // 5. Owner in ACTIVE workspace with markStaleIfOutdated: true mutates READY -> STALE
    const mutatingAssessment = await service.checkRecommendationFreshness(makeActor(), recId, {
      markStaleIfOutdated: true,
    });
    expect(mutatingAssessment.isStale).toBe(true);
    expect(recommendationRepo.markRecommendationStatus).toHaveBeenCalledTimes(1);
    expect(stored.get(recId)?.status).toBe("STALE");
  });

  it("CP06-F03 & F04 & F05: fails closed when requireProviderConstraints=true and GET_PRICE is missing (preserving mixed batch), retains risk provenance, and rejects inverted adapter bounds", async () => {
    const getPriceSpy = vi.fn().mockResolvedValue({
      externalListingId: "EXT-KAOS-A",
      externalVariantId: null,
      price: "100000",
      currencyCode: "IDR",
      minPrice: "1000",
      maxPrice: "100000000",
      priceStep: "1000",
      status: "ACTIVE",
      resetEpoch: 0,
      observedAt: NOW,
      providerRequestId: "sim-req-mixed",
    });
    const adapter: MarketplaceAdapter = {
      getCapabilities: () => ["LIST_PRODUCTS", "GET_PRICE", "UPDATE_PRICE"],
      listProducts: vi.fn(),
      getPrice: getPriceSpy,
      updatePrice: vi.fn(),
    };

    const mixedContexts = new Map<string, RecommendationListingContext>([
      [
        LISTING_A,
        makeListingContext(LISTING_A, {
          units: "30",
          capabilities: ["LIST_PRODUCTS", "GET_PRICE", "UPDATE_PRICE"],
        }),
      ],
      [
        LISTING_B,
        makeListingContext(LISTING_B, {
          units: "20",
          capabilities: ["LIST_PRODUCTS", "UPDATE_PRICE"], // missing GET_PRICE!
        }),
      ],
    ]);

    const { service, stored } = createServiceHarness({ contexts: mixedContexts, adapter });
    const res = await service.generateRecommendations(
      makeActor(),
      {
        listingIds: [LISTING_A, LISTING_B],
        pricing: { mode: "TARGET_MARGIN", targetMargin: "0.15" },
        provenance: { source: "OWNER_FORM" },
      },
      {
        correlationId: "90000000-0000-4000-8000-000000000021",
        requireProviderConstraints: true,
      },
    );

    // Listing A (with GET_PRICE) -> READY + persisted with full risk provenance
    expect(res.summary.readyCount).toBe(1);
    expect(res.summary.rejectedCount).toBe(1);
    expect(stored.size).toBe(1);
    expect(res.items[0]?.outcome).toBe("READY");
    if (res.items[0]?.outcome === "READY") {
      const assumptions = res.items[0].recommendation.assumptions;
      expect(assumptions["breakEvenDropRate"]).toBe("0.393204");
      expect(assumptions["currentMonthlyContributionIdr"]).toBe("300000");
      expect(assumptions["targetMonthlyContributionIdr"]).toBe("494400");
      expect(assumptions["volumeObservedAt"]).toBe(NOW.toISOString());
    }

    // Listing B (missing GET_PRICE while requireProviderConstraints=true) -> per-listing 422 CAPABILITY_UNAVAILABLE
    expect(res.items[1]?.outcome).toBe("REJECTED");
    if (res.items[1]?.outcome === "REJECTED") {
      expect(res.items[1].errorCode).toBe("CAPABILITY_UNAVAILABLE");
      expect(res.items[1].statusCode).toBe(422);
    }

    // Inverted provider bounds from adapter (minPrice > maxPrice) fail closed as 422 CAPABILITY_UNAVAILABLE
    const invertedAdapter: MarketplaceAdapter = {
      getCapabilities: () => ["LIST_PRODUCTS", "GET_PRICE", "UPDATE_PRICE"],
      listProducts: vi.fn(),
      getPrice: vi.fn().mockResolvedValue({
        externalListingId: "EXT-KAOS-A",
        externalVariantId: null,
        price: "100000",
        currencyCode: "IDR",
        minPrice: "200000",
        maxPrice: "100000",
        priceStep: "1000",
        status: "ACTIVE",
        resetEpoch: 0,
        observedAt: NOW,
        providerRequestId: "sim-req-inverted",
      }),
      updatePrice: vi.fn(),
    };
    const invertedHarness = createServiceHarness({ adapter: invertedAdapter });
    const invRes = await invertedHarness.service.generateRecommendations(
      makeActor(),
      {
        listingIds: [LISTING_A],
        pricing: { mode: "TARGET_MARGIN", targetMargin: "0.15" },
        provenance: { source: "OWNER_FORM" },
      },
      {
        correlationId: "90000000-0000-4000-8000-000000000022",
        requireProviderConstraints: true,
      },
    );
    expect(invRes.summary.readyCount).toBe(0);
    expect(invRes.items[0]?.outcome).toBe("REJECTED");
    if (invRes.items[0]?.outcome === "REJECTED") {
      expect(invRes.items[0].errorCode).toBe("CAPABILITY_UNAVAILABLE");
      expect(invRes.items[0].statusCode).toBe(422);
    }
  });
});
