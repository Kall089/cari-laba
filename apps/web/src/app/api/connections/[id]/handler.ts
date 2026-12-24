import {
  AppError,
  connectionIdParamSchema,
  updateConnectionFaultModeRequestSchema,
} from "@carilaba/domain";

import { requireAuthenticatedRequest } from "@/lib/auth/actor-resolver";
import type { CatalogRouteDependencies } from "@/lib/catalog/dependencies";
import {
  getOrCreateRequestId,
  jsonError,
  jsonSuccess,
  parseStrictJsonBody,
} from "@/lib/security/http";

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:/-]{1,160}$/;

export interface ConnectionRouteContext {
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
 * `PATCH /api/connections/:id` (API_CONTRACTS.md §7.6, ADR-005, DG-4.4).
 * Backend-mediated Simulator fault configuration (Owner-only, Session + Origin/CSRF,
 * non-simulator rejected 422 CAPABILITY_UNAVAILABLE, cross-tenant 404 NOT_FOUND,
 * simulator-first persistence + idempotent partial-failure recovery + audit).
 */
export function createConnectionPatchHandler(getDeps: () => CatalogRouteDependencies) {
  return async function handleConnectionPatch(
    request: Request,
    context: ConnectionRouteContext,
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
        "connection_fault_patch",
        requestId,
      );

      const { id: rawId } = await context.params;
      const parsedId = connectionIdParamSchema.safeParse(rawId);
      if (!parsedId.success) {
        throw new AppError({
          code: "VALIDATION_ERROR",
          message: "ID koneksi tidak valid.",
          details: [{ field: "id", issue: "invalid_uuid" }],
        });
      }

      const body = await parseStrictJsonBody(request, updateConnectionFaultModeRequestSchema);
      const idempotencyKey = parseOptionalIdempotencyKey(request);

      const payload = await deps.catalogService.updateConnectionFaultMode(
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
