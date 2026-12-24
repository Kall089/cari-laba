import { AppError, demoResetRequestSchema } from "@carilaba/domain";

import { requireAuthenticatedRequest } from "@/lib/auth/actor-resolver";
import type { DemoResetRouteDependencies } from "@/lib/demo-reset/dependencies";
import {
  getOrCreateRequestId,
  jsonError,
  jsonSuccess,
  parseStrictJsonBody,
} from "@/lib/security/http";

const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:/-]{1,160}$/;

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
 * `POST /api/demo/reset` (`API_CONTRACTS.md §7.19`, `ADR-014`, CORE-14).
 *
 * Security invariants:
 * - Session + Owner role + Demo workspace + Origin + `X-CSRF-Token` enforced server-side.
 * - Strict `{ confirm: true, resetId }` body; forged `workspaceId`, `userId`, or extra fields rejected `400 VALIDATION_ERROR`.
 * - Optional `Idempotency-Key` must match `resetId` (`409 IDEMPOTENCY_CONFLICT`).
 */
export function createDemoResetPostHandler(getDeps: () => DemoResetRouteDependencies) {
  return async function handleDemoResetPost(request: Request): Promise<Response> {
    const requestId = getOrCreateRequestId(request);

    try {
      const deps = getDeps();
      const resolved = await requireAuthenticatedRequest(request, deps.auth, {
        requireCsrf: true,
        requestId,
      });

      const body = await parseStrictJsonBody(request, demoResetRequestSchema);
      const idempotencyKey = parseOptionalIdempotencyKey(request);

      const payload = await deps.demoResetService.initiateOrResumeReset(resolved.actor, body, {
        correlationId: requestId,
        idempotencyKey,
      });

      return jsonSuccess(payload, {
        status: 202,
        requestId,
      });
    } catch (error) {
      return jsonError(error, requestId);
    }
  };
}
