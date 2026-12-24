import type { HealthRouteDependencies } from "@/lib/health/dependencies";
import { getOrCreateRequestId, jsonError, jsonSuccess } from "@/lib/security/http";

/**
 * `GET /api/health` (`CORE-15`, `ADR-015`, `DG-CORE-15-C`).
 * Lightweight liveness endpoint: zero external I/O, zero Gemini API calls, zero secret/business data.
 */
export function createHealthLivenessGetHandler(getDeps: () => HealthRouteDependencies) {
  return async function handleHealthLivenessGet(request: Request): Promise<Response> {
    const requestId = getOrCreateRequestId(request);

    try {
      const deps = getDeps();
      const payload = deps.healthService.getLiveness();
      return jsonSuccess(payload, { status: 200, requestId });
    } catch (error) {
      return jsonError(error, requestId);
    }
  };
}
