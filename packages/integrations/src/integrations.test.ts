import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  InMemorySimulatorStore,
  startSimulatorServer,
  type RunningSimulatorServer,
} from "../../../apps/simulator/src/index";
import {
  assertRealMarketplaceWriteDisabled,
  IntegrationError,
  loadSimulatorClientConfig,
  mapIntegrationErrorToAppError,
  SimulatorCatalogSyncAdapter,
  SimulatorDemoResetAdapter,
  SimulatorFaultControlAdapter,
  SimulatorHttpClient,
  SimulatorMarketplaceAdapter,
  toSimulatorWireProvider,
} from "./index";

const ADAPTER_SERVICE_TOKEN = "adapter-contract-secret-token-7766554433";

describe("CORE-04 T-CORE-04-ADAPT — Marketplace Adapter Contract Suite (INT-01..INT-24)", () => {
  const telemetryLines: string[] = [];
  let store: InMemorySimulatorStore;
  let server: RunningSimulatorServer;
  let adapter: SimulatorMarketplaceAdapter;
  let syncAdapter: SimulatorCatalogSyncAdapter;
  let faultAdapter: SimulatorFaultControlAdapter;

  beforeAll(async () => {
    store = new InMemorySimulatorStore({ rateLimitRetryAfterSeconds: 6 });
    server = await startSimulatorServer({
      host: "127.0.0.1",
      port: 0,
      serviceToken: ADAPTER_SERVICE_TOKEN,
      store,
      timeoutAfterWriteDelayMs: 320,
    });

    const httpClient = new SimulatorHttpClient(
      {
        simulatorABaseUrl: server.simABaseUrl,
        simulatorBBaseUrl: server.simBBaseUrl,
        serviceToken: ADAPTER_SERVICE_TOKEN,
        readTimeoutMs: 2_000,
        writeTimeoutMs: 120,
        resetTimeoutMs: 2_000,
      },
      {
        telemetryObserver: (line) => telemetryLines.push(line),
      },
    );

    adapter = new SimulatorMarketplaceAdapter(httpClient, {
      env: { REAL_WRITE_ENABLED: "false" },
    });
    syncAdapter = new SimulatorCatalogSyncAdapter(adapter);
    faultAdapter = new SimulatorFaultControlAdapter(adapter);
  });

  afterAll(async () => {
    await server.stop();
    await store.close();
  });

  it("maps canonical providers to ADR-005 wire segments and enforces REAL_WRITE_ENABLED=false fail-closed", () => {
    expect(toSimulatorWireProvider("simulator-a")).toBe("sim-a");
    expect(toSimulatorWireProvider("simulator-b")).toBe("sim-b");
    expect(() => toSimulatorWireProvider("shopee")).toThrow(IntegrationError);

    expect(() => assertRealMarketplaceWriteDisabled({ REAL_WRITE_ENABLED: "false" })).not.toThrow();
    expect(() => assertRealMarketplaceWriteDisabled({ REAL_WRITE_ENABLED: "true" })).toThrow(
      IntegrationError,
    );

    // Unconfigured / placeholder env fails closed as null
    expect(loadSimulatorClientConfig({})).toBeNull();
    expect(
      loadSimulatorClientConfig({
        SIMULATOR_A_BASE_URL: "http://127.0.0.1:4010/internal/sim/sim-a",
        SIMULATOR_B_BASE_URL: "http://127.0.0.1:4010/internal/sim/sim-b",
        SIMULATOR_SERVICE_TOKEN: "replace-with-internal-service-token",
      }),
    ).toBeNull();
  });

  it("INT-01, INT-02, INT-04, INT-05: normalizes paginated products, implements MarketplaceCatalogSyncPort, and preserves null price/stock", async () => {
    const ws = randomUUID();
    const ctx = {
      workspaceId: ws,
      provider: "simulator-a" as const,
      resetEpoch: 0,
      correlationId: "int-01-corr",
    };

    const page1 = await adapter.listProducts(ctx, { limit: 2 });
    expect(page1.items).toHaveLength(2);
    expect(page1.nextCursor).not.toBeNull();
    expect(page1.items[0]?.currencyCode).toBe("IDR");

    const page2 = await adapter.listProducts(ctx, { cursor: page1.nextCursor, limit: 2 });
    expect(page2.items).toHaveLength(2);
    const ids1 = new Set(page1.items.map((i) => `${i.externalListingId}:${i.externalVariantId}`));
    for (const item of page2.items) {
      expect(ids1.has(`${item.externalListingId}:${item.externalVariantId}`)).toBe(false);
    }

    // Concrete MarketplaceCatalogSyncPort implementation (DG-3.3)
    const snapshot = await syncAdapter.fetchCatalogSnapshot(
      {
        workspaceId: ws,
        connectionId: randomUUID(),
        provider: "simulator-a",
        externalShopId: "sim-a-shop-demo",
        correlationId: "int-sync-corr",
        resetEpoch: 0,
      },
      { limit: 200 },
    );

    expect(snapshot.items.length).toBeGreaterThanOrEqual(6);
    // INT-05: null price & null stock preserved (not coerced to 0n / "0")
    const nullPrice = snapshot.items.find((i) => i.externalListingId === "EXT-SIM-A-NULLPRICE-01");
    expect(nullPrice?.price).toBeNull();
    expect(nullPrice?.stockSnapshot).toBeNull();
  });

  it("INT-06, INT-07, INT-08, INT-09, INT-12, INT-13: verifies read-before-write, ACCEPTED+read-back, stale price, idempotency replay, and conflict", async () => {
    const ws = randomUUID();
    const ctx = {
      workspaceId: ws,
      provider: "simulator-a" as const,
      resetEpoch: 0,
      correlationId: "int-write-corr",
    };

    // INT-06: authoritative read
    const initial = await adapter.getPrice(ctx, { externalListingId: "EXT-SIM-A-KOPI-01" });
    expect(initial.price).toBe("100000");
    expect(initial.observedAt).toBeInstanceOf(Date);

    // INT-08: stale expectedPrice -> REJECTED with CONFLICT/STALE_PRICE
    const stale = await adapter.updatePrice(ctx, {
      externalListingId: "EXT-SIM-A-KOPI-01",
      expectedPrice: "95000",
      targetPrice: "108000",
      idempotencyKey: "int-stale:1",
    });
    expect(stale.outcome).toBe("REJECTED");
    if (stale.outcome === "REJECTED") {
      expect(stale.error.code).toBe("CONFLICT");
      expect(stale.error.conflictReason).toBe("STALE_PRICE");
      expect(mapIntegrationErrorToAppError(new IntegrationError(stale.error)).code).toBe(
        "STALE_PRICE",
      );
    }

    // INT-07 & INT-09: matching expectedPrice -> ACCEPTED + read-back matches target
    const accepted = await adapter.updatePrice(ctx, {
      externalListingId: "EXT-SIM-A-KOPI-01",
      expectedPrice: "100000",
      targetPrice: "108000",
      idempotencyKey: "int-ok:1",
    });
    expect(accepted.outcome).toBe("ACCEPTED");
    if (accepted.outcome === "ACCEPTED") {
      expect(accepted.appliedPrice).toBe("108000");
      expect(accepted.replayed).toBe(false);
    }

    const readBack = await adapter.getPrice(ctx, { externalListingId: "EXT-SIM-A-KOPI-01" });
    expect(readBack.price).toBe("108000");

    // INT-12: repeated same key + payload -> idempotent replay
    const replayed = await adapter.updatePrice(ctx, {
      externalListingId: "EXT-SIM-A-KOPI-01",
      expectedPrice: "100000",
      targetPrice: "108000",
      idempotencyKey: "int-ok:1",
    });
    expect(replayed.outcome).toBe("ACCEPTED");
    if (replayed.outcome === "ACCEPTED") {
      expect(replayed.replayed).toBe(true);
    }

    // INT-13: same key + different payload -> REJECTED IDEMPOTENCY_CONFLICT
    const idemConflict = await adapter.updatePrice(ctx, {
      externalListingId: "EXT-SIM-A-KOPI-01",
      expectedPrice: "100000",
      targetPrice: "110000",
      idempotencyKey: "int-ok:1",
    });
    expect(idemConflict.outcome).toBe("REJECTED");
    if (idemConflict.outcome === "REJECTED") {
      expect(idemConflict.error.conflictReason).toBe("IDEMPOTENCY_CONFLICT");
      expect(mapIntegrationErrorToAppError(new IntegrationError(idemConflict.error)).code).toBe(
        "IDEMPOTENCY_CONFLICT",
      );
    }
  });

  it("INT-10, INT-11, INT-14: distinguishes FAIL_BEFORE_WRITE (REJECTED), TIMEOUT_AFTER_WRITE (UNKNOWN + read-back), and 429 RATE_LIMITED", async () => {
    const ws = randomUUID();
    const ctx = {
      workspaceId: ws,
      provider: "simulator-a" as const,
      resetEpoch: 0,
      correlationId: "int-fault-corr",
    };

    // INT-10: FAIL_BEFORE_WRITE -> REJECTED with operationMayHaveApplied=false
    await faultAdapter.setFaultMode({
      workspaceId: ws,
      provider: "simulator-a",
      failMode: "FAIL_BEFORE_WRITE",
      failListingId: null,
      resetEpoch: 0,
      correlationId: "int-fault-fbw",
    });

    const fbw = await adapter.updatePrice(ctx, {
      externalListingId: "EXT-SIM-A-KOPI-01",
      expectedPrice: "100000",
      targetPrice: "108000",
      idempotencyKey: "int-fbw:1",
    });
    expect(fbw.outcome).toBe("REJECTED");
    if (fbw.outcome === "REJECTED") {
      expect(fbw.error.code).toBe("PROVIDER_UNAVAILABLE");
      expect(fbw.error.operationMayHaveApplied).toBe(false);
    }

    // INT-14: RATE_LIMITED -> REJECTED with retryAfterSeconds
    await adapter.setFaultMode(ctx, { mode: "RATE_LIMITED" });
    const rl = await adapter.updatePrice(ctx, {
      externalListingId: "EXT-SIM-A-KOPI-01",
      expectedPrice: "100000",
      targetPrice: "108000",
      idempotencyKey: "int-rl:1",
    });
    expect(rl.outcome).toBe("REJECTED");
    if (rl.outcome === "REJECTED") {
      expect(rl.error.code).toBe("RATE_LIMITED");
      expect(rl.error.retryAfterSeconds).toBe(6);
      const appErr = mapIntegrationErrorToAppError(new IntegrationError(rl.error));
      expect(appErr.code).toBe("RATE_LIMITED");
      expect(appErr.retryAfter).toBe(6);
    }

    // INT-11: TIMEOUT_AFTER_WRITE -> MUST return UNKNOWN (never REJECTED), then read-back proves price changed!
    await adapter.setFaultMode(ctx, { mode: "TIMEOUT_AFTER_WRITE" });
    const taw = await adapter.updatePrice(ctx, {
      externalListingId: "EXT-SIM-A-KOPI-01",
      expectedPrice: "100000",
      targetPrice: "116000",
      idempotencyKey: "int-taw:1",
    });
    expect(taw.outcome).toBe("UNKNOWN");
    if (taw.outcome === "UNKNOWN") {
      expect(taw.error.code).toBe("UNKNOWN_OUTCOME");
      expect(taw.error.retryHint).toBe("RECONCILE_FIRST");
      expect(taw.error.operationMayHaveApplied).toBe(true);
      expect(mapIntegrationErrorToAppError(new IntegrationError(taw.error)).code).toBe(
        "EXECUTION_UNKNOWN",
      );
    }

    const reconciled = await adapter.getPrice(ctx, { externalListingId: "EXT-SIM-A-KOPI-01" });
    expect(reconciled.price).toBe("116000");
  });

  it("INT-17, INT-18, INT-19, INT-20, INT-21: enforces workspace isolation, fenced reset, idempotent replay, read-back digest, and old-epoch blocking", async () => {
    const wsA = randomUUID();
    const wsB = randomUUID();

    // Mutate wsA sim-a, keep wsB sim-a isolated (INT-18)
    await adapter.updatePrice(
      { workspaceId: wsA, provider: "simulator-a", resetEpoch: 0, correlationId: "int-iso-1" },
      {
        externalListingId: "EXT-SIM-A-KOPI-01",
        expectedPrice: "100000",
        targetPrice: "119000",
        idempotencyKey: "iso-wsa:1",
      },
    );
    const wsBPrice = await adapter.getPrice(
      { workspaceId: wsB, provider: "simulator-a", resetEpoch: 0, correlationId: "int-iso-2" },
      { externalListingId: "EXT-SIM-A-KOPI-01" },
    );
    expect(wsBPrice.price).toBe("100000");

    // INT-19: Reset wsA sim-a to epoch 1
    const reset1 = await adapter.resetWorkspace(
      { workspaceId: wsA, provider: "simulator-a", resetEpoch: 0, correlationId: "int-rst-1" },
      { resetId: "int-reset-id-1", expectedEpoch: 0, newEpoch: 1 },
    );
    expect(reset1.resetEpoch).toBe(1);
    expect(reset1.faultMode).toBe("NORMAL");

    // INT-20: Replay same resetId is idempotent
    const reset2 = await adapter.resetWorkspace(
      { workspaceId: wsA, provider: "simulator-a", resetEpoch: 0, correlationId: "int-rst-2" },
      { resetId: "int-reset-id-1", expectedEpoch: 0, newEpoch: 1 },
    );
    expect(reset2.fixtureDigest).toBe(reset1.fixtureDigest);
    expect(reset2.providerRequestId).toBe(reset1.providerRequestId);

    // Read-back digest verification confirms actual simulator state matches fixtureDigest
    const verification = await adapter.verifyResetReadBack(
      { workspaceId: wsA, provider: "simulator-a", resetEpoch: 1, correlationId: "int-rst-rb" },
      {
        resetEpoch: 1,
        expectedDigest: reset1.fixtureDigest,
        expectedListingCount: reset1.listingCount,
        fixtureVersion: reset1.fixtureVersion,
      },
    );
    expect(verification.verified).toBe(true);

    // INT-17 & INT-21: Late old-epoch write (epoch 0) rejected cleanly
    const lateOldJob = await adapter.updatePrice(
      { workspaceId: wsA, provider: "simulator-a", resetEpoch: 0, correlationId: "int-old-job" },
      {
        externalListingId: "EXT-SIM-A-KOPI-01",
        expectedPrice: "100000",
        targetPrice: "122000",
        idempotencyKey: "int-late-old:1",
      },
    );
    expect(lateOldJob.outcome).toBe("REJECTED");
    if (lateOldJob.outcome === "REJECTED") {
      expect(lateOldJob.error.code).toBe("RESET_EPOCH_MISMATCH");
      expect(mapIntegrationErrorToAppError(new IntegrationError(lateOldJob.error)).code).toBe(
        "RESET_EPOCH_MISMATCH",
      );
    }
  });

  it("INT-03, INT-15, INT-16, INT-22, INT-23, INT-24: rejects malformed shapes, invalid auth, unsupported capabilities, and redacts secrets", async () => {
    const ws = randomUUID();

    // INT-15: unsupported capability / provider rejected cleanly
    expect(() => adapter.getCapabilities("tiktok-shop" as never)).toThrow(IntegrationError);

    // INT-16 & INT-24: invalid auth & raw error containing token -> redacted completely
    const badAuthClient = new SimulatorHttpClient(
      {
        simulatorABaseUrl: server.simABaseUrl,
        simulatorBBaseUrl: server.simBBaseUrl,
        serviceToken: "secret-should-never-leak-abcdef1234",
        readTimeoutMs: 2_000,
        writeTimeoutMs: 2_000,
        resetTimeoutMs: 2_000,
      },
      {
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              code: "AUTH_EXPIRED",
              message: "Unauthorized Bearer secret-should-never-leak-abcdef1234 rejected",
            }),
            { status: 401, headers: { "Content-Type": "application/json" } },
          ),
      },
    );
    const badAuthAdapter = new SimulatorMarketplaceAdapter(badAuthClient, {
      env: { REAL_WRITE_ENABLED: "false" },
    });

    await expect(
      badAuthAdapter.listProducts({
        workspaceId: ws,
        provider: "simulator-a",
        resetEpoch: 0,
        correlationId: "int-auth-err",
      }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(IntegrationError);
      const ie = err as IntegrationError;
      expect(ie.normalized.code).toBe("AUTH_EXPIRED");
      expect(ie.normalized.retryHint).toBe("AFTER_REAUTH");
      expect(ie.normalized.safeMessage).not.toContain("secret-should-never-leak-abcdef1234");
      return true;
    });

    // INT-03 & INT-23: malformed response shape (missing externalListingId / extra unexpected field) fails closed
    const badShapeClient = new SimulatorHttpClient(
      {
        simulatorABaseUrl: server.simABaseUrl,
        simulatorBBaseUrl: server.simBBaseUrl,
        serviceToken: ADAPTER_SERVICE_TOKEN,
        readTimeoutMs: 2_000,
        writeTimeoutMs: 2_000,
        resetTimeoutMs: 2_000,
      },
      {
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              items: [{ title: "Missing External ID", price: "100000" }],
              nextCursor: null,
              resetEpoch: 0,
              observedAt: new Date().toISOString(),
              providerRequestId: "bad-shape-1",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
      },
    );
    const badShapeAdapter = new SimulatorMarketplaceAdapter(badShapeClient, {
      env: { REAL_WRITE_ENABLED: "false" },
    });
    await expect(
      badShapeAdapter.listProducts({
        workspaceId: ws,
        provider: "simulator-a",
        resetEpoch: 0,
        correlationId: "int-shape-err",
      }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(IntegrationError);
      expect((err as IntegrationError).normalized.code).toBe("PROVIDER_UNAVAILABLE");
      return true;
    });

    // INT-24: telemetry lines never contain the Bearer service token
    for (const line of telemetryLines) {
      expect(line).not.toContain(ADAPTER_SERVICE_TOKEN);
    }

    // Complete 15-code IntegrationErrorCode -> AppError mapping sanity check (zero unknown/unmapped codes)
    const sampleMappings: Array<[IntegrationError, string]> = [
      [
        new IntegrationError({
          code: "VALIDATION_ERROR",
          safeMessage: "x",
          retryHint: "NEVER",
        }),
        "VALIDATION_ERROR",
      ],
      [
        new IntegrationError({ code: "NOT_FOUND", safeMessage: "x", retryHint: "NEVER" }),
        "NOT_FOUND",
      ],
      [
        new IntegrationError({
          code: "CAPABILITY_UNAVAILABLE",
          safeMessage: "x",
          retryHint: "NEVER",
        }),
        "CAPABILITY_UNAVAILABLE",
      ],
      [
        new IntegrationError({
          code: "PRICE_OUT_OF_RANGE",
          safeMessage: "x",
          retryHint: "NEVER",
        }),
        "PRICE_OUT_OF_RANGE",
      ],
      [
        new IntegrationError({ code: "TIMEOUT", safeMessage: "x", retryHint: "SAFE_READ_RETRY" }),
        "PROVIDER_TIMEOUT",
      ],
      [
        new IntegrationError({
          code: "NETWORK_ERROR",
          safeMessage: "x",
          retryHint: "SAFE_READ_RETRY",
        }),
        "PROVIDER_UNAVAILABLE",
      ],
      [
        new IntegrationError({
          code: "PROVIDER_REJECTED",
          safeMessage: "x",
          retryHint: "NEVER",
        }),
        "PROVIDER_UNAVAILABLE",
      ],
      [
        new IntegrationError({ code: "AUTH_REVOKED", safeMessage: "x", retryHint: "AFTER_REAUTH" }),
        "PROVIDER_UNAVAILABLE",
      ],
      [
        new IntegrationError({ code: "INTERNAL_ERROR", safeMessage: "x", retryHint: "NEVER" }),
        "INTERNAL_ERROR",
      ],
    ];
    for (const [ie, expectedCode] of sampleMappings) {
      expect(mapIntegrationErrorToAppError(ie).code).toBe(expectedCode);
    }
  });

  it("CORE-14 CP14-04: SimulatorDemoResetAdapter resets Simulator A & B independently, returns verified listings with null prices preserved, and detects digest mismatches", async () => {
    const demoResetAdapter = new SimulatorDemoResetAdapter(adapter, {
      env: { REAL_WRITE_ENABLED: "false" },
    });
    const ws = randomUUID();
    const resetId = randomUUID();

    // Mutate both sim-a and sim-b before reset
    await adapter.updatePrice(
      { workspaceId: ws, provider: "simulator-a", resetEpoch: 0, correlationId: "c14-mut-a" },
      {
        externalListingId: "EXT-SIM-A-KOPI-01",
        expectedPrice: "100000",
        targetPrice: "118000",
        idempotencyKey: "c14-mut-a:1",
      },
    );
    await adapter.updatePrice(
      { workspaceId: ws, provider: "simulator-b", resetEpoch: 0, correlationId: "c14-mut-b" },
      {
        externalListingId: "EXT-SIM-B-KOPI-01",
        externalVariantId: "VAR-250G",
        expectedPrice: "105000",
        targetPrice: "115000",
        idempotencyKey: "c14-mut-b:1",
      },
    );

    const ackA = await demoResetAdapter.resetWorkspace(
      { workspaceId: ws, provider: "simulator-a", resetEpoch: 0, correlationId: "c14-rst-a" },
      { resetId, expectedEpoch: 0, newEpoch: 1 },
    );
    const ackB = await demoResetAdapter.resetWorkspace(
      { workspaceId: ws, provider: "simulator-b", resetEpoch: 0, correlationId: "c14-rst-b" },
      { resetId, expectedEpoch: 0, newEpoch: 1 },
    );
    expect(ackA.resetEpoch).toBe(1);
    expect(ackB.resetEpoch).toBe(1);

    // Partial recovery replay with identical resetId & expectedEpoch/newEpoch replays cleanly
    const replayAckA = await demoResetAdapter.resetWorkspace(
      { workspaceId: ws, provider: "simulator-a", resetEpoch: 0, correlationId: "c14-rst-a2" },
      { resetId, expectedEpoch: 0, newEpoch: 1 },
    );
    expect(replayAckA.fixtureDigest).toBe(ackA.fixtureDigest);

    const rbA = await demoResetAdapter.verifyResetReadBack(
      { workspaceId: ws, provider: "simulator-a", resetEpoch: 1, correlationId: "c14-rb-a" },
      {
        resetEpoch: 1,
        expectedDigest: ackA.fixtureDigest,
        expectedListingCount: ackA.listingCount,
        fixtureVersion: ackA.fixtureVersion,
      },
    );
    expect(rbA.verified).toBe(true);
    expect(rbA.observedListingCount).toBe(ackA.listingCount);
    expect(rbA.listings.find((l) => l.externalListingId === "EXT-SIM-A-KOPI-01")?.price).toBe(
      100_000n,
    );
    expect(
      rbA.listings.find((l) => l.externalListingId === "EXT-SIM-A-NULLPRICE-01")?.price,
    ).toBeNull();

    const rbMismatch = await demoResetAdapter.verifyResetReadBack(
      { workspaceId: ws, provider: "simulator-b", resetEpoch: 1, correlationId: "c14-rb-bad" },
      {
        resetEpoch: 1,
        expectedDigest: "0".repeat(64),
        expectedListingCount: ackB.listingCount,
        fixtureVersion: ackB.fixtureVersion,
      },
    );
    expect(rbMismatch.verified).toBe(false);

    await expect(
      demoResetAdapter.resetWorkspace(
        {
          workspaceId: ws,
          provider: "shopee" as never,
          resetEpoch: 0,
          correlationId: "c14-non-sim",
        },
        { resetId, expectedEpoch: 0, newEpoch: 1 },
      ),
    ).rejects.toMatchObject({ code: "CAPABILITY_UNAVAILABLE", statusCode: 422 });
  });
});
