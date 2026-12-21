import { agentRunIdParamSchema, AppError, listAgentRunEventsQuerySchema } from "@carilaba/domain";

import type { AgentRouteDependencies } from "@/lib/agent/agent-dependencies";
import { requireAuthenticatedRequest } from "@/lib/auth/actor-resolver";
import {
  getOrCreateRequestId,
  jsonError,
  jsonSuccess,
  parseStrictQueryParams,
} from "@/lib/security/http";

export interface AgentRunEventsRouteContext {
  readonly params: Promise<{ readonly id: string }>;
}

/**
 * `GET /api/agent/runs/:id/events` (`API_CONTRACTS.md §7.8`, `ADR-008`, CORE-07).
 *
 * Security & operational invariants:
 * - Session + Owner role enforced server-side.
 * - Cross-workspace anti-enumeration (`404 NOT_FOUND`).
 * - Strict bounded query params (`after >= 0` default `0`, `limit 1..100` default `50`).
 * - Returns canonical 5-type `AgentEvent` envelopes with `schemaVersion: 1`, `nextSeq`, `hasMore`.
 */
export function createAgentRunEventsGetHandler(getDeps: () => AgentRouteDependencies) {
  return async function handleAgentRunEventsGet(
    request: Request,
    context: AgentRunEventsRouteContext,
  ): Promise<Response> {
    const requestId = getOrCreateRequestId(request);

    try {
      const deps = getDeps();
      const resolved = await requireAuthenticatedRequest(request, deps.auth, {
        requireCsrf: false,
        requestId,
      });

      const { id: rawId } = await context.params;
      const parsedId = agentRunIdParamSchema.safeParse(rawId);
      if (!parsedId.success) {
        throw new AppError({
          code: "VALIDATION_ERROR",
          message: "ID Agent run tidak valid.",
          details: [{ field: "id", issue: "invalid_uuid" }],
        });
      }

      const query = parseStrictQueryParams(request, listAgentRunEventsQuerySchema);
      const payload = await deps.runManager.pollRunEvents(resolved.actor, parsedId.data, query);

      return jsonSuccess(payload, {
        status: 200,
        requestId,
      });
    } catch (error) {
      return jsonError(error, requestId);
    }
  };
}
