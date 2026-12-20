import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const OPAQUE_TOKEN_BYTES = 32;

export function generateOpaqueToken(): string {
  return randomBytes(OPAQUE_TOKEN_BYTES).toString("base64url");
}

export function hashToken(rawToken: string): string {
  return createHash("sha256").update(rawToken, "utf8").digest("hex");
}

/**
 * Constant-time comparison of two strings by comparing their fixed-length SHA-256 digests.
 */
export function timingSafeEqualStrings(a: string, b: string): boolean {
  const digestA = createHash("sha256").update(a, "utf8").digest();
  const digestB = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(digestA, digestB);
}

/**
 * Deterministically derives a session-bound CSRF token from the server secret and the
 * stored session token hash. Only the SHA-256 hash of this CSRF token is persisted in DB,
 * while GET /api/me can re-derive and return it to the authenticated same-origin browser.
 */
export function deriveCsrfToken(sessionTokenHash: string, sessionSecret: string): string {
  return createHmac("sha256", sessionSecret)
    .update(`carilaba:csrf:v1:${sessionTokenHash}`, "utf8")
    .digest("base64url");
}
