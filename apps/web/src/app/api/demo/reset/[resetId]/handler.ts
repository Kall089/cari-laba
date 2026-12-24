import { AppError, demoResetIdParamSchema } from "@carilaba/domain";

import { requireAuthenticatedRequest } from "@/lib/auth/actor-resolver";
import type { DemoResetRouteDependencies } from "@/lib/demo-reset/dependencies";
import { getOrCreateRequestId, jsonError, jsonSuccess } from "@/lib/security/http";

export interface DemoResetStatusRouteContext {
  readonly params: Promise<{ readonly resetId: string }>;
}

/**
 * `GET /api/demo/reset/:resetId` (`API_CONTRACTS.md §7.20`, `ADR-014`, CORE-14).
 *
 * Security invariants:
 * - Session + Owner role + Demo workspace enforced server-side.
 * - Cross-tenant or unknown `resetId` returns `404 NOT_FOUND` without disclosing existence.
 */
export function createDemoResetStatusGetHandler(getDeps: () => DemoResetRouteDependencies) {
  return async function handleDemoResetStatusGet(
    request: Request,
    context: DemoResetStatusRouteContext,
  ): Promise<Response> {
    const requestId = getOrCreateRequestId(request);

    try {
      const deps = getDeps();
      const resolved = await requireAuthenticatedRequest(request, deps.auth, {
        requireCsrf: false,
        requestId,
      });

      const { resetId: rawResetId } = await context.params;
      const parsedResetId = demoResetIdParamSchema.safeParse(rawResetId);
      if (!parsedResetId.success) {
        throw new AppError({
          code: "VALIDATION_ERROR",
          message: "ID reset demo tidak valid.",
          details: [{ field: "resetId", issue: "invalid_uuid" }],
        });
      }

      const payload = await deps.demoResetService.getResetStatus(
        resolved.actor,
        parsedResetId.data,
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
