import { updateGeminiConsentRequestSchema } from "@carilaba/domain";

import { requireAuthenticatedRequest } from "@/lib/auth/actor-resolver";
import type { ConsentRouteDependencies } from "@/lib/consent/gemini-consent-service";
import {
  getOrCreateRequestId,
  jsonError,
  jsonSuccess,
  parseStrictJsonBody,
} from "@/lib/security/http";

/**
 * `POST /api/consent` (`API_CONTRACTS.md §7.18`, `ADR-009` `DG-CORE-08-B`, CORE-08).
 *
 * Security invariants:
 * - Session + Owner role + Origin + `X-CSRF-Token` enforced server-side.
 * - Strict `{ gemini: boolean }` body; forged `workspaceId`, `userId`, or extra fields rejected `400 VALIDATION_ERROR`.
 * - Atomic membership update + `audit_logs` record (`GEMINI_CONSENT_GRANTED` / `GEMINI_CONSENT_REVOKED`).
 */
export function createConsentPostHandler(getDeps: () => ConsentRouteDependencies) {
  return async function handleConsentPost(request: Request): Promise<Response> {
    const requestId = getOrCreateRequestId(request);

    try {
      const deps = getDeps();
      const resolved = await requireAuthenticatedRequest(request, deps.auth, {
        requireCsrf: true,
        requestId,
      });
      await deps.mutationRateLimiter?.enforce(
        resolved.actor.workspaceId,
        "consent_update",
        requestId,
      );

      const body = await parseStrictJsonBody(request, updateGeminiConsentRequestSchema);
      const payload = await deps.consentService.updateConsent(resolved.actor, body, {
        correlationId: requestId,
      });

      return jsonSuccess(payload, {
        status: 200,
        requestId,
      });
    } catch (error) {
      return jsonError(error, requestId);
    }
  };
}
