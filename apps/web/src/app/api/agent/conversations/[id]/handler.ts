import { agentConversationIdParamSchema, AppError } from "@carilaba/domain";

import type { AgentRouteDependencies } from "@/lib/agent/agent-dependencies";
import { requireAuthenticatedRequest } from "@/lib/auth/actor-resolver";
import { getOrCreateRequestId, jsonError, jsonSuccess } from "@/lib/security/http";

export interface AgentConversationDetailRouteContext {
  readonly params: Promise<{ readonly id: string }>;
}

/**
 * `GET /api/agent/conversations/:id` (`PART A — Full Conversation History Restoration`).
 *
 * Security & operational invariants:
 * - Session + Owner role enforced server-side.
 * - Cross-workspace and cross-user anti-enumeration (`404 NOT_FOUND`).
 * - Strict reset-epoch fencing (`RESET_EPOCH_MISMATCH`).
 * - Restores all chronological turns (`userMessage`, `mode`, `status`, `events` including
 *   validated `blocks`, `clarification`, `proposal_ref`, `error`).
 */
export function createAgentConversationDetailGetHandler(getDeps: () => AgentRouteDependencies) {
  return async function handleAgentConversationDetailGet(
    request: Request,
    context: AgentConversationDetailRouteContext,
  ): Promise<Response> {
    const requestId = getOrCreateRequestId(request);

    try {
      const deps = getDeps();
      const resolved = await requireAuthenticatedRequest(request, deps.auth, {
        requireCsrf: false,
        requestId,
      });

      const { id: rawId } = await context.params;
      const parsedId = agentConversationIdParamSchema.safeParse(rawId);
      if (!parsedId.success) {
        throw new AppError({
          code: "VALIDATION_ERROR",
          message: "ID percakapan tidak valid.",
          details: [{ field: "id", issue: "invalid_uuid" }],
        });
      }

      const payload = await deps.runManager.getConversationDetail(resolved.actor, parsedId.data);

      return jsonSuccess(payload, {
        status: 200,
        requestId,
      });
    } catch (error) {
      return jsonError(error, requestId);
    }
  };
}
