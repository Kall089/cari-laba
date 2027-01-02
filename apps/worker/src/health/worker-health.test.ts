import type { OperationalMetricsSnapshotDto } from "@carilaba/domain";
import { describe, expect, it } from "vitest";

import { loadWorkerConfig } from "../config.ts";
import { WorkerHealthMonitor } from "./worker-health.ts";

const SAMPLE_METRICS: OperationalMetricsSnapshotDto = {
  outboxPendingCount: 2,
  outboxOldestPendingAgeSec: 5,
  executionsQueuedCount: 1,
  executionsExecutingCount: 0,
  executionsUnknownCount: 1,
  executionsUnverifiedCount: 0,
  unknownOldestAgeSec: 12,
  demoResetsActiveCount: 0,
  demoResetsFailedCount: 0,
};

describe("CORE-15 WorkerHealthMonitor & Worker Config Fail-Closed", () => {
  it("exposes /health/live, /health/ready, and /health with metrics and security headers", async () => {
    let currentTime = new Date("2026-12-24T10:00:00.000Z");
    const monitor = new WorkerHealthMonitor({
      repo: {
        pingDatabase: async () => true,
        getOperationalMetricsSnapshot: async () => SAMPLE_METRICS,
      },
      queue: {
        pingRedis: async () => true,
        getQueueCounts: async () => ({ waiting: 3, active: 1, failed: 0 }),
      },
      now: () => currentTime,
      publisherStaleAfterMs: 10_000,
      sweeperStaleAfterMs: 60_000,
      reconcilerStaleAfterMs: 15_000,
    });

    monitor.setState("READY");
    monitor.recordPublisherTick(currentTime);
    monitor.recordSweeperTick(currentTime);
    monitor.recordReconcilerTick(currentTime);

    const port = 43_100 + Math.floor(Math.random() * 1_000);
    await monitor.startHttpServer("127.0.0.1", port);

    try {
      const liveRes = await fetch(`http://127.0.0.1:${port}/health/live?probe=1`);
      expect(liveRes.status).toBe(200);
      expect(liveRes.headers.get("cache-control")).toBe("no-store");
      expect(liveRes.headers.get("x-content-type-options")).toBe("nosniff");
      const liveBody = (await liveRes.json()) as { status: string; service: string; state: string };
      expect(liveBody.status).toBe("ok");
      expect(liveBody.service).toBe("carilaba-worker");
      expect(liveBody.state).toBe("READY");

      const readyRes = await fetch(`http://127.0.0.1:${port}/health/ready`);
      expect(readyRes.status).toBe(200);
      expect(readyRes.headers.get("cache-control")).toBe("no-store");
      expect(readyRes.headers.get("x-content-type-options")).toBe("nosniff");
      const readyBody = (await readyRes.json()) as {
        healthy: boolean;
        loopsHealthy: boolean;
        metrics?: OperationalMetricsSnapshotDto;
      };
      expect(readyBody.healthy).toBe(true);
      expect(readyBody.loopsHealthy).toBe(true);
      expect(readyBody.metrics).toEqual({
        ...SAMPLE_METRICS,
        queueWaitingCount: 3,
        queueActiveCount: 1,
        queueFailedCount: 0,
      });

      // Advance clock beyond publisher staleness threshold -> readiness becomes 503 while liveness stays 200
      currentTime = new Date("2026-12-24T10:00:25.000Z");
      const staleReadyRes = await fetch(`http://127.0.0.1:${port}/health/ready`);
      expect(staleReadyRes.status).toBe(503);
      const staleBody = (await staleReadyRes.json()) as {
        healthy: boolean;
        loopsHealthy: boolean;
      };
      expect(staleBody.loopsHealthy).toBe(false);
      expect(staleBody.healthy).toBe(false);

      const liveStillOk = await fetch(`http://127.0.0.1:${port}/health/live`);
      expect(liveStillOk.status).toBe(200);

      const notFoundRes = await fetch(`http://127.0.0.1:${port}/unknown`);
      expect(notFoundRes.status).toBe(404);
      expect(notFoundRes.headers.get("cache-control")).toBe("no-store");
      expect(notFoundRes.headers.get("x-content-type-options")).toBe("nosniff");
    } finally {
      await monitor.stopHttpServer();
    }
  });

  it("marks readiness unhealthy when a tracked background loop never records an initial tick past staleness window", async () => {
    let currentTime = new Date("2026-12-24T10:00:00.000Z");
    const monitor = new WorkerHealthMonitor({
      repo: { pingDatabase: async () => true },
      queue: { pingRedis: async () => true },
      now: () => currentTime,
      publisherStaleAfterMs: 10_000,
      sweeperStaleAfterMs: 60_000,
      reconcilerStaleAfterMs: 15_000,
      trackLoopHeartbeats: true,
    });
    monitor.setState("READY");

    // Within startup grace period (5s <= 10s), readiness is still healthy
    currentTime = new Date("2026-12-24T10:00:05.000Z");
    const initialSnap = await monitor.checkHealth();
    expect(initialSnap.loopsHealthy).toBe(true);
    expect(initialSnap.healthy).toBe(true);

    // Past publisherStaleAfterMs with 0 ticks ever recorded -> fails readiness
    currentTime = new Date("2026-12-24T10:00:15.000Z");
    const stuckSnap = await monitor.checkHealth();
    expect(stuckSnap.loopsHealthy).toBe(false);
    expect(stuckSnap.healthy).toBe(false);
  });

  it("loadWorkerConfig fails closed when REAL_WRITE_ENABLED=true", () => {
    expect(() =>
      loadWorkerConfig({
        NODE_ENV: "development",
        REAL_WRITE_ENABLED: "true",
      }),
    ).toThrow(/REAL_WRITE_ENABLED/i);
  });

  it("loadWorkerConfig fails closed in production when REDIS_URL is missing, localhost, or unencrypted public", () => {
    expect(() =>
      loadWorkerConfig({
        NODE_ENV: "production",
        REAL_WRITE_ENABLED: "false",
      }),
    ).toThrow(/REDIS_URL/i);

    expect(() =>
      loadWorkerConfig({
        NODE_ENV: "production",
        REAL_WRITE_ENABLED: "false",
        REDIS_URL: "redis://127.0.0.1:6379",
      }),
    ).toThrow(/localhost/i);

    expect(() =>
      loadWorkerConfig({
        NODE_ENV: "production",
        REAL_WRITE_ENABLED: "false",
        REDIS_URL: "redis://redis.example.com:6379",
      }),
    ).toThrow(/TLS|rediss/i);

    // TLS and Railway private network are both permitted in production
    const tlsCfg = loadWorkerConfig({
      NODE_ENV: "production",
      REAL_WRITE_ENABLED: "false",
      REDIS_URL: "rediss://default:secret@redis.example.com:6379",
    });
    expect(tlsCfg.redisUrl).toContain("rediss://");

    const railwayPrivateCfg = loadWorkerConfig({
      NODE_ENV: "production",
      REAL_WRITE_ENABLED: "false",
      REDIS_URL: "redis://default:secret@redis.railway.internal:6379",
    });
    expect(railwayPrivateCfg.redisUrl).toContain("railway.internal");
  });
});
