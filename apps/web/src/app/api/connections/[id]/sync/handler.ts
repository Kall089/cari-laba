import { AppError, connectionIdParamSchema } from "@carilaba/domain";

import { requireAuthenticatedRequest } from "@/lib/auth/actor-resolver";
import type { CatalogRouteDependencies } from "@/lib/catalog/dependencies";
import {
  assertEmptyCommandBody,
  getOrCreateRequestId,
  jsonError,
  jsonSuccess,
} from "@/lib/security/http";

export interface ConnectionSyncRouteContext {
  readonly params: Promise<{ readonly id: string }>;
}

export function createConnectionSyncPostHandler(getDeps: () => CatalogRouteDependencies) {
  return async function handleConnectionSyncPost(
    request: Request,
    context: ConnectionSyncRouteContext,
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
        "connection_sync",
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

      await assertEmptyCommandBody(request);

      const payload = await deps.catalogService.syncConnection(
        resolved.actor,
        parsedId.data,
        requestId,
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
