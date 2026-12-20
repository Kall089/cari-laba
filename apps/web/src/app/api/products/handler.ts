import { listProductsQuerySchema } from "@carilaba/domain";

import { requireAuthenticatedRequest } from "@/lib/auth/actor-resolver";
import type { CatalogRouteDependencies } from "@/lib/catalog/dependencies";
import {
  getOrCreateRequestId,
  jsonError,
  jsonSuccess,
  parseStrictQueryParams,
} from "@/lib/security/http";

export function createProductsGetHandler(getDeps: () => CatalogRouteDependencies) {
  return async function handleProductsGet(request: Request): Promise<Response> {
    const requestId = getOrCreateRequestId(request);

    try {
      const deps = getDeps();
      const resolved = await requireAuthenticatedRequest(request, deps.auth, {
        requireCsrf: false,
        requestId,
      });

      const query = parseStrictQueryParams(request, listProductsQuerySchema);
      const payload = await deps.catalogService.listProducts(resolved.actor, query);

      return jsonSuccess(payload, {
        status: 200,
        requestId,
      });
    } catch (error) {
      return jsonError(error, requestId);
    }
  };
}
