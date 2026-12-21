import { getSummaryQuerySchema } from "@carilaba/domain";

import { requireAuthenticatedRequest } from "@/lib/auth/actor-resolver";
import type { ProposalRouteDependencies } from "@/lib/proposals/dependencies";
import {
  getOrCreateRequestId,
  jsonError,
  jsonSuccess,
  parseStrictQueryParams,
} from "@/lib/security/http";

/**
 * `GET /api/summary` (API_CONTRACTS.md §7.16, CORE-09, ADR-010 `DG-CORE-09-B`, FR-CORE-005).
 */
export function createSummaryGetHandler(getDeps: () => ProposalRouteDependencies) {
  return async function handleSummaryGet(request: Request): Promise<Response> {
    const requestId = getOrCreateRequestId(request);

    try {
      const deps = getDeps();
      const resolved = await requireAuthenticatedRequest(request, deps.auth, {
        requireCsrf: false,
        requestId,
      });

      const query = parseStrictQueryParams(request, getSummaryQuerySchema);
      const payload = await deps.proposalService.getSummary(resolved.actor, query);

      return jsonSuccess(payload, {
        status: 200,
        requestId,
      });
    } catch (error) {
      return jsonError(error, requestId);
    }
  };
}
