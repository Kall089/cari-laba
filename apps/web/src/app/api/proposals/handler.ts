import { listProposalsQuerySchema } from "@carilaba/domain";

import { requireAuthenticatedRequest } from "@/lib/auth/actor-resolver";
import type { ProposalRouteDependencies } from "@/lib/proposals/dependencies";
import {
  getOrCreateRequestId,
  jsonError,
  jsonSuccess,
  parseStrictQueryParams,
} from "@/lib/security/http";

/**
 * `GET /api/proposals` (API_CONTRACTS.md §7.9, CORE-09, ADR-010).
 */
export function createProposalsGetHandler(getDeps: () => ProposalRouteDependencies) {
  return async function handleProposalsGet(request: Request): Promise<Response> {
    const requestId = getOrCreateRequestId(request);

    try {
      const deps = getDeps();
      const resolved = await requireAuthenticatedRequest(request, deps.auth, {
        requireCsrf: false,
        requestId,
      });

      const query = parseStrictQueryParams(request, listProposalsQuerySchema);
      const payload = await deps.proposalService.listProposals(resolved.actor, query);

      return jsonSuccess(payload, {
        status: 200,
        requestId,
      });
    } catch (error) {
      return jsonError(error, requestId);
    }
  };
}
