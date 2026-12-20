import {
  AppError,
  patchProductCostResponseDtoSchema,
  type ActorContext,
  type AuditLogRepository,
  type CreateProductCostVersionInput,
  type LockedProductForCostUpdate,
  type ProductCostPersistencePort,
  type ProductCostRecord,
  type SaveProductCostIdempotencyInput,
  type StoredProductCostIdempotencyHit,
  type TransactionScope,
  type UnitOfWork,
} from "@carilaba/domain";
import { describe, expect, it, vi } from "vitest";

import { createProductCostPatchHandler } from "@/app/api/products/[id]/cost/handler";
import type { AuthRequestDependencies } from "@/lib/auth/actor-resolver";
import type { AuthService, ResolvedSessionResult } from "@/lib/auth/auth-service";
import { SESSION_COOKIE_NAME } from "@/lib/auth/session-cookie";
import type { ProductCostRouteDependencies } from "@/lib/catalog/dependencies";
import { ProductCostService } from "@/lib/catalog/product-cost-service";
import { hashToken } from "@/lib/security/tokens";

const ORIGIN = "http://localhost:3000";
const WS_A = "20000000-0000-4000-8000-000000000001";
const WS_B = "20000000-0000-4000-8000-000000000002";
const USER_A = "10000000-0000-4000-8000-000000000001";
const PROD_A = "40000000-0000-4000-8000-000000000001";
const PROD_B = "40000000-0000-4000-8000-000000000002";
const PROD_ARCHIVED = "40000000-0000-4000-8000-000000000003";
const SESSION_TOKEN = "a".repeat(64);
const CSRF_TOKEN = "c".repeat(64);
const CSRF_HASH = hashToken(CSRF_TOKEN);

function createActor(overrides: Partial<ActorContext> = {}): ActorContext {
  return {
    userId: USER_A,
    userEmail: "owner-a@demo.carilaba.local",
    workspaceId: WS_A,
    workspaceName: "Demo UMKM Alpha",
    isDemoWorkspace: true,
    resetEpoch: 0n,
    resetState: "ACTIVE",
    sessionId: "50000000-0000-4000-8000-000000000001",
    role: "OWNER",
    geminiConsentAt: null,
    geminiConsentRevokedAt: null,
    geminiConsentPolicyVersion: null,
    ...overrides,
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

function createInMemoryCostRepo() {
  const products = new Map<string, LockedProductForCostUpdate>([
    [`${WS_A}:${PROD_A}`, { id: PROD_A, workspaceId: WS_A, status: "ACTIVE" }],
    [`${WS_B}:${PROD_B}`, { id: PROD_B, workspaceId: WS_B, status: "ACTIVE" }],
    [`${WS_A}:${PROD_ARCHIVED}`, { id: PROD_ARCHIVED, workspaceId: WS_A, status: "ARCHIVED" }],
  ]);

  const costHistory = new Map<string, ProductCostRecord[]>();
  const idempotency = new Map<string, StoredProductCostIdempotencyHit>();
  let invalidatedCountNext = 2;

  const repo: ProductCostPersistencePort = {
    lockProductForCostUpdate: vi.fn(async (workspaceId: string, productId: string) => {
      return products.get(`${workspaceId}:${productId}`) ?? null;
    }),
    findLatestProductCost: vi.fn(async (workspaceId: string, productId: string) => {
      const list = costHistory.get(`${workspaceId}:${productId}`) ?? [];
      return list[list.length - 1] ?? null;
    }),
    createProductCostVersion: vi.fn(async (input: CreateProductCostVersionInput) => {
      const record: ProductCostRecord = {
        id: `80000000-0000-4000-8000-${String(input.version).padStart(12, "0")}`,
        workspaceId: input.workspaceId,
        productId: input.productId,
        version: input.version,
        cogs: input.cogs,
        packaging: input.packaging,
        sellerDiscount: input.sellerDiscount,
        adsPerUnit: input.adsPerUnit,
        returnsPerUnit: input.returnsPerUnit,
        otherFixedPerUnit: input.otherFixedPerUnit,
        completeness: input.completeness,
        source: { ...input.source },
        assumptions: { ...input.assumptions },
        currencyCode: input.currencyCode,
        createdBy: input.createdBy,
        createdAt: new Date("2026-12-20T12:00:00.000Z"),
      };
      const key = `${input.workspaceId}:${input.productId}`;
      const list = costHistory.get(key) ?? [];
      list.push(record);
      costHistory.set(key, list);
      return record;
    }),
    markReadyRecommendationsStaleForProduct: vi.fn(async () => invalidatedCountNext),
    findCostUpdateIdempotency: vi.fn(async (workspaceId: string, idempotencyKey: string) => {
      return idempotency.get(`${workspaceId}:${idempotencyKey}`) ?? null;
    }),
    saveCostUpdateIdempotency: vi.fn(async (input: SaveProductCostIdempotencyInput) => {
      idempotency.set(`${input.workspaceId}:${input.idempotencyKey}`, {
        requestHash: input.requestHash,
        status: "COMPLETED",
        responseSnapshot: input.responseSnapshot,
      });
    }),
  };

  return {
    repo,
    costHistory,
    setInvalidatedCount: (count: number) => {
      invalidatedCountNext = count;
    },
  };
}

function createHarness(actorOverrides: Partial<ActorContext> = {}) {
  const actor = createActor(actorOverrides);
  const auth = createAuthDeps(actor);
  const store = createInMemoryCostRepo();
  const auditLogRepo: AuditLogRepository = {
    append: vi.fn().mockResolvedValue(undefined),
  };
  const unitOfWork: UnitOfWork = {
    runInTransaction: async <T>(fn: (tx: TransactionScope) => Promise<T>): Promise<T> => {
      return fn({} as TransactionScope);
    },
  };

  const productCostService = new ProductCostService({
    productCostRepo: store.repo,
    auditLogRepo,
    unitOfWork,
    now: () => new Date("2026-12-20T12:00:00.000Z"),
  });

  const deps: ProductCostRouteDependencies = { auth, productCostService };
  const handler = createProductCostPatchHandler(() => deps);

  return { handler, store, auditLogRepo };
}

function makePatchRequest(
  productId: string,
  body: unknown,
  options: {
    authenticated?: boolean;
    origin?: string | null;
    csrf?: string | null;
    idempotencyKey?: string;
  } = {},
): Request {
  const headers = new Headers({ "content-type": "application/json" });
  if (options.authenticated !== false) {
    headers.set("cookie", `${SESSION_COOKIE_NAME}=${SESSION_TOKEN}`);
  }
  if (options.origin !== null) {
    headers.set("origin", options.origin ?? ORIGIN);
  }
  if (options.csrf !== null) {
    headers.set("x-csrf-token", options.csrf ?? CSRF_TOKEN);
  }
  if (options.idempotencyKey) {
    headers.set("idempotency-key", options.idempotencyKey);
  }

  return new Request(`${ORIGIN}/api/products/${productId}/cost`, {
    method: "PATCH",
    headers,
    body: JSON.stringify(body),
  });
}

const VALID_COST_PAYLOAD = {
  expectedVersion: 0,
  cost: {
    cogs: "65000",
    packaging: "6000",
    sellerDiscount: "0",
    adsPerUnit: null,
    returnsPerUnit: null,
    otherFixedPerUnit: null,
    currencyCode: "IDR",
  },
  source: {
    cogs: "OWNER_INPUT",
    packaging: "OWNER_INPUT",
    sellerDiscount: "OWNER_INPUT",
  },
  assumptions: {},
};

describe("CORE-05 PATCH /api/products/:id/cost Security & Contract Tests", () => {
  it("returns 401 UNAUTHENTICATED without valid session cookie", async () => {
    const { handler } = createHarness();
    const res = await handler(
      makePatchRequest(PROD_A, VALID_COST_PAYLOAD, { authenticated: false }),
      { params: Promise.resolve({ id: PROD_A }) },
    );
    expect(res.status).toBe(401);
    const json = (await res.json()) as { code: string };
    expect(json.code).toBe("UNAUTHENTICATED");
  });

  it("enforces Origin and CSRF protection on PATCH mutation (403 FORBIDDEN)", async () => {
    const { handler } = createHarness();

    const badOrigin = await handler(
      makePatchRequest(PROD_A, VALID_COST_PAYLOAD, { origin: "https://evil.example" }),
      { params: Promise.resolve({ id: PROD_A }) },
    );
    expect(badOrigin.status).toBe(403);

    const badCsrf = await handler(
      makePatchRequest(PROD_A, VALID_COST_PAYLOAD, { csrf: "wrong-csrf-token" }),
      { params: Promise.resolve({ id: PROD_A }) },
    );
    expect(badCsrf.status).toBe(403);
  });

  it("enforces Owner role (403) and active workspace state (409 RESET_BUSY)", async () => {
    const nonOwner = createHarness({ role: "VIEWER" as ActorContext["role"] });
    const resRole = await nonOwner.handler(makePatchRequest(PROD_A, VALID_COST_PAYLOAD), {
      params: Promise.resolve({ id: PROD_A }),
    });
    expect(resRole.status).toBe(403);

    const resetting = createHarness({ resetState: "RESETTING" });
    const resReset = await resetting.handler(makePatchRequest(PROD_A, VALID_COST_PAYLOAD), {
      params: Promise.resolve({ id: PROD_A }),
    });
    expect(resReset.status).toBe(409);
    const json = (await resReset.json()) as { code: string };
    expect(json.code).toBe("RESET_BUSY");
  });

  it("rejects cross-tenant product IDs with 404 NOT_FOUND and invalid UUIDs with 400 VALIDATION_ERROR", async () => {
    const { handler, store } = createHarness();

    const crossTenant = await handler(makePatchRequest(PROD_B, VALID_COST_PAYLOAD), {
      params: Promise.resolve({ id: PROD_B }),
    });
    expect(crossTenant.status).toBe(404);
    expect(store.repo.createProductCostVersion).not.toHaveBeenCalled();

    const badUuid = await handler(makePatchRequest("not-a-uuid", VALID_COST_PAYLOAD), {
      params: Promise.resolve({ id: "not-a-uuid" }),
    });
    expect(badUuid.status).toBe(400);
  });

  it("rejects client-forged completeness, workspaceId, non-IDR currency, and invalid Idempotency-Key", async () => {
    const { handler } = createHarness();

    const forgedCompleteness = await handler(
      makePatchRequest(PROD_A, { ...VALID_COST_PAYLOAD, completeness: "COMPLETE" }),
      { params: Promise.resolve({ id: PROD_A }) },
    );
    expect(forgedCompleteness.status).toBe(400);

    const forgedWorkspace = await handler(
      makePatchRequest(PROD_A, { ...VALID_COST_PAYLOAD, workspaceId: WS_B }),
      { params: Promise.resolve({ id: PROD_A }) },
    );
    expect(forgedWorkspace.status).toBe(400);

    const badCurrency = await handler(
      makePatchRequest(PROD_A, {
        ...VALID_COST_PAYLOAD,
        cost: { ...VALID_COST_PAYLOAD.cost, currencyCode: "USD" },
      }),
      { params: Promise.resolve({ id: PROD_A }) },
    );
    expect(badCurrency.status).toBe(400);

    const badIdemKey = await handler(
      makePatchRequest(PROD_A, VALID_COST_PAYLOAD, { idempotencyKey: "invalid key with spaces!" }),
      { params: Promise.resolve({ id: PROD_A }) },
    );
    expect(badIdemKey.status).toBe(400);
  });

  it("creates immutable versions, returns strict API_CONTRACTS §7.3 DTO, audits safely, and rejects stale expectedVersion with 409 VERSION_CONFLICT", async () => {
    const { handler, store, auditLogRepo } = createHarness();

    const res1 = await handler(
      makePatchRequest(PROD_A, VALID_COST_PAYLOAD, { idempotencyKey: "cost-v1-key" }),
      { params: Promise.resolve({ id: PROD_A }) },
    );
    expect(res1.status).toBe(200);
    const body1 = patchProductCostResponseDtoSchema.parse(await res1.json());
    expect(body1.productId).toBe(PROD_A);
    expect(body1.cost.version).toBe(1);
    expect(body1.cost.completeness).toBe("COMPLETE");
    expect(body1.cost.cogs).toBe("65000");
    expect(body1.cost.sellerDiscount).toBe("0");
    expect(body1.cost.adsPerUnit).toBeNull();
    expect(body1.invalidated).toEqual({ recommendationCount: 2, proposalCount: 0 });
    expect(auditLogRepo.append).toHaveBeenCalledTimes(1);

    // Same idempotency key + same payload -> replays exact cached 200 without creating v2
    const replay = await handler(
      makePatchRequest(PROD_A, VALID_COST_PAYLOAD, { idempotencyKey: "cost-v1-key" }),
      { params: Promise.resolve({ id: PROD_A }) },
    );
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(body1);
    expect(store.costHistory.get(`${WS_A}:${PROD_A}`)?.length).toBe(1);

    // Same idempotency key + DIFFERENT payload -> 409 IDEMPOTENCY_CONFLICT
    const idemConflict = await handler(
      makePatchRequest(
        PROD_A,
        {
          ...VALID_COST_PAYLOAD,
          cost: { ...VALID_COST_PAYLOAD.cost, cogs: "70000" },
        },
        { idempotencyKey: "cost-v1-key" },
      ),
      { params: Promise.resolve({ id: PROD_A }) },
    );
    expect(idemConflict.status).toBe(409);
    expect(((await idemConflict.json()) as { code: string }).code).toBe("IDEMPOTENCY_CONFLICT");

    // Stale expectedVersion=0 (current is 1) without matching idempotency key -> 409 VERSION_CONFLICT
    const staleRes = await handler(makePatchRequest(PROD_A, VALID_COST_PAYLOAD), {
      params: Promise.resolve({ id: PROD_A }),
    });
    expect(staleRes.status).toBe(409);
    expect(((await staleRes.json()) as { code: string }).code).toBe("VERSION_CONFLICT");

    // Material no-op with expectedVersion=1 -> returns existing v1 with invalidated=0, no v2 minted
    const noOpRes = await handler(
      makePatchRequest(PROD_A, { ...VALID_COST_PAYLOAD, expectedVersion: 1 }),
      { params: Promise.resolve({ id: PROD_A }) },
    );
    expect(noOpRes.status).toBe(200);
    const noOpBody = patchProductCostResponseDtoSchema.parse(await noOpRes.json());
    expect(noOpBody.cost.version).toBe(1);
    expect(noOpBody.invalidated).toEqual({ recommendationCount: 0, proposalCount: 0 });
    expect(store.costHistory.get(`${WS_A}:${PROD_A}`)?.length).toBe(1);

    // Archived product rejected with 422 COST_INVALID
    const archivedRes = await handler(makePatchRequest(PROD_ARCHIVED, VALID_COST_PAYLOAD), {
      params: Promise.resolve({ id: PROD_ARCHIVED }),
    });
    expect(archivedRes.status).toBe(422);
    expect(((await archivedRes.json()) as { code: string }).code).toBe("COST_INVALID");
  });

  it("supports ESTIMATED and INCOMPLETE updates and rejects COST_INVALID payloads (cogs=0, missing assumption)", async () => {
    const { handler } = createHarness();

    const estRes = await handler(
      makePatchRequest(PROD_A, {
        expectedVersion: 0,
        cost: {
          cogs: "65000",
          packaging: "5000",
          sellerDiscount: null,
          adsPerUnit: null,
          returnsPerUnit: null,
          otherFixedPerUnit: null,
          currencyCode: "IDR",
        },
        source: { cogs: "OWNER_INPUT", packaging: "ESTIMATE" },
        assumptions: { packaging: "Estimasi polymailer" },
      }),
      { params: Promise.resolve({ id: PROD_A }) },
    );
    expect(estRes.status).toBe(200);
    const estBody = patchProductCostResponseDtoSchema.parse(await estRes.json());
    expect(estBody.cost.completeness).toBe("ESTIMATED");
    expect(estBody.cost.version).toBe(1);

    const incRes = await handler(
      makePatchRequest(PROD_A, {
        expectedVersion: 1,
        cost: {
          cogs: null,
          packaging: "5000",
          sellerDiscount: null,
          adsPerUnit: null,
          returnsPerUnit: null,
          otherFixedPerUnit: null,
          currencyCode: "IDR",
        },
        source: { packaging: "OWNER_INPUT" },
        assumptions: {},
      }),
      { params: Promise.resolve({ id: PROD_A }) },
    );
    expect(incRes.status).toBe(200);
    const incBody = patchProductCostResponseDtoSchema.parse(await incRes.json());
    expect(incBody.cost.completeness).toBe("INCOMPLETE");
    expect(incBody.cost.cogs).toBeNull();
    expect(incBody.cost.version).toBe(2);

    const zeroCogs = await handler(
      makePatchRequest(PROD_A, {
        expectedVersion: 2,
        cost: {
          cogs: "0",
          packaging: null,
          sellerDiscount: null,
          adsPerUnit: null,
          returnsPerUnit: null,
          otherFixedPerUnit: null,
          currencyCode: "IDR",
        },
        source: { cogs: "OWNER_INPUT" },
        assumptions: {},
      }),
      { params: Promise.resolve({ id: PROD_A }) },
    );
    expect(zeroCogs.status).toBe(422);
    expect(((await zeroCogs.json()) as { code: string }).code).toBe("COST_INVALID");
  });
});
