import { listConnectionsQuerySchema } from "@carilaba/domain";

import { requireAuthenticatedRequest } from "@/lib/auth/actor-resolver";
import type { CatalogRouteDependencies } from "@/lib/catalog/dependencies";
import {
  getOrCreateRequestId,
  jsonError,
  jsonSuccess,
  parseStrictQueryParams,
} from "@/lib/security/http";

export function createConnectionsGetHandler(getDeps: () => CatalogRouteDependencies) {
  return async function handleConnectionsGet(request: Request): Promise<Response> {
    const requestId = getOrCreateRequestId(request);

    try {
      const deps = getDeps();
      const resolved = await requireAuthenticatedRequest(request, deps.auth, {
        requireCsrf: false,
        requestId,
      });

      const query = parseStrictQueryParams(request, listConnectionsQuerySchema);
      const payload = await deps.catalogService.listConnections(resolved.actor, query);

      return jsonSuccess(payload, {
        status: 200,
        requestId,
      });
    } catch (error) {
      return jsonError(error, requestId);
    }
  };
}
