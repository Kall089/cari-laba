import {
  isAppError,
  MAX_SYNC_LISTINGS_PER_REQUEST,
  type ActorContext,
  type AuditLogRepository,
  type BoundedProductListingsSlice,
  type CatalogConnectionRecord,
  type CatalogPersistencePort,
  type MarketplaceCatalogSyncPort,
  type ProductCostRecord,
  type SyncedMarketplaceListingItem,
  type TransactionScope,
  type UnitOfWork,
} from "@carilaba/domain";
import { describe, expect, it, vi } from "vitest";

import { CatalogService } from "./catalog-service";

const WS_A = "20000000-0000-4000-8000-000000000001";
const USER_A = "10000000-0000-4000-8000-000000000001";
const CONN_A = "30000000-0000-4000-8000-000000000001";
const PROD_1 = "40000000-0000-4000-8000-000000000001";
const PROD_2 = "40000000-0000-4000-8000-000000000002";
const CORR_ID = "90000000-0000-4000-8000-000000000001";

function createOwnerActor(overrides: Partial<ActorContext> = {}): ActorContext {
  return {
    userId: USER_A,
    userEmail: "owner-a@demo.carilaba.local",
    workspaceId: WS_A,
    workspaceName: "Demo UMKM Alpha",
    isDemoWorkspace: true,
    resetEpoch: 0n,
    resetState: "ACTIVE",
    role: "OWNER",
    sessionId: "50000000-0000-4000-8000-000000000001",
    geminiConsentAt: null,
    geminiConsentRevokedAt: null,
    geminiConsentPolicyVersion: null,
    ...overrides,
  };
}

function createConnection(
  overrides: Partial<CatalogConnectionRecord> = {},
): CatalogConnectionRecord {
  const now = new Date("2026-12-20T00:00:00.000Z");
  return {
    id: CONN_A,
    workspaceId: WS_A,
    provider: "simulator-a",
    externalShopId: "sim-a-shop-1",
    displayName: "Toko Simulator A",
    isSimulator: true,
    status: "CONNECTED",
    capabilities: ["LIST_PRODUCTS", "GET_PRICE", "UPDATE_PRICE"],
    lastSyncedAt: null,
    lastSyncErrorCode: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function createMockRepos() {
  const catalogRepo: CatalogPersistencePort = {
    listProducts: vi.fn(),
    findLatestCostsByProductIds: vi.fn(),
    listBoundedListingsByProductIds: vi.fn(),
    findConnectionById: vi.fn(),
    listConnections: vi.fn(),
    listProductsForMatching: vi.fn(),
    listExistingListingsByConnection: vi.fn(),
    applySyncedListings: vi.fn(),
    markConnectionSyncSucceeded: vi.fn(),
    markConnectionSyncFailed: vi.fn().mockResolvedValue(undefined),
  };

  const auditLogRepo: AuditLogRepository = {
    append: vi.fn().mockResolvedValue({
      id: "audit-1",
      workspaceId: WS_A,
      actorType: "USER",
      actorId: USER_A,
      event: "CONNECTION_CATALOG_SYNCED",
      entityType: "MarketplaceConnection",
      entityId: CONN_A,
      proposalId: null,
      executionId: null,
      version: null,
      payloadRedacted: {},
      correlationId: CORR_ID,
      resetEpoch: 0n,
      createdAt: new Date("2026-12-20T10:00:00.000Z"),
    }),
    listByWorkspace: vi.fn(),
  };

  const fakeTx = { brand: "TransactionScope" } as TransactionScope;
  const unitOfWork: UnitOfWork = {
    runInTransaction: vi.fn(async (work) => work(fakeTx)),
  };

  return { catalogRepo, auditLogRepo, unitOfWork };
}

describe("CatalogService application flows (DG-3.1 to DG-3.4)", () => {
  it("batches latest costs and bounded nested listings without N+1 queries and distinguishes hasMore vs hasMoreListings", async () => {
    const { catalogRepo, auditLogRepo, unitOfWork } = createMockRepos();

    vi.mocked(catalogRepo.listProducts).mockResolvedValue({
      items: [
        {
          id: PROD_1,
          workspaceId: WS_A,
          name: "Kopi Arabika 250g",
          sku: "KOPI-250",
          category: "Makanan & Minuman",
          unit: "pack",
          status: "ACTIVE",
        },
        {
          id: PROD_2,
          workspaceId: WS_A,
          name: "Kaos Polos",
          sku: "KAOS-01",
          category: "Fashion",
          unit: "pcs",
          status: "ACTIVE",
        },
      ],
      nextCursor: PROD_2,
      hasMore: true,
    });

    const costMap = new Map<string, ProductCostRecord>([
      [
        PROD_1,
        {
          id: "cost-1",
          workspaceId: WS_A,
          productId: PROD_1,
          version: 2,
          cogs: 71_000n,
          packaging: 5_000n,
          sellerDiscount: 0n,
          adsPerUnit: null,
          returnsPerUnit: null,
          otherFixedPerUnit: 0n,
          completeness: "COMPLETE",
          source: { cogs: "OWNER_INPUT" },
          assumptions: {},
          currencyCode: "IDR",
          createdBy: USER_A,
          createdAt: new Date("2026-12-20T00:00:00.000Z"),
        },
      ],
    ]);
    vi.mocked(catalogRepo.findLatestCostsByProductIds).mockResolvedValue(costMap);

    const listingsMap = new Map<string, BoundedProductListingsSlice>([
      [
        PROD_1,
        {
          listings: [
            {
              id: "60000000-0000-4000-8000-000000000001",
              workspaceId: WS_A,
              connectionId: CONN_A,
              productId: PROD_1,
              provider: "simulator-a",
              externalListingId: "EXT-1",
              externalVariantId: null,
              variantLabel: null,
              providerSku: "KOPI-250",
              title: "Kopi Arabika 250g",
              price: 100_000n,
              currencyCode: "IDR",
              stockSnapshot: "42",
              status: "ACTIVE",
              freshness: "FRESH",
              observedAt: new Date("2026-12-20T01:00:00.000Z"),
              requiresReconciliation: false,
            },
          ],
          hasMoreListings: true,
        },
      ],
      [PROD_2, { listings: [], hasMoreListings: false }],
    ]);
    vi.mocked(catalogRepo.listBoundedListingsByProductIds).mockResolvedValue(listingsMap);

    const service = new CatalogService({
      catalogRepo,
      auditLogRepo,
      unitOfWork,
      catalogSyncPort: null,
    });

    const response = await service.listProducts(createOwnerActor(), { limit: 2 });

    // Exactly 1 product query + 1 batched cost query + 1 batched bounded listings query (zero N+1)
    expect(catalogRepo.listProducts).toHaveBeenCalledTimes(1);
    expect(catalogRepo.findLatestCostsByProductIds).toHaveBeenCalledTimes(1);
    expect(catalogRepo.listBoundedListingsByProductIds).toHaveBeenCalledTimes(1);
    expect(catalogRepo.listBoundedListingsByProductIds).toHaveBeenCalledWith(
      WS_A,
      [PROD_1, PROD_2],
      { maxPerProduct: 10, connectionId: undefined },
    );

    expect(response.hasMore).toBe(true);
    expect(response.nextCursor).toBe(PROD_2);
    expect(response.items[0]?.cost?.cogs).toBe("71000");
    expect(response.items[0]?.cost?.adsPerUnit).toBeNull();
    expect(response.items[0]?.hasMoreListings).toBe(true);
    expect(response.items[1]?.cost).toBeNull();
    expect(response.items[1]?.hasMoreListings).toBe(false);
  });

  it("rejects cross-tenant connectionId filter on listProducts with 404 NOT_FOUND", async () => {
    const { catalogRepo, auditLogRepo, unitOfWork } = createMockRepos();
    vi.mocked(catalogRepo.findConnectionById).mockResolvedValue(null);

    const service = new CatalogService({
      catalogRepo,
      auditLogRepo,
      unitOfWork,
      catalogSyncPort: null,
    });

    await expect(
      service.listProducts(createOwnerActor(), { connectionId: CONN_A }),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      statusCode: 404,
    });
    expect(catalogRepo.listProducts).not.toHaveBeenCalled();
  });

  it("fails closed with 503 PROVIDER_UNAVAILABLE when live sync adapter is unwired (zero fake success, DG-3.3)", async () => {
    const { catalogRepo, auditLogRepo, unitOfWork } = createMockRepos();
    vi.mocked(catalogRepo.findConnectionById).mockResolvedValue(createConnection());

    const service = new CatalogService({
      catalogRepo,
      auditLogRepo,
      unitOfWork,
      catalogSyncPort: null,
    });

    await expect(service.syncConnection(createOwnerActor(), CONN_A, CORR_ID)).rejects.toMatchObject(
      {
        code: "PROVIDER_UNAVAILABLE",
        statusCode: 503,
      },
    );
    expect(catalogRepo.markConnectionSyncSucceeded).not.toHaveBeenCalled();
    expect(catalogRepo.applySyncedListings).not.toHaveBeenCalled();
  });

  it("executes port-based bounded catalog sync with test double, records audit, and enforces capability/role/limit/ambiguity guards", async () => {
    const { catalogRepo, auditLogRepo, unitOfWork } = createMockRepos();
    const fixedNow = new Date("2026-12-20T12:00:00.000Z");

    vi.mocked(catalogRepo.findConnectionById).mockResolvedValue(createConnection());
    vi.mocked(catalogRepo.listExistingListingsByConnection).mockResolvedValue([]);
    vi.mocked(catalogRepo.listProductsForMatching).mockResolvedValue([
      { id: PROD_1, sku: "KOPI-250", name: "Kopi Arabika 250g", status: "ACTIVE" },
    ]);
    vi.mocked(catalogRepo.applySyncedListings).mockResolvedValue({ syncedCount: 1 });

    const testDoublePort: MarketplaceCatalogSyncPort = {
      fetchCatalogSnapshot: vi.fn().mockResolvedValue({
        observedAt: fixedNow,
        items: [
          {
            externalListingId: "EXT-SIM-A-1",
            externalVariantId: null,
            variantLabel: null,
            providerSku: "KOPI-250",
            title: "Kopi Arabika 250g",
            price: 100_000n,
            currencyCode: "IDR",
            stockSnapshot: "20",
            status: "ACTIVE",
            observedAt: fixedNow,
          },
        ],
      }),
    };

    const service = new CatalogService({
      catalogRepo,
      auditLogRepo,
      unitOfWork,
      catalogSyncPort: testDoublePort,
      now: () => fixedNow,
    });

    const result = await service.syncConnection(createOwnerActor(), CONN_A, CORR_ID);
    expect(result).toEqual({
      synced: 1,
      lastSyncedAt: fixedNow.toISOString(),
    });
    expect(catalogRepo.markConnectionSyncSucceeded).toHaveBeenCalledTimes(1);
    expect(auditLogRepo.append).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: WS_A,
        event: "CONNECTION_CATALOG_SYNCED",
        entityId: CONN_A,
        correlationId: CORR_ID,
      }),
      expect.anything(),
    );

    // Reject missing LIST_PRODUCTS capability -> 422 CAPABILITY_UNAVAILABLE
    vi.mocked(catalogRepo.findConnectionById).mockResolvedValueOnce(
      createConnection({ capabilities: ["GET_PRICE"] }),
    );
    await expect(service.syncConnection(createOwnerActor(), CONN_A, CORR_ID)).rejects.toMatchObject(
      {
        code: "CAPABILITY_UNAVAILABLE",
        statusCode: 422,
      },
    );

    // Reject workspace in RESETTING state -> 409 RESET_BUSY
    await expect(
      service.syncConnection(createOwnerActor({ resetState: "RESETTING" }), CONN_A, CORR_ID),
    ).rejects.toMatchObject({
      code: "RESET_BUSY",
      statusCode: 409,
    });

    // Reject > 200 items returned by provider
    const tooManyItems: SyncedMarketplaceListingItem[] = Array.from(
      { length: MAX_SYNC_LISTINGS_PER_REQUEST + 1 },
      (_, idx) => ({
        externalListingId: `EXT-${idx}`,
        externalVariantId: null,
        variantLabel: null,
        providerSku: `SKU-${idx}`,
        title: `Produk ${idx}`,
        price: 10_000n,
        currencyCode: "IDR",
        stockSnapshot: null,
        status: "ACTIVE",
        observedAt: fixedNow,
      }),
    );
    vi.mocked(testDoublePort.fetchCatalogSnapshot).mockResolvedValueOnce({
      observedAt: fixedNow,
      items: tooManyItems,
    });
    await expect(service.syncConnection(createOwnerActor(), CONN_A, CORR_ID)).rejects.toMatchObject(
      {
        code: "PROVIDER_UNAVAILABLE",
        statusCode: 503,
      },
    );

    // Reject ambiguous name match without auto-merge -> 409 VERSION_CONFLICT
    vi.mocked(testDoublePort.fetchCatalogSnapshot).mockResolvedValueOnce({
      observedAt: fixedNow,
      items: [
        {
          externalListingId: "EXT-AMBIGUOUS",
          externalVariantId: null,
          variantLabel: null,
          providerSku: "UNKNOWN-SKU",
          title: "Kopi Arabika 250g", // collides with PROD_1 name!
          price: 100_000n,
          currencyCode: "IDR",
          stockSnapshot: null,
          status: "ACTIVE",
          observedAt: fixedNow,
        },
      ],
    });
    let ambigErr: unknown = null;
    try {
      await service.syncConnection(createOwnerActor(), CONN_A, CORR_ID);
    } catch (err) {
      ambigErr = err;
    }
    expect(isAppError(ambigErr)).toBe(true);
    if (isAppError(ambigErr)) {
      expect(ambigErr.code).toBe("VERSION_CONFLICT");
      expect(ambigErr.statusCode).toBe(409);
    }
  });
});
