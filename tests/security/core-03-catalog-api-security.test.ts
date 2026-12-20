import {
  AppError,
  listConnectionsResponseDtoSchema,
  listProductsResponseDtoSchema,
  syncConnectionResponseDtoSchema,
  type ActorContext,
  type AuditLogRepository,
  type BoundedProductListingsSlice,
  type CatalogConnectionRecord,
  type CatalogPersistencePort,
  type MarketplaceCatalogSyncPort,
  type ProductCostRecord,
  type TransactionScope,
  type UnitOfWork,
} from "@carilaba/domain";
import { describe, expect, it, vi } from "vitest";

import { createConnectionSyncPostHandler } from "@/app/api/connections/[id]/sync/handler";
import { createConnectionsGetHandler } from "@/app/api/connections/handler";
import { createProductsGetHandler } from "@/app/api/products/handler";
import * as productsRouteModule from "@/app/api/products/route";
import type { AuthRequestDependencies } from "@/lib/auth/actor-resolver";
import type { AuthService, ResolvedSessionResult } from "@/lib/auth/auth-service";
import { SESSION_COOKIE_NAME } from "@/lib/auth/session-cookie";
import { CatalogService } from "@/lib/catalog/catalog-service";
import type { CatalogRouteDependencies } from "@/lib/catalog/dependencies";
import { hashToken } from "@/lib/security/tokens";

const ORIGIN = "http://localhost:3000";
const WS_A = "20000000-0000-4000-8000-000000000001";
const WS_B = "20000000-0000-4000-8000-000000000002";
const USER_A = "10000000-0000-4000-8000-000000000001";
const CONN_A = "30000000-0000-4000-8000-000000000001";
const CONN_B = "30000000-0000-4000-8000-000000000002";
const PROD_A = "40000000-0000-4000-8000-000000000001";
const SESSION_TOKEN = "a".repeat(64);
const CSRF_TOKEN = "c".repeat(64);
const CSRF_HASH = hashToken(CSRF_TOKEN);

function createActor(workspaceId = WS_A): ActorContext {
  return {
    userId: USER_A,
    userEmail: "owner-a@demo.carilaba.local",
    workspaceId,
    workspaceName: "Demo UMKM Alpha",
    isDemoWorkspace: true,
    resetEpoch: 0n,
    resetState: "ACTIVE",
    sessionId: "50000000-0000-4000-8000-000000000001",
    role: "OWNER",
    geminiConsentAt: null,
    geminiConsentRevokedAt: null,
    geminiConsentPolicyVersion: null,
  };
}

function createAuthDeps(actor: ActorContext): AuthRequestDependencies {
  const now = new Date("2026-12-20T10:00:00.000Z");
  const resolved: ResolvedSessionResult = {
    actor,
    csrfToken: CSRF_TOKEN,
    session: {
      id: actor.sessionId,
      workspaceId: actor.workspaceId,
      userId: actor.userId,
      tokenHash: hashToken(SESSION_TOKEN),
      csrfTokenHash: CSRF_HASH,
      idleExpiresAt: new Date(now.getTime() + 7 * 86_400_000),
      expiresAt: new Date(now.getTime() + 30 * 86_400_000),
      revokedAt: null,
      lastSeenAt: now,
      createdAt: now,
    },
  };

  const authService = {
    resolveSession: vi.fn(async (rawToken: string | null) => {
      if (rawToken !== SESSION_TOKEN) {
        throw new AppError({
          code: "UNAUTHENTICATED",
          message: "Sesi tidak valid atau telah berakhir.",
        });
      }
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

function createCatalogHarness(options: {
  actor?: ActorContext;
  catalogSyncPort?: MarketplaceCatalogSyncPort | null;
}) {
  const actor = options.actor ?? createActor(WS_A);
  const auth = createAuthDeps(actor);
  const now = new Date("2026-12-20T10:00:00.000Z");

  const connA: CatalogConnectionRecord = {
    id: CONN_A,
    workspaceId: WS_A,
    provider: "simulator-a",
    externalShopId: "sim-a-shop-1",
    displayName: "Toko Simulator A",
    isSimulator: true,
    status: "CONNECTED",
    capabilities: ["LIST_PRODUCTS", "GET_PRICE", "UPDATE_PRICE"],
    lastSyncedAt: now,
    lastSyncErrorCode: null,
    createdAt: now,
    updatedAt: now,
  };

  const catalogRepo: CatalogPersistencePort = {
    listProducts: vi.fn().mockResolvedValue({
      items: [
        {
          id: PROD_A,
          workspaceId: WS_A,
          name: "Kopi Arabika Gayo 250g",
          sku: "KOPI-250",
          category: "Makanan & Minuman",
          unit: "pack",
          status: "ACTIVE",
        },
      ],
      nextCursor: null,
      hasMore: false,
    }),
    findLatestCostsByProductIds: vi.fn().mockResolvedValue(
      new Map<string, ProductCostRecord>([
        [
          PROD_A,
          {
            id: "70000000-0000-4000-8000-000000000001",
            workspaceId: WS_A,
            productId: PROD_A,
            version: 1,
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
            createdAt: now,
          },
        ],
      ]),
    ),
    listBoundedListingsByProductIds: vi.fn().mockResolvedValue(
      new Map<string, BoundedProductListingsSlice>([
        [
          PROD_A,
          {
            listings: [
              {
                id: "60000000-0000-4000-8000-000000000001",
                workspaceId: WS_A,
                connectionId: CONN_A,
                productId: PROD_A,
                provider: "simulator-a",
                externalListingId: "EXT-01",
                externalVariantId: null,
                variantLabel: null,
                providerSku: "SIMA-KOPI-250",
                title: "Kopi Arabika Gayo 250g",
                price: 100_000n,
                currencyCode: "IDR",
                stockSnapshot: "42",
                status: "ACTIVE",
                freshness: "FRESH",
                observedAt: now,
                requiresReconciliation: false,
              },
            ],
            hasMoreListings: true,
          },
        ],
      ]),
    ),
    findConnectionById: vi.fn(async (workspaceId, connectionId) => {
      if (workspaceId === WS_A && connectionId === CONN_A) {
        return connA;
      }
      return null;
    }),
    listConnections: vi.fn().mockResolvedValue({
      items: [connA],
      nextCursor: null,
      hasMore: false,
    }),
    listProductsForMatching: vi
      .fn()
      .mockResolvedValue([
        { id: PROD_A, sku: "KOPI-250", name: "Kopi Arabika Gayo 250g", status: "ACTIVE" },
      ]),
    listExistingListingsByConnection: vi.fn().mockResolvedValue([]),
    applySyncedListings: vi.fn().mockResolvedValue({ syncedCount: 1 }),
    markConnectionSyncSucceeded: vi.fn().mockResolvedValue(undefined),
    markConnectionSyncFailed: vi.fn().mockResolvedValue(undefined),
  };

  const auditLogRepo: AuditLogRepository = {
    append: vi.fn().mockResolvedValue({
      id: "80000000-0000-4000-8000-000000000001",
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
      correlationId: null,
      resetEpoch: 0n,
      createdAt: now,
    }),
    listByWorkspace: vi.fn(),
  };

  const fakeTx = { brand: "TransactionScope" } as TransactionScope;
  const unitOfWork: UnitOfWork = {
    runInTransaction: vi.fn(async (work) => work(fakeTx)),
  };

  const catalogService = new CatalogService({
    catalogRepo,
    auditLogRepo,
    unitOfWork,
    catalogSyncPort: options.catalogSyncPort ?? null,
    now: () => now,
  });

  const deps: CatalogRouteDependencies = { auth, catalogService };
  return {
    deps,
    catalogRepo,
    getProducts: createProductsGetHandler(() => deps),
    getConnections: createConnectionsGetHandler(() => deps),
    postSync: createConnectionSyncPostHandler(() => deps),
  };
}

describe("CORE-03 Catalog API Contract & Security Tests", () => {
  it("rejects unauthenticated requests on all three CORE-03 endpoints with 401 UNAUTHENTICATED", async () => {
    const { getProducts, getConnections, postSync } = createCatalogHarness({});

    const r1 = await getProducts(new Request(`${ORIGIN}/api/products`));
    expect(r1.status).toBe(401);
    expect(r1.headers.get("X-Request-Id")).toBeTruthy();
    expect(r1.headers.get("Cache-Control")).toBe("no-store");
    expect((await r1.json()).code).toBe("UNAUTHENTICATED");

    const r2 = await getConnections(new Request(`${ORIGIN}/api/connections`));
    expect(r2.status).toBe(401);
    expect((await r2.json()).code).toBe("UNAUTHENTICATED");

    const r3 = await postSync(
      new Request(`${ORIGIN}/api/connections/${CONN_A}/sync`, {
        method: "POST",
        headers: { Origin: ORIGIN, "X-CSRF-Token": CSRF_TOKEN },
      }),
      { params: Promise.resolve({ id: CONN_A }) },
    );
    expect(r3.status).toBe(401);
    expect((await r3.json()).code).toBe("UNAUTHENTICATED");
  });

  it("enforces strict query validation, rejects client workspaceId tampering, and returns canonical GET /api/products DTO (DG-2.1, DG-3.2, DG-3.4)", async () => {
    const { getProducts } = createCatalogHarness({});
    const authCookie = `${SESSION_COOKIE_NAME}=${SESSION_TOKEN}`;

    // Reject client-supplied workspaceId query tampering
    const tampered = await getProducts(
      new Request(`${ORIGIN}/api/products?workspaceId=${WS_B}`, {
        headers: { Cookie: authCookie },
      }),
    );
    expect(tampered.status).toBe(400);
    expect((await tampered.json()).code).toBe("VALIDATION_ERROR");

    // Reject invalid costCompleteness enum
    const invalidEnum = await getProducts(
      new Request(`${ORIGIN}/api/products?costCompleteness=UNKNOWN`, {
        headers: { Cookie: authCookie },
      }),
    );
    expect(invalidEnum.status).toBe(400);
    expect((await invalidEnum.json()).code).toBe("VALIDATION_ERROR");

    // Reject duplicate query params
    const duplicateParam = await getProducts(
      new Request(`${ORIGIN}/api/products?status=ACTIVE&status=ARCHIVED`, {
        headers: { Cookie: authCookie },
      }),
    );
    expect(duplicateParam.status).toBe(400);

    // Valid response conforms strictly to schema
    const valid = await getProducts(
      new Request(`${ORIGIN}/api/products?limit=20&status=ACTIVE`, {
        headers: { Cookie: authCookie },
      }),
    );
    expect(valid.status).toBe(200);
    const body = listProductsResponseDtoSchema.parse(await valid.json());
    expect(body.hasMore).toBe(false);
    expect(body.items[0]?.cost?.cogs).toBe("71000");
    expect(body.items[0]?.cost?.adsPerUnit).toBeNull();
    expect(body.items[0]?.listings[0]?.provider).toBe("simulator-a");
    expect(body.items[0]?.hasMoreListings).toBe(true);

    // DG-3.4 out-of-scope check: no public POST/PATCH/DELETE handlers on /api/products
    const routeExports = productsRouteModule as Record<string, unknown>;
    expect(typeof routeExports.GET).toBe("function");
    expect(routeExports.POST).toBeUndefined();
    expect(routeExports.PATCH).toBeUndefined();
    expect(routeExports.DELETE).toBeUndefined();
  });

  it("enforces canonical lowercase provider & exhaustive boolean capabilities on GET /api/connections without leaking credentials (DG-3.1, DG-3.2)", async () => {
    const { getConnections } = createCatalogHarness({});
    const authCookie = `${SESSION_COOKIE_NAME}=${SESSION_TOKEN}`;

    // Uppercase SIMULATOR_A rejected with 400 VALIDATION_ERROR
    const badProvider = await getConnections(
      new Request(`${ORIGIN}/api/connections?provider=SIMULATOR_A`, {
        headers: { Cookie: authCookie },
      }),
    );
    expect(badProvider.status).toBe(400);
    expect((await badProvider.json()).code).toBe("VALIDATION_ERROR");

    const ok = await getConnections(
      new Request(`${ORIGIN}/api/connections?provider=simulator-a&status=CONNECTED`, {
        headers: { Cookie: authCookie },
      }),
    );
    expect(ok.status).toBe(200);
    const rawText = await ok.text();
    expect(rawText).not.toContain("credentialRef");
    expect(rawText).not.toContain("SIMULATOR_SERVICE_TOKEN");

    const parsed = listConnectionsResponseDtoSchema.parse(JSON.parse(rawText));
    expect(parsed.items[0]?.provider).toBe("simulator-a");
    expect(parsed.items[0]?.capabilities).toEqual({
      readProducts: true,
      readPrice: true,
      writePrice: true,
      readOrders: false,
      readStock: false,
      writeStock: false,
    });
  });

  it("enforces Origin, CSRF, UUID validation, empty body, cross-tenant 404 (C06), and fail-closed 503 unwired sync on POST /api/connections/:id/sync", async () => {
    const { postSync } = createCatalogHarness({ catalogSyncPort: null });
    const authCookie = `${SESSION_COOKIE_NAME}=${SESSION_TOKEN}`;

    // Missing Origin -> 403 FORBIDDEN
    const noOrigin = await postSync(
      new Request(`${ORIGIN}/api/connections/${CONN_A}/sync`, {
        method: "POST",
        headers: { Cookie: authCookie, "X-CSRF-Token": CSRF_TOKEN },
      }),
      { params: Promise.resolve({ id: CONN_A }) },
    );
    expect(noOrigin.status).toBe(403);
    expect((await noOrigin.json()).code).toBe("FORBIDDEN");

    // Wrong CSRF token -> 403 FORBIDDEN
    const badCsrf = await postSync(
      new Request(`${ORIGIN}/api/connections/${CONN_A}/sync`, {
        method: "POST",
        headers: { Cookie: authCookie, Origin: ORIGIN, "X-CSRF-Token": "wrong-token" },
      }),
      { params: Promise.resolve({ id: CONN_A }) },
    );
    expect(badCsrf.status).toBe(403);
    expect((await badCsrf.json()).code).toBe("FORBIDDEN");

    // Malformed UUID -> 400 VALIDATION_ERROR
    const badUuid = await postSync(
      new Request(`${ORIGIN}/api/connections/not-a-uuid/sync`, {
        method: "POST",
        headers: { Cookie: authCookie, Origin: ORIGIN, "X-CSRF-Token": CSRF_TOKEN },
      }),
      { params: Promise.resolve({ id: "not-a-uuid" }) },
    );
    expect(badUuid.status).toBe(400);
    expect((await badUuid.json()).code).toBe("VALIDATION_ERROR");

    // Non-empty body with client workspaceId tampering -> 400 VALIDATION_ERROR
    const badBody = await postSync(
      new Request(`${ORIGIN}/api/connections/${CONN_A}/sync`, {
        method: "POST",
        headers: {
          Cookie: authCookie,
          Origin: ORIGIN,
          "X-CSRF-Token": CSRF_TOKEN,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ workspaceId: WS_B }),
      }),
      { params: Promise.resolve({ id: CONN_A }) },
    );
    expect(badBody.status).toBe(400);
    expect((await badBody.json()).code).toBe("VALIDATION_ERROR");

    // Cross-tenant connection ID -> 404 NOT_FOUND (ADR-002 C06)
    const crossTenant = await postSync(
      new Request(`${ORIGIN}/api/connections/${CONN_B}/sync`, {
        method: "POST",
        headers: { Cookie: authCookie, Origin: ORIGIN, "X-CSRF-Token": CSRF_TOKEN },
      }),
      { params: Promise.resolve({ id: CONN_B }) },
    );
    expect(crossTenant.status).toBe(404);
    expect((await crossTenant.json()).code).toBe("NOT_FOUND");

    // Valid owned connection when live adapter unwired -> 503 PROVIDER_UNAVAILABLE (zero fake success)
    const unwired = await postSync(
      new Request(`${ORIGIN}/api/connections/${CONN_A}/sync`, {
        method: "POST",
        headers: { Cookie: authCookie, Origin: ORIGIN, "X-CSRF-Token": CSRF_TOKEN },
      }),
      { params: Promise.resolve({ id: CONN_A }) },
    );
    expect(unwired.status).toBe(503);
    expect((await unwired.json()).code).toBe("PROVIDER_UNAVAILABLE");
  });

  it("returns 200 canonical SyncConnectionResponseDto when a valid test-double MarketplaceCatalogSyncPort is wired", async () => {
    const now = new Date("2026-12-20T10:00:00.000Z");
    const syncPort: MarketplaceCatalogSyncPort = {
      fetchCatalogSnapshot: vi.fn().mockResolvedValue({
        observedAt: now,
        items: [
          {
            externalListingId: "EXT-01",
            externalVariantId: null,
            variantLabel: null,
            providerSku: "KOPI-250",
            title: "Kopi Arabika Gayo 250g",
            price: 100_000n,
            currencyCode: "IDR",
            stockSnapshot: "42",
            status: "ACTIVE",
            observedAt: now,
          },
        ],
      }),
    };

    const { postSync } = createCatalogHarness({ catalogSyncPort: syncPort });
    const res = await postSync(
      new Request(`${ORIGIN}/api/connections/${CONN_A}/sync`, {
        method: "POST",
        headers: {
          Cookie: `${SESSION_COOKIE_NAME}=${SESSION_TOKEN}`,
          Origin: ORIGIN,
          "X-CSRF-Token": CSRF_TOKEN,
        },
      }),
      { params: Promise.resolve({ id: CONN_A }) },
    );

    expect(res.status).toBe(200);
    const body = syncConnectionResponseDtoSchema.parse(await res.json());
    expect(body).toEqual({
      synced: 1,
      lastSyncedAt: now.toISOString(),
    });
  });
});
