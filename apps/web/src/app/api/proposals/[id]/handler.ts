import { AppError, proposalIdParamSchema } from "@carilaba/domain";

import { requireAuthenticatedRequest } from "@/lib/auth/actor-resolver";
import type { ProposalRouteDependencies } from "@/lib/proposals/dependencies";
import { getOrCreateRequestId, jsonError, jsonSuccess } from "@/lib/security/http";

export interface ProposalRouteContext {
  readonly params: Promise<{ readonly id: string }>;
}

/**
 * `GET /api/proposals/:id` (API_CONTRACTS.md §7.10, CORE-09, ADR-010).
 */
export function createProposalDetailGetHandler(getDeps: () => ProposalRouteDependencies) {
  return async function handleProposalDetailGet(
    request: Request,
    context: ProposalRouteContext,
  ): Promise<Response> {
    const requestId = getOrCreateRequestId(request);

    try {
      const deps = getDeps();
      const resolved = await requireAuthenticatedRequest(request, deps.auth, {
        requireCsrf: false,
        requestId,
      });

      const { id: rawId } = await context.params;
      const parsedId = proposalIdParamSchema.safeParse(rawId);
      if (!parsedId.success) {
        throw new AppError({
          code: "VALIDATION_ERROR",
          message: "ID usulan tidak valid.",
          details: [{ field: "id", issue: "invalid_uuid" }],
        });
      }

      const payload = await deps.proposalService.getProposalDetail(resolved.actor, parsedId.data);

      return jsonSuccess(payload, {
        status: 200,
        requestId,
      });
    } catch (error) {
      return jsonError(error, requestId);
    }
  };
}
