import { AppError, proposalIdParamSchema, rejectProposalRequestSchema } from "@carilaba/domain";

import { requireAuthenticatedRequest } from "@/lib/auth/actor-resolver";
import type { ProposalRouteDependencies } from "@/lib/proposals/dependencies";
import {
  getOrCreateRequestId,
  jsonError,
  jsonSuccess,
  parseStrictJsonBody,
} from "@/lib/security/http";

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:/-]{1,160}$/;

export interface ProposalRejectRouteContext {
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
 * `POST /api/proposals/:id/reject` (API_CONTRACTS.md §7.12, CORE-09, ADR-010).
 *
 * Security & operational invariants:
 * - Session + Owner role + Origin/CSRF enforced server-side.
 * - Workspace identity derived strictly from server session.
 * - Strict Zod body validation + optimistic concurrency (`version`) + optional `Idempotency-Key`.
 * - Zero marketplace provider writes.
 */
export function createProposalRejectPostHandler(getDeps: () => ProposalRouteDependencies) {
  return async function handleProposalRejectPost(
    request: Request,
    context: ProposalRejectRouteContext,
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
        "proposal_reject",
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

      const body = await parseStrictJsonBody(request, rejectProposalRequestSchema);
      const idempotencyKey = parseOptionalIdempotencyKey(request);

      const payload = await deps.proposalService.rejectProposal(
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
