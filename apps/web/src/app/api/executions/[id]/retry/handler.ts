import { AppError, executionIdParamSchema, retryExecutionRequestSchema } from "@carilaba/domain";

import { requireAuthenticatedRequest } from "@/lib/auth/actor-resolver";
import type { ApprovalExecutionRouteDependencies } from "@/lib/executions/dependencies";
import {
  getOrCreateRequestId,
  jsonError,
  jsonSuccess,
  parseStrictJsonBody,
} from "@/lib/security/http";

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:/-]{1,160}$/;

export interface ExecutionRetryRouteContext {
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
 * `POST /api/executions/:id/retry` (API_CONTRACTS.md §7.14, CORE-10, ADR-011).
 */
export function createExecutionRetryPostHandler(getDeps: () => ApprovalExecutionRouteDependencies) {
  return async function handleExecutionRetryPost(
    request: Request,
    context: ExecutionRetryRouteContext,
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
        "execution_retry",
        requestId,
      );

      const { id: rawId } = await context.params;
      const parsedId = executionIdParamSchema.safeParse(rawId);
      if (!parsedId.success) {
        throw new AppError({
          code: "VALIDATION_ERROR",
          message: "ID eksekusi tidak valid.",
          details: [{ field: "id", issue: "invalid_uuid" }],
        });
      }

      const body = await parseStrictJsonBody(request, retryExecutionRequestSchema);
      const idempotencyKey = parseOptionalIdempotencyKey(request);

      const payload = await deps.approvalExecutionService.retryExecution(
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
