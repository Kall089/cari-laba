import { PrismaAuthRepository, getPrismaClient } from "@carilaba/db";

import { validateCsrfHeader, validateOriginHeader } from "../security/origin-csrf";
import { AuthService, type ResolvedSessionResult } from "./auth-service";
import { resolveAuthRuntimeConfig, type AuthRuntimeConfig } from "./config";
import { parseSessionCookie } from "./session-cookie";

export interface AuthRequestDependencies {
  readonly authService: AuthService;
  readonly config: AuthRuntimeConfig;
}

let cachedDefaultDeps: AuthRequestDependencies | null = null;

export function getDefaultAuthDependencies(): AuthRequestDependencies {
  if (cachedDefaultDeps) {
    return cachedDefaultDeps;
  }

  const config = resolveAuthRuntimeConfig();
  const repository = new PrismaAuthRepository(getPrismaClient());
  const authService = new AuthService({
    repository,
    sessionSecret: config.sessionSecret,
  });

  cachedDefaultDeps = { authService, config };
  return cachedDefaultDeps;
}

/**
 * Resolves a trusted server-side ActorContext from an incoming HTTP Request
 * (SECURITY_PRIVACY.md §5.1 & §6.1, ADR-002).
 *
 * For mutation requests (`requireCsrf: true`), enforces:
 * 1. Origin allowlist validation
 * 2. Server-side session & ActorContext resolution
 * 3. Synchronizer X-CSRF-Token validation bound to the active session
 */
export async function requireAuthenticatedRequest(
  request: Request,
  deps: AuthRequestDependencies,
  options: { readonly requireCsrf: boolean; readonly requestId?: string },
): Promise<ResolvedSessionResult> {
  if (options.requireCsrf) {
    validateOriginHeader(request, deps.config.allowedOrigins, options.requestId);
  }

  const rawSessionToken = parseSessionCookie(request);
  const resolved = await deps.authService.resolveSession(rawSessionToken, {
    touchSession: !options.requireCsrf,
  });

  if (options.requireCsrf) {
    validateCsrfHeader(request, resolved.session.csrfTokenHash, {
      requestId: options.requestId,
      userId: resolved.actor.userId,
      workspaceId: resolved.actor.workspaceId,
      sessionId: resolved.actor.sessionId,
    });
    await deps.authService.touchSessionIfDue(resolved.session);
  }

  return resolved;
}
