import { PINNED_GEMINI_MODEL_ID, type OperationalMetricsSnapshotDto } from "@carilaba/domain";
import { describe, expect, it, vi } from "vitest";

import { createHealthLivenessGetHandler } from "@/app/api/health/handler";
import { createHealthReadinessGetHandler } from "@/app/api/health/ready/handler";

import { HealthService } from "./health-service";
import { pingRedisTcp } from "./redis-probe";

const FIXED_NOW = new Date("2026-12-24T10:00:00.000Z");

const SAMPLE_METRICS: OperationalMetricsSnapshotDto = {
  outboxPendingCount: 1,
  outboxOldestPendingAgeSec: 3,
  executionsQueuedCount: 2,
  executionsExecutingCount: 1,
  executionsUnknownCount: 0,
  executionsUnverifiedCount: 0,
  unknownOldestAgeSec: null,
  demoResetsActiveCount: 0,
  demoResetsFailedCount: 0,
};

describe("CORE-15 Web HealthService & Route Handlers", () => {
  it("GET /api/health returns 200 liveness with zero external dependency calls", async () => {
    const pingDatabase = vi.fn(async () => true);
    const pingRedis = vi.fn(async () => ({ ok: true, latencyMs: 1 }));
    const checkSimulatorHealth = vi.fn(async () => ({ ok: true, latencyMs: 2 }));

    const service = new HealthService({
      pingDatabase,
      pingRedis,
      checkSimulatorHealth,
      env: { NODE_ENV: "test", REAL_WRITE_ENABLED: "false" },
      now: () => FIXED_NOW,
    });

    const handler = createHealthLivenessGetHandler(() => ({ healthService: service }));
    const response = await handler(
      new Request("http://localhost:3000/api/health", {
        headers: { "x-request-id": "req-health-live-1" },
      }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-request-id")).toBe("req-health-live-1");
    expect(pingDatabase).not.toHaveBeenCalled();
    expect(pingRedis).not.toHaveBeenCalled();
    expect(checkSimulatorHealth).not.toHaveBeenCalled();

    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toEqual({
      status: "ok",
      service: "carilaba-web",
      timestamp: FIXED_NOW.toISOString(),
    });
  });

  it("GET /api/health/ready returns 200 when critical deps pass even if Gemini is unconfigured (FIXED-only)", async () => {
    const service = new HealthService({
      pingDatabase: async () => true,
      getOperationalMetrics: async () => SAMPLE_METRICS,
      pingRedis: async () => ({ ok: true, latencyMs: 2 }),
      checkSimulatorHealth: async () => ({ ok: true, latencyMs: 5 }),
      env: { NODE_ENV: "test", REAL_WRITE_ENABLED: "false" },
      now: () => FIXED_NOW,
    });

    const handler = createHealthReadinessGetHandler(() => ({ healthService: service }));
    const response = await handler(new Request("http://localhost:3000/api/health/ready"));

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as {
      status: string;
      checks: {
        database: { status: string };
        redis: { status: string };
        simulatorA: { status: string };
        simulatorB: { status: string };
        realWriteGuard: { status: string };
        geminiConfig: { status: string; modelId: string; affectsReadiness: boolean };
      };
      metrics?: OperationalMetricsSnapshotDto;
    };

    expect(body.status).toBe("ok");
    expect(body.checks.database.status).toBe("ok");
    expect(body.checks.redis.status).toBe("ok");
    expect(body.checks.simulatorA.status).toBe("ok");
    expect(body.checks.simulatorB.status).toBe("ok");
    expect(body.checks.realWriteGuard.status).toBe("ok");
    expect(body.checks.geminiConfig).toEqual({
      status: "unconfigured_fixed_only",
      modelId: PINNED_GEMINI_MODEL_ID,
      affectsReadiness: false,
    });
    expect(body.metrics).toEqual(SAMPLE_METRICS);
  });

  it("GET /api/health/ready returns 503 degraded when DB, Redis, or Simulator fails", async () => {
    const service = new HealthService({
      pingDatabase: async () => false,
      pingRedis: async () => ({ ok: false, latencyMs: 12, detail: "timeout" }),
      checkSimulatorHealth: async (provider) =>
        provider === "simulator-a"
          ? { ok: true, latencyMs: 4 }
          : { ok: false, latencyMs: 25, detail: "http_503" },
      env: {
        NODE_ENV: "test",
        REAL_WRITE_ENABLED: "false",
        GEMINI_API_KEY: "AIzaSyValidConfigKey12345",
      },
      now: () => FIXED_NOW,
    });

    const result = await service.getReadiness();
    expect(result.httpStatus).toBe(503);
    expect(result.body.status).toBe("degraded");
    expect(result.body.checks.database.status).toBe("error");
    expect(result.body.checks.redis.status).toBe("error");
    expect(result.body.checks.simulatorA.status).toBe("ok");
    expect(result.body.checks.simulatorB.status).toBe("error");
    expect(result.body.checks.geminiConfig.status).toBe("configured");
    expect(result.body.metrics).toBeUndefined();
    expect(JSON.stringify(result.body)).not.toContain("AIzaSyValidConfigKey12345");
  });

  it("GET /api/health/ready fails closed with 503 if REAL_WRITE_ENABLED=true", async () => {
    const service = new HealthService({
      pingDatabase: async () => true,
      pingRedis: async () => ({ ok: true, latencyMs: 1 }),
      checkSimulatorHealth: async () => ({ ok: true, latencyMs: 1 }),
      env: { NODE_ENV: "test", REAL_WRITE_ENABLED: "true" },
      now: () => FIXED_NOW,
    });

    const result = await service.getReadiness();
    expect(result.httpStatus).toBe(503);
    expect(result.body.status).toBe("degraded");
    expect(result.body.checks.realWriteGuard.status).toBe("error");
    expect(result.body.checks.realWriteGuard.detail).toBe("real_write_must_be_disabled");
  });

  it("pingRedisTcp rejects missing, invalid, or non-redis URLs without leaking secrets", async () => {
    const missing = await pingRedisTcp(undefined);
    expect(missing).toEqual({ ok: false, latencyMs: 0, detail: "unconfigured" });

    const invalidProto = await pingRedisTcp("http://default:super-secret-pass@127.0.0.1:6379");
    expect(invalidProto.ok).toBe(false);
    expect(invalidProto.detail).toBe("invalid_redis_protocol");
    expect(JSON.stringify(invalidProto)).not.toContain("super-secret-pass");

    const invalidUrl = await pingRedisTcp("not-a-url-secret-123");
    expect(invalidUrl.ok).toBe(false);
    expect(invalidUrl.detail).toBe("invalid_redis_url");
    expect(JSON.stringify(invalidUrl)).not.toContain("not-a-url-secret-123");

    const badPercent = await pingRedisTcp("redis://user:bad%ZZsecret@127.0.0.1:6379");
    expect(badPercent.ok).toBe(false);
    expect(badPercent.detail).toBe("invalid_redis_url");
    expect(JSON.stringify(badPercent)).not.toContain("bad%ZZsecret");
  });
});
