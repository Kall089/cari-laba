import {
  requireAuthenticatedRequest,
  type AuthRequestDependencies,
} from "@/lib/auth/actor-resolver";
import { buildClearSessionCookieHeader } from "@/lib/auth/session-cookie";
import {
  assertEmptyCommandBody,
  getOrCreateRequestId,
  jsonError,
  jsonSuccess,
} from "@/lib/security/http";

export function createLogoutPostHandler(getDeps: () => AuthRequestDependencies) {
  return async function handleLogoutPost(request: Request): Promise<Response> {
    const requestId = getOrCreateRequestId(request);

    try {
      const deps = getDeps();
      const resolved = await requireAuthenticatedRequest(request, deps, {
        requireCsrf: true,
        requestId,
      });

      await assertEmptyCommandBody(request);

      await deps.authService.logout(resolved.actor, requestId);

      const clearCookieHeader = buildClearSessionCookieHeader({
        secure: deps.config.secureCookie,
      });

      return jsonSuccess(
        { loggedOut: true },
        {
          status: 200,
          requestId,
          headers: {
            "Set-Cookie": clearCookieHeader,
          },
        },
      );
    } catch (error) {
      return jsonError(error, requestId);
    }
  };
}
