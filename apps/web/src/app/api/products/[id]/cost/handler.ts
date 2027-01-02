import { AppError, patchProductCostRequestSchema, productIdParamSchema } from "@carilaba/domain";

import { requireAuthenticatedRequest } from "@/lib/auth/actor-resolver";
import type { ProductCostRouteDependencies } from "@/lib/catalog/dependencies";
import {
  getOrCreateRequestId,
  jsonError,
  jsonSuccess,
  parseStrictJsonBody,
} from "@/lib/security/http";

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:/-]{1,160}$/;

export interface ProductCostRouteContext {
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
 * `PATCH /api/products/:id/cost` (API_CONTRACTS.md §7.3, CORE-05, DG-2.1).
 *
 * Security & operational invariants:
 * - Session + Owner role + Origin/CSRF enforced server-side.
 * - Workspace identity derived strictly from server session (never request body).
 * - Strict Zod body validation rejects client-supplied `completeness`, `workspaceId`, etc.
 * - Creates a new immutable cost version with optimistic concurrency (`expectedVersion`).
 * - Zero marketplace provider writes.
 */
export function createProductCostPatchHandler(getDeps: () => ProductCostRouteDependencies) {
  return async function handleProductCostPatch(
    request: Request,
    context: ProductCostRouteContext,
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
        "product_cost_patch",
        requestId,
      );

      const { id: rawId } = await context.params;
      const parsedId = productIdParamSchema.safeParse(rawId);
      if (!parsedId.success) {
        throw new AppError({
          code: "VALIDATION_ERROR",
          message: "ID produk tidak valid.",
          details: [{ field: "id", issue: "invalid_uuid" }],
        });
      }

      const body = await parseStrictJsonBody(request, patchProductCostRequestSchema);
      const idempotencyKey = parseOptionalIdempotencyKey(request);

      const payload = await deps.productCostService.updateProductCost(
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
