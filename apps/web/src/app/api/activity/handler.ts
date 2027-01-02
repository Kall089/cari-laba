import { listActivityQuerySchema } from "@carilaba/domain";

import type { ActivityRouteDependencies } from "@/lib/activity/dependencies";
import { requireAuthenticatedRequest } from "@/lib/auth/actor-resolver";
import {
  getOrCreateRequestId,
  jsonError,
  jsonSuccess,
  parseStrictQueryParams,
} from "@/lib/security/http";

/**
 * `GET /api/activity` (`CORE-12`, `ADR-013`, `FR-CORE-018`).
 *
 * Security & operational invariants:
 * - Requires valid authenticated session (`401 UNAUTHENTICATED`).
 * - Read-only (`requireCsrf: false`), strictly workspace-scoped via server `ActorContext`.
 * - Preserves multi-epoch historical audit visibility across demo resets & `RESET_FAILED`.
 * - Strict query parameter validation (`.strict()`); bounded limit 1..50; `Cache-Control: no-store`.
 */
export function createActivityGetHandler(getDeps: () => ActivityRouteDependencies) {
  return async function handleActivityGet(request: Request): Promise<Response> {
    const requestId = getOrCreateRequestId(request);

    try {
      const deps = getDeps();
      const resolved = await requireAuthenticatedRequest(request, deps.auth, {
        requireCsrf: false,
        requestId,
      });

      const query = parseStrictQueryParams(request, listActivityQuerySchema);
      const payload = await deps.activityService.listActivity(resolved.actor, query);

      return jsonSuccess(payload, {
        status: 200,
        requestId,
      });
    } catch (error) {
      return jsonError(error, requestId);
    }
  };
}
