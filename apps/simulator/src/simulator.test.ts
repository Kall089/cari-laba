import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  computeFixtureDigest,
  FIXTURE_VERSION,
  InMemorySimulatorStore,
  loadSimulatorConfig,
  startSimulatorServer,
  type RunningSimulatorServer,
  type SimulatorListingRecord,
} from "./index.ts";

const TEST_SERVICE_TOKEN = "sim-test-service-token-9f8e7d6c5b4a3210";

interface JsonResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly body: Record<string, unknown>;
}

async function simFetch(
  url: string,
  options: {
    readonly method?: "GET" | "POST" | "PUT";
    readonly token?: string | null;
    readonly workspaceId?: string;
    readonly resetEpoch?: number;
    readonly idempotencyKey?: string;
    readonly correlationId?: string;
    readonly body?: unknown;
    readonly signal?: AbortSignal;
  } = {},
): Promise<JsonResponse> {
  const headers: Record<string, string> = {};
  if (options.token !== null) {
    headers.Authorization = `Bearer ${options.token ?? TEST_SERVICE_TOKEN}`;
  }
  if (options.workspaceId !== undefined) {
    headers["X-Workspace-Id"] = options.workspaceId;
  }
  if (options.resetEpoch !== undefined) {
    headers["X-Reset-Epoch"] = String(options.resetEpoch);
  }
  if (options.idempotencyKey !== undefined) {
    headers["Idempotency-Key"] = options.idempotencyKey;
  }
  if (options.correlationId !== undefined) {
    headers["X-Correlation-Id"] = options.correlationId;
  }
  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  const res = await fetch(url, {
    method: options.method ?? "GET",
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: options.signal,
  });

  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, headers: res.headers, body };
}

describe("CORE-04 T-CORE-04-SIM — Simulator A/B Contract & Fault Suite (SIM-01..SIM-25)", () => {
  const capturedLogs: string[] = [];
  let store: InMemorySimulatorStore;
  let server: RunningSimulatorServer;

  beforeAll(async () => {
    store = new InMemorySimulatorStore({ rateLimitRetryAfterSeconds: 7 });
    server = await startSimulatorServer({
      host: "127.0.0.1",
      port: 0,
      serviceToken: TEST_SERVICE_TOKEN,
      store,
      timeoutAfterWriteDelayMs: 350,
      logObserver: (line) => {
        capturedLogs.push(line);
      },
    });
  });

  afterAll(async () => {
    await server.stop();
    await store.close();
  });

  it("exposes minimal /health without leaking secrets or workspace business state", async () => {
    const res = await simFetch(`${server.baseUrl}/health`, { token: null });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      status: "ok",
      service: "carilaba-simulator",
      providers: ["sim-a", "sim-b"],
      fixtureVersion: FIXTURE_VERSION,
    });
    expect(JSON.stringify(res.body)).not.toContain(TEST_SERVICE_TOKEN);
  });

  it("enforces fail-closed config validation and forbids InMemorySimulatorStore in production", () => {
    expect(() =>
      loadSimulatorConfig({
        NODE_ENV: "production",
        SIMULATOR_SERVICE_TOKEN: "replace-with-internal-service-token",
        SIMULATOR_DATABASE_URL: "postgresql://postgres:postgres@127.0.0.1:5432/carilaba_simulator",
      }),
    ).toThrow(/weak or placeholder/i);

    expect(() =>
      loadSimulatorConfig({
        NODE_ENV: "production",
        SIMULATOR_SERVICE_TOKEN: "prod-strong-service-token-1234567890",
      }),
    ).toThrow(/SIMULATOR_DATABASE_URL/i);

    const prevEnv = process.env.NODE_ENV;
    try {
      process.env.NODE_ENV = "production";
      expect(() => new InMemorySimulatorStore()).toThrow(/forbidden in production/i);
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  });

  it("SIM-01 & SIM-02 & SIM-23: reads deterministic listings, paginates without loss/duplication, and preserves null price/stock", async () => {
    const ws = randomUUID();
    const collected: SimulatorListingRecord[] = [];
    let cursor: string | null = null;
    let pages = 0;

    do {
      const qs = cursor ? `?limit=2&cursor=${encodeURIComponent(cursor)}` : "?limit=2";
      const res = await simFetch(`${server.simABaseUrl}/listings${qs}`, {
        workspaceId: ws,
        resetEpoch: 0,
      });
      expect(res.status).toBe(200);
      expect(res.body.resetEpoch).toBe(0);
      const items = res.body.items as SimulatorListingRecord[];
      expect(items.length).toBeGreaterThan(0);
      expect(items.length).toBeLessThanOrEqual(2);
      collected.push(...items);
      cursor = (res.body.nextCursor as string | null) ?? null;
      pages += 1;
    } while (cursor !== null);

    expect(pages).toBeGreaterThanOrEqual(3);
    const keys = collected.map((i) => `${i.externalListingId}::${i.externalVariantId ?? ""}`);
    expect(new Set(keys).size).toBe(collected.length);

    // Compatible with demo-catalog.ts external IDs (DG-4.3)
    expect(keys).toContain("EXT-SIM-A-KOPI-01::");
    expect(keys).toContain("EXT-SIM-A-MADU-01::");

    // SIM-23: null price & null stock preserved (never coerced to "0")
    const nullPriceItem = collected.find((i) => i.externalListingId === "EXT-SIM-A-NULLPRICE-01");
    expect(nullPriceItem?.price).toBeNull();
    expect(nullPriceItem?.stock).toBeNull();

    // Multi-category UMKM & multi-variant on sim-b
    const simBRes = await simFetch(`${server.simBBaseUrl}/listings?limit=50`, {
      workspaceId: ws,
      resetEpoch: 0,
    });
    expect(simBRes.status).toBe(200);
    const simBItems = simBRes.body.items as SimulatorListingRecord[];
    const simBKeys = simBItems.map((i) => `${i.externalListingId}::${i.externalVariantId ?? ""}`);
    expect(simBKeys).toContain("EXT-SIM-B-KOPI-01::VAR-250G");
    expect(simBKeys).toContain("EXT-SIM-B-KOPI-01::VAR-500G");
    expect(simBItems[0]?.priceStep).toBe("500");
    expect(collected[0]?.priceStep).toBe("1000");
  });

  it("SIM-03 & SIM-04: returns safe 404 for unknown listing and authoritative price with observedAt", async () => {
    const ws = randomUUID();
    const missing = await simFetch(`${server.simABaseUrl}/listings/EXT-DOES-NOT-EXIST/price`, {
      workspaceId: ws,
      resetEpoch: 0,
    });
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe("NOT_FOUND");

    const ok = await simFetch(`${server.simABaseUrl}/listings/EXT-SIM-A-KOPI-01/price`, {
      workspaceId: ws,
      resetEpoch: 0,
    });
    expect(ok.status).toBe(200);
    expect(ok.body.price).toBe("100000");
    expect(ok.body.currency).toBe("IDR");
    expect(typeof ok.body.observedAt).toBe("string");
  });

  it("SIM-05, SIM-06, SIM-07, SIM-08, SIM-09: enforces expectedPrice, bounds, idempotency replay, and payload-hash conflict", async () => {
    const ws = randomUUID();

    // SIM-06: expectedPrice mismatch -> 409 STALE_PRICE, zero mutation
    const stale = await simFetch(`${server.simABaseUrl}/listings/EXT-SIM-A-KOPI-01/price-updates`, {
      method: "POST",
      workspaceId: ws,
      resetEpoch: 0,
      idempotencyKey: "exec-stale:1",
      body: { expectedPrice: "99000", targetPrice: "108000", currency: "IDR", resetEpoch: 0 },
    });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe("STALE_PRICE");
    expect(stale.body.observedPrice).toBe("100000");

    // Price step violation (sim-a requires step 1000) -> 422 PRICE_OUT_OF_RANGE
    const badStep = await simFetch(
      `${server.simABaseUrl}/listings/EXT-SIM-A-KOPI-01/price-updates`,
      {
        method: "POST",
        workspaceId: ws,
        resetEpoch: 0,
        idempotencyKey: "exec-step:1",
        body: { expectedPrice: "100000", targetPrice: "100500", currency: "IDR", resetEpoch: 0 },
      },
    );
    expect(badStep.status).toBe(422);
    expect(badStep.body.code).toBe("PRICE_OUT_OF_RANGE");

    // SIM-05 & SIM-07: valid write -> 200 accepted & persisted
    const write = await simFetch(`${server.simABaseUrl}/listings/EXT-SIM-A-KOPI-01/price-updates`, {
      method: "POST",
      workspaceId: ws,
      resetEpoch: 0,
      idempotencyKey: "exec-ok:1",
      body: { expectedPrice: "100000", targetPrice: "108000", currency: "IDR", resetEpoch: 0 },
    });
    expect(write.status).toBe(200);
    expect(write.body.accepted).toBe(true);
    expect(write.body.appliedPrice).toBe("108000");
    expect(write.headers.get("x-idempotency-replayed")).toBe("false");

    // SIM-08: identical idempotency key + identical payload -> replayed 200 without second mutation
    const replay = await simFetch(
      `${server.simABaseUrl}/listings/EXT-SIM-A-KOPI-01/price-updates`,
      {
        method: "POST",
        workspaceId: ws,
        resetEpoch: 0,
        idempotencyKey: "exec-ok:1",
        body: { expectedPrice: "100000", targetPrice: "108000", currency: "IDR", resetEpoch: 0 },
      },
    );
    expect(replay.status).toBe(200);
    expect(replay.body.providerRequestId).toBe(write.body.providerRequestId);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    // SIM-09: same idempotency key + different payload -> 409 IDEMPOTENCY_CONFLICT
    const conflict = await simFetch(
      `${server.simABaseUrl}/listings/EXT-SIM-A-KOPI-01/price-updates`,
      {
        method: "POST",
        workspaceId: ws,
        resetEpoch: 0,
        idempotencyKey: "exec-ok:1",
        body: { expectedPrice: "100000", targetPrice: "110000", currency: "IDR", resetEpoch: 0 },
      },
    );
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe("IDEMPOTENCY_CONFLICT");

    // Read-back proves exact applied price
    const readBack = await simFetch(`${server.simABaseUrl}/listings/EXT-SIM-A-KOPI-01/price`, {
      workspaceId: ws,
      resetEpoch: 0,
    });
    expect(readBack.body.price).toBe("108000");
  });

  it("SIM-10, SIM-11, SIM-12, SIM-13, SIM-14, SIM-15: executes all 5 fault modes deterministically with A/B and workspace isolation", async () => {
    const ws1 = randomUUID();
    const ws2 = randomUUID();

    // SIM-10: FAIL_BEFORE_WRITE on sim-a ws1 -> 503, zero mutation
    const setFbw = await simFetch(`${server.simABaseUrl}/faults`, {
      method: "POST",
      workspaceId: ws1,
      resetEpoch: 0,
      body: { mode: "FAIL_BEFORE_WRITE", resetEpoch: 0 },
    });
    expect(setFbw.status).toBe(200);

    const fbwWrite = await simFetch(
      `${server.simABaseUrl}/listings/EXT-SIM-A-KOPI-01/price-updates`,
      {
        method: "POST",
        workspaceId: ws1,
        resetEpoch: 0,
        idempotencyKey: "fbw:1",
        body: { expectedPrice: "100000", targetPrice: "108000", currency: "IDR", resetEpoch: 0 },
      },
    );
    expect(fbwWrite.status).toBe(503);
    expect(fbwWrite.body.effectApplied).toBe(false);
    const afterFbw = await simFetch(`${server.simABaseUrl}/listings/EXT-SIM-A-KOPI-01/price`, {
      workspaceId: ws1,
      resetEpoch: 0,
    });
    expect(afterFbw.body.price).toBe("100000");

    // SIM-14 & SIM-15: sim-b ws1 & sim-a ws2 remain unaffected by sim-a ws1 fault!
    const ws2Write = await simFetch(
      `${server.simABaseUrl}/listings/EXT-SIM-A-KOPI-01/price-updates`,
      {
        method: "POST",
        workspaceId: ws2,
        resetEpoch: 0,
        idempotencyKey: "ws2:1",
        body: { expectedPrice: "100000", targetPrice: "112000", currency: "IDR", resetEpoch: 0 },
      },
    );
    expect(ws2Write.status).toBe(200);

    // SIM-12: RATE_LIMITED -> 429 with integer Retry-After, zero mutation
    await simFetch(`${server.simABaseUrl}/faults`, {
      method: "POST",
      workspaceId: ws1,
      resetEpoch: 0,
      body: { mode: "RATE_LIMITED", resetEpoch: 0 },
    });
    const rlRes = await simFetch(`${server.simABaseUrl}/listings/EXT-SIM-A-KOPI-01/price-updates`, {
      method: "POST",
      workspaceId: ws1,
      resetEpoch: 0,
      idempotencyKey: "rl:1",
      body: { expectedPrice: "100000", targetPrice: "108000", currency: "IDR", resetEpoch: 0 },
    });
    expect(rlRes.status).toBe(429);
    expect(rlRes.headers.get("retry-after")).toBe("7");
    expect(rlRes.body.effectApplied).toBe(false);

    // SIM-13: FAIL_ONCE scoped to sim-b EXT-SIM-B-KOPI-01 -> other listing succeeds, target fails once then succeeds
    await simFetch(`${server.simBBaseUrl}/faults`, {
      method: "POST",
      workspaceId: ws1,
      resetEpoch: 0,
      body: {
        mode: "FAIL_ONCE",
        targetExternalListingId: "EXT-SIM-B-KOPI-01",
        resetEpoch: 0,
      },
    });

    const otherListing = await simFetch(
      `${server.simBBaseUrl}/listings/EXT-SIM-B-BATIK-01/price-updates`,
      {
        method: "POST",
        workspaceId: ws1,
        resetEpoch: 0,
        idempotencyKey: "simb-other:1",
        body: { expectedPrice: "135000", targetPrice: "140000", currency: "IDR", resetEpoch: 0 },
      },
    );
    expect(otherListing.status).toBe(200);

    const failOnce1 = await simFetch(
      `${server.simBBaseUrl}/listings/EXT-SIM-B-KOPI-01/price-updates`,
      {
        method: "POST",
        workspaceId: ws1,
        resetEpoch: 0,
        idempotencyKey: "simb-fo:1",
        body: {
          externalVariantId: "VAR-250G",
          expectedPrice: "105000",
          targetPrice: "110000",
          currency: "IDR",
          resetEpoch: 0,
        },
      },
    );
    expect(failOnce1.status).toBe(503);
    expect(failOnce1.body.effectApplied).toBe(false);

    const failOnce2 = await simFetch(
      `${server.simBBaseUrl}/listings/EXT-SIM-B-KOPI-01/price-updates`,
      {
        method: "POST",
        workspaceId: ws1,
        resetEpoch: 0,
        idempotencyKey: "simb-fo:2",
        body: {
          externalVariantId: "VAR-250G",
          expectedPrice: "105000",
          targetPrice: "110000",
          currency: "IDR",
          resetEpoch: 0,
        },
      },
    );
    expect(failOnce2.status).toBe(200);
    expect(failOnce2.body.appliedPrice).toBe("110000");

    // SIM-11: TIMEOUT_AFTER_WRITE -> client times out, but read-back proves price was written!
    await simFetch(`${server.simABaseUrl}/faults`, {
      method: "POST",
      workspaceId: ws1,
      resetEpoch: 0,
      body: { mode: "TIMEOUT_AFTER_WRITE", resetEpoch: 0 },
    });

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 80);
    await expect(
      simFetch(`${server.simABaseUrl}/listings/EXT-SIM-A-KOPI-01/price-updates`, {
        method: "POST",
        workspaceId: ws1,
        resetEpoch: 0,
        idempotencyKey: "taw:1",
        body: { expectedPrice: "100000", targetPrice: "115000", currency: "IDR", resetEpoch: 0 },
        signal: controller.signal,
      }),
    ).rejects.toThrow();
    clearTimeout(timeoutId);

    const readBackAfterTimeout = await simFetch(
      `${server.simABaseUrl}/listings/EXT-SIM-A-KOPI-01/price`,
      {
        workspaceId: ws1,
        resetEpoch: 0,
      },
    );
    expect(readBackAfterTimeout.status).toBe(200);
    expect(readBackAfterTimeout.body.price).toBe("115000");
  });

  it("SIM-16, SIM-17, SIM-24, SIM-25: rejects unauthorized/browser calls, unsupported capabilities, and redacts tokens from logs", async () => {
    const ws = randomUUID();

    // SIM-16 & SIM-17: missing or wrong Bearer token rejected fail-closed
    const noAuth = await simFetch(`${server.simABaseUrl}/faults`, {
      method: "POST",
      token: null,
      workspaceId: ws,
      resetEpoch: 0,
      body: { mode: "RATE_LIMITED", resetEpoch: 0 },
    });
    expect(noAuth.status).toBe(401);
    expect(noAuth.body.code).toBe("UNAUTHENTICATED");

    const wrongAuth = await simFetch(`${server.simABaseUrl}/listings`, {
      token: "wrong-service-token-value-1234567890",
      workspaceId: ws,
    });
    expect(wrongAuth.status).toBe(403);
    expect(wrongAuth.body.code).toBe("FORBIDDEN");

    // SIM-25: unsupported capability / provider rejected cleanly
    const badProvider = await simFetch(`${server.baseUrl}/internal/sim/shopee/listings`, {
      workspaceId: ws,
    });
    expect(badProvider.status).toBe(422);
    expect(badProvider.body.code).toBe("CAPABILITY_UNAVAILABLE");

    const unsupportedOrders = await simFetch(`${server.simABaseUrl}/orders`, {
      workspaceId: ws,
    });
    expect(unsupportedOrders.status).toBe(422);
    expect(unsupportedOrders.body.code).toBe("CAPABILITY_UNAVAILABLE");

    // SIM-24: none of the structured simulator logs ever contain the Bearer service token
    expect(capturedLogs.length).toBeGreaterThan(0);
    for (const logLine of capturedLogs) {
      expect(logLine).not.toContain(TEST_SERVICE_TOKEN);
    }
  });

  it("SIM-18, SIM-19, SIM-20, SIM-21, SIM-22: enforces fenced reset, idempotent resetId, fixtureDigest verification, and old-epoch blocking", async () => {
    const ws = randomUUID();

    // Mutate price + set fault mode at epoch 0
    await simFetch(`${server.simABaseUrl}/listings/EXT-SIM-A-KOPI-01/price-updates`, {
      method: "POST",
      workspaceId: ws,
      resetEpoch: 0,
      idempotencyKey: "pre-reset:1",
      body: { expectedPrice: "100000", targetPrice: "118000", currency: "IDR", resetEpoch: 0 },
    });
    await simFetch(`${server.simABaseUrl}/faults`, {
      method: "POST",
      workspaceId: ws,
      resetEpoch: 0,
      body: { mode: "FAIL_BEFORE_WRITE", resetEpoch: 0 },
    });

    // SIM-21: wrong expectedEpoch fails reset safely without mutating epoch
    const badReset = await simFetch(`${server.simABaseUrl}/reset`, {
      method: "POST",
      workspaceId: ws,
      idempotencyKey: "reset-bad-epoch",
      body: { resetId: "reset-bad-epoch", expectedEpoch: 5, newEpoch: 6 },
    });
    expect(badReset.status).toBe(409);
    expect(badReset.body.code).toBe("RESET_EPOCH_MISMATCH");

    // SIM-22: valid reset restores fixtures, clears faultMode to NORMAL, increments epoch, returns canonical digest
    const reset1 = await simFetch(`${server.simABaseUrl}/reset`, {
      method: "POST",
      workspaceId: ws,
      idempotencyKey: "reset-001",
      body: { resetId: "reset-001", expectedEpoch: 0, newEpoch: 1 },
    });
    expect(reset1.status).toBe(200);
    expect(reset1.body.resetEpoch).toBe(1);
    expect(reset1.body.faultMode).toBe("NORMAL");
    expect(reset1.body.fixtureVersion).toBe(FIXTURE_VERSION);
    expect(typeof reset1.body.fixtureDigest).toBe("string");

    // SIM-19: repeating same resetId is idempotent
    const resetReplay = await simFetch(`${server.simABaseUrl}/reset`, {
      method: "POST",
      workspaceId: ws,
      idempotencyKey: "reset-001",
      body: { resetId: "reset-001", expectedEpoch: 0, newEpoch: 1 },
    });
    expect(resetReplay.status).toBe(200);
    expect(resetReplay.body.fixtureDigest).toBe(reset1.body.fixtureDigest);
    expect(resetReplay.body.providerRequestId).toBe(reset1.body.providerRequestId);

    // Read-back digest verification matches returned fixtureDigest
    const listedAfterReset = await simFetch(`${server.simABaseUrl}/listings?limit=50`, {
      workspaceId: ws,
      resetEpoch: 1,
    });
    expect(listedAfterReset.status).toBe(200);
    const readBackListings = listedAfterReset.body.items as SimulatorListingRecord[];
    const recomputedDigest = computeFixtureDigest({
      listings: readBackListings,
      faultMode: "NORMAL",
      resetEpoch: 1,
    });
    expect(recomputedDigest).toBe(reset1.body.fixtureDigest);
    expect(readBackListings.find((i) => i.externalListingId === "EXT-SIM-A-KOPI-01")?.price).toBe(
      "100000",
    );

    // SIM-18 & SIM-20: old queued job carrying epoch 0 is strictly rejected after reset to epoch 1
    const oldEpochWrite = await simFetch(
      `${server.simABaseUrl}/listings/EXT-SIM-A-KOPI-01/price-updates`,
      {
        method: "POST",
        workspaceId: ws,
        resetEpoch: 0,
        idempotencyKey: "old-queued-job:1",
        body: { expectedPrice: "100000", targetPrice: "125000", currency: "IDR", resetEpoch: 0 },
      },
    );
    expect(oldEpochWrite.status).toBe(409);
    expect(oldEpochWrite.body.code).toBe("RESET_EPOCH_MISMATCH");
    expect(oldEpochWrite.body.currentResetEpoch).toBe(1);
  });
});
