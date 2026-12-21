import { toMeResponseDto } from "@carilaba/domain";

import {
  requireAuthenticatedRequest,
  type AuthRequestDependencies,
} from "@/lib/auth/actor-resolver";
import { getOrCreateRequestId, jsonError, jsonSuccess } from "@/lib/security/http";

export function createMeGetHandler(getDeps: () => AuthRequestDependencies) {
  return async function handleMeGet(request: Request): Promise<Response> {
    const requestId = getOrCreateRequestId(request);

    try {
      const deps = getDeps();
      const resolved = await requireAuthenticatedRequest(request, deps, {
        requireCsrf: false,
        requestId,
      });

      const payload = toMeResponseDto(resolved.actor, resolved.csrfToken);

      return jsonSuccess(payload, {
        status: 200,
        requestId,
      });
    } catch (error) {
      return jsonError(error, requestId);
    }
  };
}
