import { randomUUID } from "node:crypto";

import {
  AppError,
  type ActorContext,
  type AuditLogRepository,
  type CatalogConnectionRecord,
  type CatalogPersistencePort,
  type SimulatorFaultControlPort,
  type SimulatorFaultPersistencePort,
  type TransactionScope,
  type UnitOfWork,
} from "@carilaba/domain";
import {
  SimulatorFaultControlAdapter,
  SimulatorHttpClient,
  SimulatorMarketplaceAdapter,
} from "@carilaba/integrations";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createConnectionPatchHandler } from "@/app/api/connections/[id]/handler";
import type { AuthRequestDependencies } from "@/lib/auth/actor-resolver";
import type { AuthService, ResolvedSessionResult } from "@/lib/auth/auth-service";
import { SESSION_COOKIE_NAME } from "@/lib/auth/session-cookie";
import { CatalogService } from "@/lib/catalog/catalog-service";
import type { CatalogRouteDependencies } from "@/lib/catalog/dependencies";
import { setSecurityLogObserver } from "@/lib/security/logger";
import { hashToken } from "@/lib/security/tokens";

import {
  InMemorySimulatorStore,
  startSimulatorServer,
  type RunningSimulatorServer,
} from "../../apps/simulator/src/index";

const ORIGIN = "http://localhost:3000";
const WS_A = "20000000-0000-4000-8000-000000000001";
const USER_A = "10000000-0000-4000-8000-000000000001";
const CONN_A = "30000000-0000-4000-8000-000000000001";
const SESSION_TOKEN = "a".repeat(64);
const CSRF_TOKEN = "c".repeat(64);
const CSRF_HASH = hashToken(CSRF_TOKEN);
const SIM_SECRET_TOKEN = "sec-suite-simulator-bearer-secret-0123456789";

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
      isProduction: false,
      appOrigin: ORIGIN,
    },
  };
}

function createPatchRequest(
  connectionId: string,
  body: unknown,
  options: {
    readonly cookie?: string | null;
    readonly origin?: string | null;
    readonly csrf?: string | null;
    readonly idempotencyKey?: string;
  } = {},
): Request {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (options.cookie !== null) {
    headers.Cookie = `${SESSION_COOKIE_NAME}=${options.cookie ?? SESSION_TOKEN}`;
  }
  if (options.origin !== null) {
    headers.Origin = options.origin ?? ORIGIN;
  }
  if (options.csrf !== null) {
    headers["X-CSRF-Token"] = options.csrf ?? CSRF_TOKEN;
  }
  if (options.idempotencyKey) {
    headers["Idempotency-Key"] = options.idempotencyKey;
  }

  return new Request(`${ORIGIN}/api/connections/${connectionId}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify(body),
  });
}

describe("CORE-04 Security & Access Boundary Verification (PATCH /api/connections/:id & Simulator Wire)", () => {
  const capturedLogs: string[] = [];
  let simStore: InMemorySimulatorStore;
  let simServer: RunningSimulatorServer;
  let faultControlPort: SimulatorFaultControlPort;

  beforeAll(async () => {
    simStore = new InMemorySimulatorStore();
    simServer = await startSimulatorServer({
      host: "127.0.0.1",
      port: 0,
      serviceToken: SIM_SECRET_TOKEN,
      store: simStore,
      logObserver: (line) => capturedLogs.push(line),
    });

    const httpClient = new SimulatorHttpClient(
      {
        simulatorABaseUrl: simServer.simABaseUrl,
        simulatorBBaseUrl: simServer.simBBaseUrl,
        serviceToken: SIM_SECRET_TOKEN,
        readTimeoutMs: 2_000,
        writeTimeoutMs: 2_000,
        resetTimeoutMs: 2_000,
      },
      { telemetryObserver: (line) => capturedLogs.push(line) },
    );
    const adapter = new SimulatorMarketplaceAdapter(httpClient, {
      env: { REAL_WRITE_ENABLED: "false" },
    });
    faultControlPort = new SimulatorFaultControlAdapter(adapter);
    setSecurityLogObserver((line) => capturedLogs.push(line));
  });

  afterAll(async () => {
    setSecurityLogObserver(null);
    await simServer.stop();
    await simStore.close();
  });

  function buildRouteDeps(
    options: {
      readonly actor?: ActorContext;
      readonly connection?: CatalogConnectionRecord | null;
      readonly wired?: boolean;
    } = {},
  ): CatalogRouteDependencies {
    const actor = options.actor ?? createActor();
    const now = new Date("2026-12-20T00:00:00.000Z");
    const defaultConn: CatalogConnectionRecord = {
      id: CONN_A,
      workspaceId: WS_A,
      provider: "simulator-a",
      externalShopId: "sim-a-shop-1",
      displayName: "Toko Simulator A",
      isSimulator: true,
      status: "CONNECTED",
      capabilities: ["LIST_PRODUCTS", "GET_PRICE", "UPDATE_PRICE"],
      simulatorFailMode: "NORMAL",
      simulatorFailListingId: null,
      lastSyncedAt: null,
      lastSyncErrorCode: null,
      createdAt: now,
      updatedAt: now,
    };

    const catalogRepo: CatalogPersistencePort = {
      listProducts: vi.fn(),
      findLatestCostsByProductIds: vi.fn(),
      listBoundedListingsByProductIds: vi.fn(),
      findConnectionById: vi
        .fn()
        .mockResolvedValue(options.connection === undefined ? defaultConn : options.connection),
      listConnections: vi.fn(),
      listProductsForMatching: vi.fn(),
      listExistingListingsByConnection: vi.fn(),
      applySyncedListings: vi.fn(),
      markConnectionSyncSucceeded: vi.fn(),
      markConnectionSyncFailed: vi.fn(),
    };

    const faultPersistence: SimulatorFaultPersistencePort = {
      updateConnectionSimulatorFaultConfig: vi.fn().mockResolvedValue(undefined),
      findFaultControlIdempotency: vi.fn().mockResolvedValue(null),
      saveFaultControlIdempotency: vi.fn().mockResolvedValue(undefined),
    };

    const auditLogRepo: AuditLogRepository = {
      append: vi.fn().mockResolvedValue({
        id: "audit-sec-1",
        workspaceId: actor.workspaceId,
        actorType: "USER",
        actorId: actor.userId,
        event: "CONNECTION_FAULT_MODE_UPDATED",
        entityType: "MarketplaceConnection",
        entityId: CONN_A,
        proposalId: null,
        executionId: null,
        version: null,
        payloadRedacted: {},
        correlationId: "sec-corr",
        resetEpoch: 0n,
        createdAt: now,
      }),
      listByWorkspace: vi.fn(),
    };

    const fakeTx = { brand: "TransactionScope" } as TransactionScope;
    const unitOfWork: UnitOfWork = {
      runInTransaction: vi.fn(async (work) => work(fakeTx)),
    };

    return {
      auth: createAuthDeps(actor),
      catalogService: new CatalogService({
        catalogRepo,
        simulatorFaultPersistence: faultPersistence,
        auditLogRepo,
        unitOfWork,
        catalogSyncPort: null,
        simulatorFaultControlPort: options.wired === false ? null : faultControlPort,
      }),
    };
  }

  it("enforces Session, Origin, CSRF, Owner authorization, and strict ADR-006 400 VALIDATION_ERROR on PATCH /api/connections/:id", async () => {
    const handler = createConnectionPatchHandler(() => buildRouteDeps());

    // Missing session -> 401
    const unauth = await handler(
      createPatchRequest(CONN_A, { failMode: "RATE_LIMITED" }, { cookie: null }),
      { params: Promise.resolve({ id: CONN_A }) },
    );
    expect(unauth.status).toBe(401);

    // Invalid Origin -> 403
    const badOrigin = await handler(
      createPatchRequest(
        CONN_A,
        { failMode: "RATE_LIMITED" },
        { origin: "https://evil.example.com" },
      ),
      { params: Promise.resolve({ id: CONN_A }) },
    );
    expect(badOrigin.status).toBe(403);

    // Missing CSRF -> 403
    const noCsrf = await handler(
      createPatchRequest(CONN_A, { failMode: "RATE_LIMITED" }, { csrf: null }),
      { params: Promise.resolve({ id: CONN_A }) },
    );
    expect(noCsrf.status).toBe(403);

    // Non-owner role -> 403 FORBIDDEN
    const nonOwnerHandler = createConnectionPatchHandler(() =>
      buildRouteDeps({ actor: createActor({ role: "MEMBER" as never }) }),
    );
    const nonOwner = await nonOwnerHandler(
      createPatchRequest(CONN_A, { failMode: "RATE_LIMITED" }),
      { params: Promise.resolve({ id: CONN_A }) },
    );
    expect(nonOwner.status).toBe(403);

    // Strict Zod: unrecognized client workspaceId tampering -> 400 VALIDATION_ERROR (ADR-006, never 422)
    const tampered = await handler(
      createPatchRequest(CONN_A, { failMode: "RATE_LIMITED", workspaceId: randomUUID() }),
      { params: Promise.resolve({ id: CONN_A }) },
    );
    expect(tampered.status).toBe(400);
    expect(((await tampered.json()) as { code: string }).code).toBe("VALIDATION_ERROR");

    // Invalid combination: NORMAL with non-null failListingId -> 400 VALIDATION_ERROR
    const invalidCombo = await handler(
      createPatchRequest(CONN_A, { failMode: "NORMAL", failListingId: "EXT-SIM-A-KOPI-01" }),
      { params: Promise.resolve({ id: CONN_A }) },
    );
    expect(invalidCombo.status).toBe(400);
    expect(((await invalidCombo.json()) as { code: string }).code).toBe("VALIDATION_ERROR");

    // Unwired runtime fails closed with 503 PROVIDER_UNAVAILABLE (never SIMULATOR_CONFIGURATION_FAILED)
    const unwiredHandler = createConnectionPatchHandler(() => buildRouteDeps({ wired: false }));
    const unwired = await unwiredHandler(
      createPatchRequest(CONN_A, { failMode: "FAIL_BEFORE_WRITE" }),
      { params: Promise.resolve({ id: CONN_A }) },
    );
    expect(unwired.status).toBe(503);
    const unwiredBody = (await unwired.json()) as { code: string };
    expect(unwiredBody.code).toBe("PROVIDER_UNAVAILABLE");
  });

  it("blocks direct simulator security probes (invalid headers, path traversal, auth bypass) and guarantees zero token leakage", async () => {
    // 1. Missing Bearer token
    const noToken = await fetch(`${simServer.simABaseUrl}/listings`, {
      headers: { "X-Workspace-Id": WS_A },
    });
    expect(noToken.status).toBe(401);

    // 2. Spoofed non-UUID X-Workspace-Id
    const badWorkspace = await fetch(`${simServer.simABaseUrl}/listings`, {
      headers: {
        Authorization: `Bearer ${SIM_SECRET_TOKEN}`,
        "X-Workspace-Id": "' OR 1=1 --",
      },
    });
    expect(badWorkspace.status).toBe(400);

    // 3. Invalid X-Reset-Epoch
    const badEpoch = await fetch(`${simServer.simABaseUrl}/listings`, {
      headers: {
        Authorization: `Bearer ${SIM_SECRET_TOKEN}`,
        "X-Workspace-Id": WS_A,
        "X-Reset-Epoch": "-5",
      },
    });
    expect(badEpoch.status).toBe(400);

    // 4. Encoded path traversal in externalListingId
    const traversal = await fetch(
      `${simServer.simABaseUrl}/listings/${encodeURIComponent("../../faults")}/price`,
      {
        headers: {
          Authorization: `Bearer ${SIM_SECRET_TOKEN}`,
          "X-Workspace-Id": WS_A,
        },
      },
    );
    expect(traversal.status).toBe(400);

    // 5. Successful PATCH /api/connections/:id end-to-end never exposes SIM_SECRET_TOKEN in response or logs
    const validHandler = createConnectionPatchHandler(() => buildRouteDeps());
    const okRes = await validHandler(
      createPatchRequest(CONN_A, { failMode: "FAIL_ONCE", failListingId: "EXT-SIM-A-KOPI-01" }),
      { params: Promise.resolve({ id: CONN_A }) },
    );
    expect(okRes.status).toBe(200);
    const okText = await okRes.text();
    expect(okText).not.toContain(SIM_SECRET_TOKEN);

    for (const line of capturedLogs) {
      expect(line).not.toContain(SIM_SECRET_TOKEN);
    }
  });
});
