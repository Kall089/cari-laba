import { loginRequestSchema } from "@carilaba/domain";

import type { AuthRequestDependencies } from "@/lib/auth/actor-resolver";
import { SESSION_ABSOLUTE_TTL_MS } from "@/lib/auth/auth-service";
import { buildSetSessionCookieHeader, parseSessionCookie } from "@/lib/auth/session-cookie";
import {
  getOrCreateRequestId,
  jsonError,
  jsonSuccess,
  parseStrictJsonBody,
} from "@/lib/security/http";
import { logSecurityEvent } from "@/lib/security/logger";
import { validateOriginHeader } from "@/lib/security/origin-csrf";
import { extractClientIpSignal } from "@/lib/security/rate-limit";

export function createLoginPostHandler(getDeps: () => AuthRequestDependencies) {
  return async function handleLoginPost(request: Request): Promise<Response> {
    const requestId = getOrCreateRequestId(request);

    try {
      const deps = getDeps();
      validateOriginHeader(request, deps.config.allowedOrigins, requestId);

      const previousSessionToken = parseSessionCookie(request);
      const body = await parseStrictJsonBody(request, loginRequestSchema);
      const ipSignal = extractClientIpSignal(
        request,
        deps.config.trustProxy,
        deps.config.trustedProxyHops,
        deps.config.trustVercelEdgeHeader,
      );

      const result = await deps.authService.login({
        email: body.email,
        password: body.password,
        ipSignal,
        requestId,
      });

      // Best-effort revocation of any pre-existing session cookie ONLY after the new login succeeds.
      // Failed logins never reach this branch and therefore preserve an existing valid session.
      if (previousSessionToken && previousSessionToken !== result.rawSessionToken) {
        try {
          await deps.authService.revokeSessionByRawToken(previousSessionToken, requestId);
        } catch {
          logSecurityEvent({
            event: "auth_previous_session_revoke_failed",
            level: "warn",
            requestId,
            userId: result.actor.userId,
            workspaceId: result.actor.workspaceId,
          });
        }
      }

      // Cookie Max-Age matches the 30-day absolute session cap so browsers retain the cookie
      // while PostgreSQL authoritatively enforces both 7-day sliding idle expiry and 30-day absolute expiry (ADR-002).
      const setCookieHeader = buildSetSessionCookieHeader(result.rawSessionToken, {
        secure: deps.config.secureCookie,
        maxAgeSeconds: Math.floor(SESSION_ABSOLUTE_TTL_MS / 1000),
      });

      return jsonSuccess(result.me, {
        status: 200,
        requestId,
        headers: {
          "Set-Cookie": setCookieHeader,
        },
      });
    } catch (error) {
      return jsonError(error, requestId);
    }
  };
}
