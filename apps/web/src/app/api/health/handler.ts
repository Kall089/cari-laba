import { webLivenessResponseSchema } from "@carilaba/domain";

import type { HealthRouteDependencies } from "@/lib/health/dependencies";
import { getOrCreateRequestId, jsonError, jsonSuccess } from "@/lib/security/http";

/**
 * `GET /api/health` (`CORE-15`, `ADR-015`, `DG-CORE-15-C`, `PHF-OBS-03`).
 * Lightweight liveness endpoint: strictly zero external I/O, zero Prisma/Simulator init,
 * zero Gemini API calls, zero secret/business data. Even if downstream env config is misconfigured,
 * liveness reports process health cleanly while `/api/health/ready` reports `503 degraded`.
 */
export function createHealthLivenessGetHandler(getDeps?: () => HealthRouteDependencies) {
  return async function handleHealthLivenessGet(request: Request): Promise<Response> {
    const requestId = getOrCreateRequestId(request);

    try {
      let payload;
      if (getDeps) {
        try {
          payload = getDeps().healthService.getLiveness();
        } catch {
          payload = webLivenessResponseSchema.parse({
            status: "ok",
            service: "carilaba-web",
            timestamp: new Date().toISOString(),
          });
        }
      } else {
        payload = webLivenessResponseSchema.parse({
          status: "ok",
          service: "carilaba-web",
          timestamp: new Date().toISOString(),
        });
      }
      return jsonSuccess(payload, { status: 200, requestId });
    } catch (error) {
      return jsonError(error, requestId);
    }
  };
}
