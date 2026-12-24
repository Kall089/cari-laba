import type { HealthRouteDependencies } from "@/lib/health/dependencies";
import { getOrCreateRequestId, jsonError, jsonSuccess } from "@/lib/security/http";

/**
 * `GET /api/health/ready` (`CORE-15`, `ADR-015`, `DG-CORE-15-C`).
 * Real dependency readiness probe (PostgreSQL, Redis, Simulator A/B, `REAL_WRITE_ENABLED=false`).
 * Gemini is config-only (`affectsReadiness: false`) and never makes outbound paid calls.
 */
export function createHealthReadinessGetHandler(getDeps: () => HealthRouteDependencies) {
  return async function handleHealthReadinessGet(request: Request): Promise<Response> {
    const requestId = getOrCreateRequestId(request);

    try {
      const deps = getDeps();
      const result = await deps.healthService.getReadiness();
      return jsonSuccess(result.body, { status: result.httpStatus, requestId });
    } catch (error) {
      return jsonError(error, requestId);
    }
  };
}
