import { createAgentRunRequestSchema } from "@carilaba/domain";

import type { AgentRouteDependencies } from "@/lib/agent/agent-dependencies";
import { requireAuthenticatedRequest } from "@/lib/auth/actor-resolver";
import {
  getOrCreateRequestId,
  jsonError,
  jsonSuccess,
  parseStrictJsonBody,
} from "@/lib/security/http";

/**
 * `POST /api/agent/runs` (`API_CONTRACTS.md §7.7`, `ADR-008`, CORE-07).
 *
 * Security & operational invariants:
 * - Session + Owner role + Origin/CSRF enforced server-side.
 * - Workspace/user identity derived strictly from server session (never client body).
 * - Strict Zod body validation rejects forged `workspaceId`, `userId`, `price`, etc.
 * - Returns `202 Accepted` `{ runId, status: "QUEUED" }` after committing run + initial event;
 *   workflow executes post-response via `AgentRunScheduler`.
 */
export function createAgentRunsPostHandler(getDeps: () => AgentRouteDependencies) {
  return async function handleAgentRunsPost(request: Request): Promise<Response> {
    const requestId = getOrCreateRequestId(request);

    try {
      const deps = getDeps();
      const resolved = await requireAuthenticatedRequest(request, deps.auth, {
        requireCsrf: true,
        requestId,
      });

      const body = await parseStrictJsonBody(request, createAgentRunRequestSchema);
      const payload = await deps.runManager.startRun(resolved.actor, body, {
        correlationId: requestId,
      });

      return jsonSuccess(payload, {
        status: 202,
        requestId,
      });
    } catch (error) {
      return jsonError(error, requestId);
    }
  };
}
