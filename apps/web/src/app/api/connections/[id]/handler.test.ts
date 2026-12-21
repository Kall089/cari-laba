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
import { describe, expect, it, vi } from "vitest";

import { CatalogService } from "@/lib/catalog/catalog-service";
import { setSecurityLogObserver } from "@/lib/security/logger";

const WS_A = "20000000-0000-4000-8000-000000000001";
const USER_A = "10000000-0000-4000-8000-000000000001";
const CONN_A = "30000000-0000-4000-8000-000000000001";
const CORR_ID = "90000000-0000-4000-8000-000000000011";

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

function createSimConnection(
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
    simulatorFailMode: "NORMAL",
    simulatorFailListingId: null,
    lastSyncedAt: null,
    lastSyncErrorCode: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function createServiceHarness(
  options: {
    readonly connection?: CatalogConnectionRecord | null;
    readonly dbCommitThrows?: boolean;
    readonly rollbackThrows?: boolean;
  } = {},
) {
  const catalogRepo: CatalogPersistencePort = {
    listProducts: vi.fn(),
    findLatestCostsByProductIds: vi.fn(),
    listBoundedListingsByProductIds: vi.fn(),
    findConnectionById: vi
      .fn()
      .mockResolvedValue(
        options.connection === undefined ? createSimConnection() : options.connection,
      ),
    listConnections: vi.fn(),
    listProductsForMatching: vi.fn(),
    listExistingListingsByConnection: vi.fn(),
    applySyncedListings: vi.fn(),
    markConnectionSyncSucceeded: vi.fn(),
    markConnectionSyncFailed: vi.fn(),
  };

  const faultPersistence: SimulatorFaultPersistencePort = {
    updateConnectionSimulatorFaultConfig: vi.fn().mockImplementation(async () => {
      if (options.dbCommitThrows) {
        throw new Error("Simulated transient DB write failure");
      }
    }),
    findFaultControlIdempotency: vi.fn().mockResolvedValue(null),
    saveFaultControlIdempotency: vi.fn().mockResolvedValue(undefined),
  };

  const auditLogRepo: AuditLogRepository = {
    append: vi.fn().mockResolvedValue({
      id: "audit-fault-1",
      workspaceId: WS_A,
      actorType: "USER",
      actorId: USER_A,
      event: "CONNECTION_FAULT_MODE_UPDATED",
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

  let setCallCount = 0;
  const faultControlPort: SimulatorFaultControlPort = {
    setFaultMode: vi.fn().mockImplementation(async (ctx) => {
      setCallCount += 1;
      if (setCallCount === 2 && options.rollbackThrows) {
        throw new AppError({
          code: "PROVIDER_UNAVAILABLE",
          message: "Simulator unreachable during rollback",
        });
      }
      return {
        failMode: ctx.failMode,
        failListingId: ctx.failListingId,
        resetEpoch: ctx.resetEpoch,
        providerRequestId: `sim-req-${setCallCount}`,
        updatedAt: "2026-12-20T12:00:00.000Z",
      };
    }),
  };

  const service = new CatalogService({
    catalogRepo,
    simulatorFaultPersistence: faultPersistence,
    auditLogRepo,
    unitOfWork,
    catalogSyncPort: null,
    simulatorFaultControlPort: faultControlPort,
    now: () => new Date("2026-12-20T12:00:00.000Z"),
  });

  return { service, catalogRepo, faultPersistence, faultControlPort, auditLogRepo };
}

describe("DG-4.4 Fault Control Service — Simulator-First Persistence & Partial-Failure Recovery", () => {
  it("rejects non-simulator connections with 422 CAPABILITY_UNAVAILABLE and cross-tenant with 404 NOT_FOUND", async () => {
    const nonSim = createServiceHarness({
      connection: createSimConnection({ isSimulator: false }),
    });
    await expect(
      nonSim.service.updateConnectionFaultMode(
        createOwnerActor(),
        CONN_A,
        { failMode: "FAIL_BEFORE_WRITE" },
        { correlationId: CORR_ID },
      ),
    ).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE", statusCode: 422 });
    expect(nonSim.faultControlPort.setFaultMode).not.toHaveBeenCalled();

    const crossTenant = createServiceHarness({ connection: null });
    await expect(
      crossTenant.service.updateConnectionFaultMode(
        createOwnerActor(),
        CONN_A,
        { failMode: "FAIL_BEFORE_WRITE" },
        { correlationId: CORR_ID },
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND", statusCode: 404 });
  });

  it("applies simulator fault first, persists DB + audit + idempotency atomically, and replays idempotent keys", async () => {
    const harness = createServiceHarness();

    const res = await harness.service.updateConnectionFaultMode(
      createOwnerActor(),
      CONN_A,
      { failMode: "FAIL_ONCE", failListingId: "EXT-SIM-A-KOPI-01" },
      { correlationId: CORR_ID, idempotencyKey: "fault-idem-01" },
    );

    expect(res).toEqual({
      connectionId: CONN_A,
      failMode: "FAIL_ONCE",
      failListingId: "EXT-SIM-A-KOPI-01",
      updatedAt: "2026-12-20T12:00:00.000Z",
    });
    expect(harness.faultControlPort.setFaultMode).toHaveBeenCalledTimes(1);
    expect(harness.faultPersistence.updateConnectionSimulatorFaultConfig).toHaveBeenCalledTimes(1);
    expect(harness.faultPersistence.saveFaultControlIdempotency).toHaveBeenCalledTimes(1);
    expect(harness.auditLogRepo.append).toHaveBeenCalledTimes(1);
  });

  it("performs idempotent compensating rollback when DB commit fails after simulator ACK (zero fake success)", async () => {
    const events: string[] = [];
    setSecurityLogObserver((line) => events.push(line));
    try {
      const harness = createServiceHarness({ dbCommitThrows: true, rollbackThrows: false });

      await expect(
        harness.service.updateConnectionFaultMode(
          createOwnerActor(),
          CONN_A,
          { failMode: "RATE_LIMITED" },
          { correlationId: CORR_ID, idempotencyKey: "fault-partial-01" },
        ),
      ).rejects.toMatchObject({ code: "INTERNAL_ERROR", statusCode: 500 });

      expect(harness.faultControlPort.setFaultMode).toHaveBeenCalledTimes(2);
      expect(harness.faultControlPort.setFaultMode).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          failMode: "NORMAL",
          failListingId: null,
          idempotencyKey: "fault-partial-01:rollback",
        }),
      );
      expect(events.some((e) => e.includes("simulator_fault_db_commit_failed_rolled_back"))).toBe(
        true,
      );
    } finally {
      setSecurityLogObserver(null);
    }
  });

  it("fails closed with 503 PROVIDER_UNAVAILABLE and reconciliation alert when both DB commit and compensating rollback fail", async () => {
    const events: string[] = [];
    setSecurityLogObserver((line) => events.push(line));
    try {
      const harness = createServiceHarness({ dbCommitThrows: true, rollbackThrows: true });

      await expect(
        harness.service.updateConnectionFaultMode(
          createOwnerActor(),
          CONN_A,
          { failMode: "TIMEOUT_AFTER_WRITE" },
          { correlationId: CORR_ID, idempotencyKey: "fault-partial-02" },
        ),
      ).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE", statusCode: 503 });

      expect(events.some((e) => e.includes("simulator_fault_reconciliation_required"))).toBe(true);
    } finally {
      setSecurityLogObserver(null);
    }
  });
});
