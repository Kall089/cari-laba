import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  computeFixtureDigest,
  PostgresSimulatorStore,
  startSimulatorServer,
  type RunningSimulatorServer,
  type SimulatorListingRecord,
} from "../../apps/simulator/src/index.ts";

const RUN_PG_SIM_TESTS =
  process.env.RUN_PG_INTEGRATION_TESTS === "true" || process.env.RUN_PG_INTEGRATION_TESTS === "1";
const SIMULATOR_TEST_DB_URL =
  process.env.SIMULATOR_TEST_DATABASE_URL ??
  "postgresql://postgres:postgres@127.0.0.1:5432/carilaba_simulator_test?schema=public";
const SERVICE_TOKEN = "pg-sim-integration-service-token-9876543210";

const describeLivePgSim = RUN_PG_SIM_TESTS ? describe : describe.skip;

async function callSim(
  url: string,
  options: {
    readonly method?: "GET" | "POST";
    readonly workspaceId: string;
    readonly resetEpoch?: number;
    readonly idempotencyKey?: string;
    readonly body?: unknown;
    readonly signal?: AbortSignal;
  },
): Promise<{ readonly status: number; readonly body: Record<string, unknown> }> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${SERVICE_TOKEN}`,
    "X-Workspace-Id": options.workspaceId,
  };
  if (options.resetEpoch !== undefined) {
    headers["X-Reset-Epoch"] = String(options.resetEpoch);
  }
  if (options.idempotencyKey !== undefined) {
    headers["Idempotency-Key"] = options.idempotencyKey;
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

  return {
    status: res.status,
    body: (await res.json()) as Record<string, unknown>,
  };
}

describeLivePgSim(
  "CORE-04 T-CORE-04-SIM Live PostgreSQL Persistence, Concurrency & Restart Survival (carilaba_simulator_test)",
  () => {
    let store: PostgresSimulatorStore;
    let server: RunningSimulatorServer;

    beforeAll(async () => {
      store = new PostgresSimulatorStore({
        connectionString: SIMULATOR_TEST_DB_URL,
        rateLimitRetryAfterSeconds: 5,
      });
      server = await startSimulatorServer({
        host: "127.0.0.1",
        port: 0,
        serviceToken: SERVICE_TOKEN,
        store,
        timeoutAfterWriteDelayMs: 300,
      });
    });

    afterAll(async () => {
      await server.stop();
      await store.close();
    });

    it("survives full server and connection pool restart with mutated price, fault mode, idempotency ledger, and resetEpoch intact", async () => {
      const ws = randomUUID();

      // Mutate price + set fault mode on sim-a, then reset sim-b to epoch 1
      const writeRes = await callSim(
        `${server.simABaseUrl}/listings/EXT-SIM-A-KOPI-01/price-updates`,
        {
          method: "POST",
          workspaceId: ws,
          resetEpoch: 0,
          idempotencyKey: "restart-persist:1",
          body: { expectedPrice: "100000", targetPrice: "114000", currency: "IDR", resetEpoch: 0 },
        },
      );
      expect(writeRes.status).toBe(200);

      const faultRes = await callSim(`${server.simABaseUrl}/faults`, {
        method: "POST",
        workspaceId: ws,
        resetEpoch: 0,
        body: { mode: "RATE_LIMITED", resetEpoch: 0 },
      });
      expect(faultRes.status).toBe(200);

      const resetB = await callSim(`${server.simBBaseUrl}/reset`, {
        method: "POST",
        workspaceId: ws,
        idempotencyKey: "restart-reset-b",
        body: { resetId: "restart-reset-b", expectedEpoch: 0, newEpoch: 1 },
      });
      expect(resetB.status).toBe(200);

      // Start a brand-new PostgresSimulatorStore + fresh HTTP server instance (simulating restart)
      const restartedStore = new PostgresSimulatorStore({
        connectionString: SIMULATOR_TEST_DB_URL,
        rateLimitRetryAfterSeconds: 5,
      });
      const restartedServer = await startSimulatorServer({
        host: "127.0.0.1",
        port: 0,
        serviceToken: SERVICE_TOKEN,
        store: restartedStore,
        timeoutAfterWriteDelayMs: 300,
      });

      try {
        // Price survived restart
        const priceAfterRestart = await callSim(
          `${restartedServer.simABaseUrl}/listings/EXT-SIM-A-KOPI-01/price`,
          { workspaceId: ws, resetEpoch: 0 },
        );
        expect(priceAfterRestart.status).toBe(200);
        expect(priceAfterRestart.body.price).toBe("114000");

        // Idempotency ledger survived restart (exact replay returns original providerRequestId)
        const replayAfterRestart = await callSim(
          `${restartedServer.simABaseUrl}/listings/EXT-SIM-A-KOPI-01/price-updates`,
          {
            method: "POST",
            workspaceId: ws,
            resetEpoch: 0,
            idempotencyKey: "restart-persist:1",
            body: {
              expectedPrice: "100000",
              targetPrice: "114000",
              currency: "IDR",
              resetEpoch: 0,
            },
          },
        );
        expect(replayAfterRestart.status).toBe(200);
        expect(replayAfterRestart.body.providerRequestId).toBe(writeRes.body.providerRequestId);

        // Fault mode survived restart (new write hits 429 RATE_LIMITED)
        const rateLimitedAfterRestart = await callSim(
          `${restartedServer.simABaseUrl}/listings/EXT-SIM-A-KOPI-01/price-updates`,
          {
            method: "POST",
            workspaceId: ws,
            resetEpoch: 0,
            idempotencyKey: "restart-after-rl:1",
            body: {
              expectedPrice: "114000",
              targetPrice: "120000",
              currency: "IDR",
              resetEpoch: 0,
            },
          },
        );
        expect(rateLimitedAfterRestart.status).toBe(429);

        // sim-b resetEpoch = 1 survived restart (epoch 0 rejected)
        const oldEpochOnB = await callSim(
          `${restartedServer.simBBaseUrl}/listings/EXT-SIM-B-KOPI-01/price-updates`,
          {
            method: "POST",
            workspaceId: ws,
            resetEpoch: 0,
            idempotencyKey: "restart-stale-b:1",
            body: {
              externalVariantId: "VAR-250G",
              expectedPrice: "105000",
              targetPrice: "110000",
              currency: "IDR",
              resetEpoch: 0,
            },
          },
        );
        expect(oldEpochOnB.status).toBe(409);
        expect(oldEpochOnB.body.code).toBe("RESET_EPOCH_MISMATCH");
      } finally {
        await restartedServer.stop();
        await restartedStore.close();
      }
    });

    it("serializes concurrent writes with PostgreSQL FOR UPDATE (zero lost updates & atomic FAIL_ONCE)", async () => {
      const ws = randomUUID();

      // 6 parallel writes targeting same initial price 100000 -> exactly 1 commits 200, 5 fail with 409 STALE_PRICE
      const results = await Promise.all(
        Array.from({ length: 6 }, (_, idx) =>
          callSim(`${server.simABaseUrl}/listings/EXT-SIM-A-KOPI-01/price-updates`, {
            method: "POST",
            workspaceId: ws,
            resetEpoch: 0,
            idempotencyKey: `parallel-race:${idx + 1}`,
            body: {
              expectedPrice: "100000",
              targetPrice: String(105_000 + idx * 1_000),
              currency: "IDR",
              resetEpoch: 0,
            },
          }),
        ),
      );

      const successes = results.filter((r) => r.status === 200);
      const staleConflicts = results.filter(
        (r) => r.status === 409 && r.body.code === "STALE_PRICE",
      );
      expect(successes).toHaveLength(1);
      expect(staleConflicts).toHaveLength(5);

      const authoritative = await callSim(
        `${server.simABaseUrl}/listings/EXT-SIM-A-KOPI-01/price`,
        { workspaceId: ws, resetEpoch: 0 },
      );
      expect(authoritative.body.price).toBe(successes[0]?.body.appliedPrice);

      // Atomic FAIL_ONCE under concurrent attempts on sim-b: fails strictly once, second succeeds
      const wsFailOnce = randomUUID();
      await callSim(`${server.simBBaseUrl}/faults`, {
        method: "POST",
        workspaceId: wsFailOnce,
        resetEpoch: 0,
        body: { mode: "FAIL_ONCE", targetExternalListingId: "EXT-SIM-B-BATIK-01", resetEpoch: 0 },
      });

      const foRace = await Promise.all([
        callSim(`${server.simBBaseUrl}/listings/EXT-SIM-B-BATIK-01/price-updates`, {
          method: "POST",
          workspaceId: wsFailOnce,
          resetEpoch: 0,
          idempotencyKey: "fo-concurrent:1",
          body: { expectedPrice: "135000", targetPrice: "140000", currency: "IDR", resetEpoch: 0 },
        }),
        callSim(`${server.simBBaseUrl}/listings/EXT-SIM-B-BATIK-01/price-updates`, {
          method: "POST",
          workspaceId: wsFailOnce,
          resetEpoch: 0,
          idempotencyKey: "fo-concurrent:2",
          body: { expectedPrice: "135000", targetPrice: "140000", currency: "IDR", resetEpoch: 0 },
        }),
      ]);

      const statuses = foRace.map((r) => r.status).sort();
      expect(statuses).toEqual([200, 503]);
    });

    it("commits TIMEOUT_AFTER_WRITE before artificial delay and verifies canonical reset fixtureDigest in PostgreSQL", async () => {
      const ws = randomUUID();

      await callSim(`${server.simABaseUrl}/faults`, {
        method: "POST",
        workspaceId: ws,
        resetEpoch: 0,
        body: { mode: "TIMEOUT_AFTER_WRITE", resetEpoch: 0 },
      });

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 75);
      await expect(
        callSim(`${server.simABaseUrl}/listings/EXT-SIM-A-MADU-01/price-updates`, {
          method: "POST",
          workspaceId: ws,
          resetEpoch: 0,
          idempotencyKey: "pg-taw:1",
          body: { expectedPrice: "120000", targetPrice: "130000", currency: "IDR", resetEpoch: 0 },
          signal: controller.signal,
        }),
      ).rejects.toThrow();
      clearTimeout(timer);

      // Read-back immediately succeeds (DB transaction was already committed before sleep!)
      const observed = await callSim(`${server.simABaseUrl}/listings/EXT-SIM-A-MADU-01/price`, {
        workspaceId: ws,
        resetEpoch: 0,
      });
      expect(observed.status).toBe(200);
      expect(observed.body.price).toBe("130000");

      // Reset to epoch 1 restores 120000 and matches canonical digest
      const resetRes = await callSim(`${server.simABaseUrl}/reset`, {
        method: "POST",
        workspaceId: ws,
        idempotencyKey: "pg-reset-01",
        body: { resetId: "pg-reset-01", expectedEpoch: 0, newEpoch: 1 },
      });
      expect(resetRes.status).toBe(200);

      const listAfter = await callSim(`${server.simABaseUrl}/listings?limit=50`, {
        workspaceId: ws,
        resetEpoch: 1,
      });
      const items = listAfter.body.items as SimulatorListingRecord[];
      const digest = computeFixtureDigest({
        listings: items,
        faultMode: "NORMAL",
        resetEpoch: 1,
      });
      expect(digest).toBe(resetRes.body.fixtureDigest);
      expect(items.find((i) => i.externalListingId === "EXT-SIM-A-MADU-01")?.price).toBe("120000");
    });
  },
);
