import { listAgentConversationsQuerySchema } from "@carilaba/domain";

import type { AgentRouteDependencies } from "@/lib/agent/agent-dependencies";
import { requireAuthenticatedRequest } from "@/lib/auth/actor-resolver";
import {
  getOrCreateRequestId,
  jsonError,
  jsonSuccess,
  parseStrictQueryParams,
} from "@/lib/security/http";

/**
 * `GET /api/agent/conversations` (`PART A — Conversation Persistence`).
 *
 * Security & operational invariants:
 * - Session + Owner role enforced server-side.
 * - Strictly scoped by `(workspaceId, userId, resetEpoch)` from server session.
 * - Strict bounded cursor pagination (`limit 1..50`, default `20`).
 */
export function createAgentConversationsGetHandler(getDeps: () => AgentRouteDependencies) {
  return async function handleAgentConversationsGet(request: Request): Promise<Response> {
    const requestId = getOrCreateRequestId(request);

    try {
      const deps = getDeps();
      const resolved = await requireAuthenticatedRequest(request, deps.auth, {
        requireCsrf: false,
        requestId,
      });

      const query = parseStrictQueryParams(request, listAgentConversationsQuerySchema);
      const payload = await deps.runManager.listConversations(resolved.actor, query);

      return jsonSuccess(payload, {
        status: 200,
        requestId,
      });
    } catch (error) {
      return jsonError(error, requestId);
    }
  };
}
