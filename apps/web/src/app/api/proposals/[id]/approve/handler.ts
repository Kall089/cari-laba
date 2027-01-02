import { AppError, approveProposalRequestSchema, proposalIdParamSchema } from "@carilaba/domain";

import { requireAuthenticatedRequest } from "@/lib/auth/actor-resolver";
import type { ApprovalExecutionRouteDependencies } from "@/lib/executions/dependencies";
import {
  getOrCreateRequestId,
  jsonError,
  jsonSuccess,
  parseStrictJsonBody,
} from "@/lib/security/http";

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:/-]{1,128}$/;

export interface ProposalApproveRouteContext {
  readonly params: Promise<{ readonly id: string }>;
}

function parseOptionalIdempotencyKey(request: Request): string | null {
  const raw = request.headers.get("idempotency-key")?.trim();
  if (!raw) {
    return null;
  }
  if (!IDEMPOTENCY_KEY_PATTERN.test(raw)) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Header Idempotency-Key tidak valid.",
      details: [{ field: "idempotency-key", issue: "invalid_format" }],
    });
  }
  return raw;
}

/**
 * `POST /api/proposals/:id/approve` (API_CONTRACTS.md §7.11, CORE-10, ADR-007, ADR-011).
 *
 * Security & operational invariants:
 * - Session + Owner role + Origin/CSRF enforced server-side.
 * - Strict `{ version, selectedListingIds }` validation (no `Approve All`).
 * - Mandatory ADR-007 transactional snapshot revalidation + atomic approvals/executions/outbox commit.
 * - Zero outbound HTTP or Redis calls (`R01`).
 */
export function createProposalApprovePostHandler(
  getDeps: () => ApprovalExecutionRouteDependencies,
) {
  return async function handleProposalApprovePost(
    request: Request,
    context: ProposalApproveRouteContext,
  ): Promise<Response> {
    const requestId = getOrCreateRequestId(request);

    try {
      const deps = getDeps();
      const resolved = await requireAuthenticatedRequest(request, deps.auth, {
        requireCsrf: true,
        requestId,
      });
      await deps.mutationRateLimiter?.enforce(
        resolved.actor.workspaceId,
        "proposal_approve",
        requestId,
      );

      const { id: rawId } = await context.params;
      const parsedId = proposalIdParamSchema.safeParse(rawId);
      if (!parsedId.success) {
        throw new AppError({
          code: "VALIDATION_ERROR",
          message: "ID usulan tidak valid.",
          details: [{ field: "id", issue: "invalid_uuid" }],
        });
      }

      const body = await parseStrictJsonBody(request, approveProposalRequestSchema);
      const idempotencyKey = parseOptionalIdempotencyKey(request);

      const payload = await deps.approvalExecutionService.approveProposal(
        resolved.actor,
        parsedId.data,
        body,
        {
          correlationId: requestId,
          idempotencyKey,
        },
      );

      return jsonSuccess(payload, {
        status: 200,
        requestId,
      });
    } catch (error) {
      return jsonError(error, requestId);
    }
  };
}
