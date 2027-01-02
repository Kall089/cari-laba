import { getMonthlyPerformanceQuerySchema } from "@carilaba/domain";

import { requireAuthenticatedRequest } from "@/lib/auth/actor-resolver";
import type { MonthlyPerformanceRouteDependencies } from "@/lib/performance/dependencies";
import {
  getOrCreateRequestId,
  jsonError,
  jsonSuccess,
  parseStrictQueryParams,
} from "@/lib/security/http";

/** `GET /api/summary/monthly`: estimated sales value and contribution per month (`FR-CORE-005`). */
export function createMonthlyPerformanceGetHandler(
  getDeps: () => MonthlyPerformanceRouteDependencies,
) {
  return async function handleMonthlyPerformanceGet(request: Request): Promise<Response> {
    const requestId = getOrCreateRequestId(request);

    try {
      const deps = getDeps();
      const resolved = await requireAuthenticatedRequest(request, deps.auth, {
        requireCsrf: false,
        requestId,
      });
      const query = parseStrictQueryParams(request, getMonthlyPerformanceQuerySchema);
      const payload = await deps.performanceService.getMonthlyPerformance(resolved.actor, query);

      return jsonSuccess(payload, { status: 200, requestId });
    } catch (error) {
      return jsonError(error, requestId);
    }
  };
}
