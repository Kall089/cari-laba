import {
  PINNED_GEMINI_MODEL_ID,
  webLivenessResponseSchema,
  webReadinessResponseSchema,
  type DependencyProbeResultDto,
  type OperationalMetricsSnapshotDto,
  type ProviderCode,
  type WebLivenessResponseDto,
  type WebReadinessResponseDto,
} from "@carilaba/domain";
import { assertRealMarketplaceWriteDisabled } from "@carilaba/integrations";

import type { RedisProbeResult } from "./redis-probe";

export interface HealthServiceDependencies {
  readonly pingDatabase: () => Promise<boolean>;
  readonly getOperationalMetrics?: (now: Date) => Promise<OperationalMetricsSnapshotDto>;
  readonly pingRedis: () => Promise<RedisProbeResult>;
  readonly checkSimulatorHealth: (
    provider: ProviderCode,
  ) => Promise<{ readonly ok: boolean; readonly latencyMs: number; readonly detail?: string }>;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => Date;
}

export interface ReadinessEvaluationResult {
  readonly httpStatus: 200 | 503;
  readonly body: WebReadinessResponseDto;
}

function isGeminiConfigured(env: Readonly<Record<string, string | undefined>>): boolean {
  const key = env.GEMINI_API_KEY?.trim();
  if (!key || key.length < 10) {
    return false;
  }
  const lowered = key.toLowerCase();
  return !lowered.includes("replace-with") && !lowered.includes("placeholder");
}

/**
 * Web/API Liveness & Readiness service (`CORE-15`, `ADR-015`, `DG-CORE-15-C`).
 *
 * Invariants:
 * - Liveness (`GET /api/health`) performs zero external I/O and zero Gemini calls.
 * - Readiness (`GET /api/health/ready`) probes PostgreSQL, Redis, Simulator A & B, and `REAL_WRITE_ENABLED=false`.
 * - Gemini status is config-only (`affectsReadiness: false`): Gemini outage/unconfigured NEVER fails readiness
 *   because Guided/FIXED workflow remains operational, and health probes NEVER incur paid Gemini API calls.
 */
export class HealthService {
  private readonly deps: HealthServiceDependencies;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly now: () => Date;

  constructor(deps: HealthServiceDependencies) {
    this.deps = deps;
    this.env = deps.env ?? process.env;
    this.now = deps.now ?? (() => new Date());
  }

  public getLiveness(): WebLivenessResponseDto {
    return webLivenessResponseSchema.parse({
      status: "ok",
      service: "carilaba-web",
      timestamp: this.now().toISOString(),
    });
  }

  public async getReadiness(): Promise<ReadinessEvaluationResult> {
    const startedAt = this.now();

    const measureDatabaseProbe = async (): Promise<{
      readonly ok: boolean;
      readonly latencyMs: number;
    }> => {
      const dbStartMs = Date.now();
      const ok = await this.deps.pingDatabase().catch(() => false);
      return { ok, latencyMs: Math.max(0, Date.now() - dbStartMs) };
    };

    const [dbProbe, redisResult, simAResult, simBResult] = await Promise.all([
      measureDatabaseProbe(),
      this.deps.pingRedis().catch((): RedisProbeResult => ({
        ok: false,
        latencyMs: 0,
        detail: "probe_error",
      })),
      this.deps.checkSimulatorHealth("simulator-a").catch(() => ({
        ok: false,
        latencyMs: 0,
        detail: "probe_error",
      })),
      this.deps.checkSimulatorHealth("simulator-b").catch(() => ({
        ok: false,
        latencyMs: 0,
        detail: "probe_error",
      })),
    ]);

    const dbOk = dbProbe.ok;
    const dbCheck: DependencyProbeResultDto = {
      status: dbOk ? "ok" : "error",
      latencyMs: dbProbe.latencyMs,
      ...(!dbOk ? { detail: "database_unreachable" } : {}),
    };

    const redisCheck: DependencyProbeResultDto = {
      status: redisResult.ok
        ? "ok"
        : redisResult.detail === "unconfigured"
          ? "unconfigured"
          : "error",
      latencyMs: redisResult.latencyMs,
      ...(redisResult.detail ? { detail: redisResult.detail } : {}),
    };

    const simACheck: DependencyProbeResultDto = {
      status: simAResult.ok
        ? "ok"
        : simAResult.detail === "unconfigured"
          ? "unconfigured"
          : "error",
      latencyMs: simAResult.latencyMs,
      ...(simAResult.detail ? { detail: simAResult.detail } : {}),
    };

    const simBCheck: DependencyProbeResultDto = {
      status: simBResult.ok
        ? "ok"
        : simBResult.detail === "unconfigured"
          ? "unconfigured"
          : "error",
      latencyMs: simBResult.latencyMs,
      ...(simBResult.detail ? { detail: simBResult.detail } : {}),
    };

    let realWriteGuardOk = true;
    try {
      assertRealMarketplaceWriteDisabled(this.env);
    } catch {
      realWriteGuardOk = false;
    }

    const realWriteGuardCheck: DependencyProbeResultDto = {
      status: realWriteGuardOk ? "ok" : "error",
      latencyMs: 0,
      ...(!realWriteGuardOk ? { detail: "real_write_must_be_disabled" } : {}),
    };

    let metrics: OperationalMetricsSnapshotDto | undefined;
    if (dbOk && this.deps.getOperationalMetrics) {
      try {
        metrics = await this.deps.getOperationalMetrics(startedAt);
      } catch {
        metrics = undefined;
      }
    }

    const allCriticalOk =
      dbCheck.status === "ok" &&
      redisCheck.status === "ok" &&
      simACheck.status === "ok" &&
      simBCheck.status === "ok" &&
      realWriteGuardCheck.status === "ok";

    const body = webReadinessResponseSchema.parse({
      status: allCriticalOk ? "ok" : "degraded",
      service: "carilaba-web",
      timestamp: this.now().toISOString(),
      checks: {
        database: dbCheck,
        redis: redisCheck,
        simulatorA: simACheck,
        simulatorB: simBCheck,
        realWriteGuard: realWriteGuardCheck,
        geminiConfig: {
          status: isGeminiConfigured(this.env) ? "configured" : "unconfigured_fixed_only",
          modelId:
            this.env.MODEL_ID?.trim() || this.env.GEMINI_MODEL_ID?.trim() || PINNED_GEMINI_MODEL_ID,
          affectsReadiness: false,
        },
      },
      ...(metrics ? { metrics } : {}),
    });

    return {
      httpStatus: allCriticalOk ? 200 : 503,
      body,
    };
  }
}
