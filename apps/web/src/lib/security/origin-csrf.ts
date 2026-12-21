import { AppError } from "@carilaba/domain";

import { logSecurityEvent } from "./logger";
import { hashToken, timingSafeEqualStrings } from "./tokens";

export const CSRF_HEADER_NAME = "x-csrf-token";

export interface SecurityRejectionContext {
  readonly requestId?: string;
  readonly userId?: string;
  readonly workspaceId?: string;
  readonly sessionId?: string;
}

export function parseAllowedOrigins(appOrigin?: string, extraOrigins?: string): readonly string[] {
  const rawValues = [
    appOrigin ?? "http://localhost:3000",
    ...(extraOrigins ? extraOrigins.split(",") : []),
  ]
    .map((v) => v.trim())
    .filter((v) => v.length > 0);

  const origins = new Set<string>();
  for (const raw of rawValues) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        origins.add(parsed.origin);
      }
    } catch {
      // Ignore invalid origin entries rather than broadening allowlist.
    }
  }

  return [...origins];
}

/**
 * Enforces strict canonical Origin header allowlist validation on mutation requests
 * (ADR-002 & SECURITY_PRIVACY.md §6.1) and emits sanitized AUTH_ORIGIN_REJECTED telemetry.
 */
export function validateOriginHeader(
  request: Request,
  allowedOrigins: readonly string[],
  requestId = "unknown",
): void {
  const originHeader = request.headers.get("origin");
  if (!originHeader || originHeader.trim().length === 0) {
    logSecurityEvent({
      event: "AUTH_ORIGIN_REJECTED",
      level: "warn",
      requestId,
      errorCode: "FORBIDDEN",
      metadata: { reason: "missing_origin" },
    });

    throw new AppError({
      code: "FORBIDDEN",
      message: "Header Origin wajib disertakan dan valid.",
    });
  }

  const trimmedOrigin = originHeader.trim();
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(trimmedOrigin);
  } catch {
    logSecurityEvent({
      event: "AUTH_ORIGIN_REJECTED",
      level: "warn",
      requestId,
      errorCode: "FORBIDDEN",
      metadata: { reason: "malformed_origin" },
    });

    throw new AppError({
      code: "FORBIDDEN",
      message: "Origin permintaan tidak diizinkan.",
    });
  }

  const isCanonicalHttpOrigin =
    (parsedOrigin.protocol === "http:" || parsedOrigin.protocol === "https:") &&
    parsedOrigin.origin === trimmedOrigin;

  if (!isCanonicalHttpOrigin || !allowedOrigins.includes(parsedOrigin.origin)) {
    logSecurityEvent({
      event: "AUTH_ORIGIN_REJECTED",
      level: "warn",
      requestId,
      errorCode: "FORBIDDEN",
      metadata: {
        reason: isCanonicalHttpOrigin ? "origin_not_allowed" : "non_canonical_origin",
      },
    });

    throw new AppError({
      code: "FORBIDDEN",
      message: "Origin permintaan tidak diizinkan.",
    });
  }
}

/**
 * Validates the synchronizer X-CSRF-Token header against the session's stored SHA-256 hash (ADR-002)
 * and emits sanitized AUTH_CSRF_REJECTED telemetry on mismatch or omission.
 */
export function validateCsrfHeader(
  request: Request,
  expectedCsrfTokenHash: string,
  context?: SecurityRejectionContext,
): void {
  const csrfHeader = request.headers.get(CSRF_HEADER_NAME);
  if (!csrfHeader || csrfHeader.trim().length === 0) {
    logSecurityEvent({
      event: "AUTH_CSRF_REJECTED",
      level: "warn",
      requestId: context?.requestId ?? "unknown",
      userId: context?.userId,
      workspaceId: context?.workspaceId,
      sessionId: context?.sessionId,
      errorCode: "FORBIDDEN",
      metadata: { reason: "missing_csrf_header" },
    });

    throw new AppError({
      code: "FORBIDDEN",
      message: "Token CSRF tidak ditemukan atau tidak valid.",
    });
  }

  const providedHash = hashToken(csrfHeader.trim());
  if (!timingSafeEqualStrings(providedHash, expectedCsrfTokenHash)) {
    logSecurityEvent({
      event: "AUTH_CSRF_REJECTED",
      level: "warn",
      requestId: context?.requestId ?? "unknown",
      userId: context?.userId,
      workspaceId: context?.workspaceId,
      sessionId: context?.sessionId,
      errorCode: "FORBIDDEN",
      metadata: { reason: "csrf_mismatch" },
    });

    throw new AppError({
      code: "FORBIDDEN",
      message: "Token CSRF tidak ditemukan atau tidak valid.",
    });
  }
}
