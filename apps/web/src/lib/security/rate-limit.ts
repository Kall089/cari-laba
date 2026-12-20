import { createHash } from "node:crypto";

import type {
  AuthRepository,
  LoginRateLimitBucketSpec,
  LoginRateLimitConsumptionResult,
} from "@carilaba/domain";
import { AppError } from "@carilaba/domain";

import { logSecurityEvent } from "./logger";

export const LOGIN_EMAIL_IP_MAX_ATTEMPTS = 5;
export const LOGIN_EMAIL_ONLY_MAX_ATTEMPTS = 25;
export const LOGIN_IP_ONLY_MAX_ATTEMPTS = 30;
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const LOGIN_LOCKOUT_MS = 15 * 60 * 1000;

const IP_LITERAL_PATTERN = /^[0-9a-fA-F:.]{3,64}$/;

function isValidIpLiteral(value: string | undefined): value is string {
  return Boolean(value && IP_LITERAL_PATTERN.test(value));
}

/**
 * Extracts client IP signal safely according to deployment proxy topology (ADR-001, SECURITY_PRIVACY.md §4.2).
 *
 * - When TRUST_PROXY=false (default), ALL client-supplied forwarding headers are ignored ("direct").
 * - When TRUST_PROXY=true:
 *   1. Reads `x-vercel-forwarded-for` ONLY when running behind Vercel Edge (`trustVercelEdgeHeader=true`),
 *      preventing attackers from spoofing it on non-Vercel proxies.
 *   2. If `x-forwarded-for` is present, selects the rightmost untrusted hop using `trustedProxyHops`
 *      (immune to attacker-prepended leftmost spoofed values) and NEVER falls through to `x-real-ip`.
 *   3. Falls back to `x-real-ip` ONLY when `x-forwarded-for` is completely absent.
 */
export function extractClientIpSignal(
  request: Request,
  trustProxy: boolean,
  trustedProxyHops = 1,
  trustVercelEdgeHeader = false,
): string {
  if (!trustProxy) {
    return "direct";
  }

  if (trustVercelEdgeHeader) {
    const vercelForwarded = request.headers.get("x-vercel-forwarded-for")?.split(",")[0]?.trim();
    if (isValidIpLiteral(vercelForwarded)) {
      return vercelForwarded;
    }
  }

  const forwardedFor = request.headers.get("x-forwarded-for");
  if (forwardedFor !== null) {
    const hops = forwardedFor
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);

    if (hops.length > 0) {
      const targetIndex = Math.max(0, hops.length - Math.max(1, trustedProxyHops));
      const candidate = hops[targetIndex];
      if (isValidIpLiteral(candidate)) {
        return candidate;
      }
    }

    return "unknown";
  }

  const realIp = request.headers.get("x-real-ip")?.trim();
  if (isValidIpLiteral(realIp)) {
    return realIp;
  }

  return "unknown";
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * Builds hashed login rate-limit buckets (no plaintext email or IP persisted in PostgreSQL):
 * 1. email_ip (5 / 15m): Primary ADR-002 per-(email, IP) lockout; prevents single-IP brute force
 *    without allowing a remote attacker to trivially DoS the legitimate owner's IP.
 * 2. email (25 / 15m): High-threshold distributed botnet defense across rotating IPs.
 * 3. ip (30 / 15m): Credential-spraying cap per real client IP — omitted when `ipSignal` is
 *    `"direct"` or `"unknown"` so `TRUST_PROXY=false` never creates a single global lockout bucket.
 */
export function buildLoginRateLimitBuckets(
  emailNormalized: string,
  ipSignal: string,
): readonly LoginRateLimitBucketSpec[] {
  const buckets: LoginRateLimitBucketSpec[] = [
    {
      bucketType: "email_ip",
      rateKey: sha256Hex(`login-rate:v1:email-ip:${emailNormalized}|${ipSignal}`),
      maxAttempts: LOGIN_EMAIL_IP_MAX_ATTEMPTS,
      windowMs: LOGIN_WINDOW_MS,
      lockoutMs: LOGIN_LOCKOUT_MS,
    },
    {
      bucketType: "email",
      rateKey: sha256Hex(`login-rate:v1:email:${emailNormalized}`),
      maxAttempts: LOGIN_EMAIL_ONLY_MAX_ATTEMPTS,
      windowMs: LOGIN_WINDOW_MS,
      lockoutMs: LOGIN_LOCKOUT_MS,
    },
  ];

  if (ipSignal !== "direct" && ipSignal !== "unknown") {
    buckets.push({
      bucketType: "ip",
      rateKey: sha256Hex(`login-rate:v1:ip:${ipSignal}`),
      maxAttempts: LOGIN_IP_ONLY_MAX_ATTEMPTS,
      windowMs: LOGIN_WINDOW_MS,
      lockoutMs: LOGIN_LOCKOUT_MS,
    });
  }

  return buckets;
}

/**
 * Atomically reserves a login attempt slot BEFORE password verification.
 * Eliminates TOCTOU burst bypasses and counter lost-updates under concurrency.
 */
export async function reserveLoginRateLimitSlot(
  repo: AuthRepository,
  buckets: readonly LoginRateLimitBucketSpec[],
  now: Date,
  requestId: string,
): Promise<LoginRateLimitConsumptionResult> {
  const result = await repo.consumeLoginRateLimitBuckets(buckets, now);

  if (!result.allowed) {
    logSecurityEvent({
      event: "RATE_LIMITED",
      level: "warn",
      requestId,
      errorCode: "RATE_LIMITED",
      metadata: {
        bucketType: result.blockedByBucket,
        retryAfterSec: result.retryAfterSec,
      },
    });

    throw new AppError({
      code: "RATE_LIMITED",
      message: "Terlalu banyak percobaan login. Silakan coba lagi nanti.",
      retryAfter: result.retryAfterSec,
    });
  }

  return result;
}

/**
 * Clears account-scoped buckets (`email_ip`, `email`) and atomically refunds 1 pre-reserved slot
 * on the `ip` bucket so legitimate logins never consume the IP spray budget while prior failed
 * attempts from that IP remain counted.
 */
export async function resetLoginRateLimitsOnSuccess(
  repo: AuthRepository,
  buckets: readonly LoginRateLimitBucketSpec[],
  now: Date,
): Promise<void> {
  for (const bucket of buckets) {
    if (bucket.bucketType === "email_ip" || bucket.bucketType === "email") {
      await repo.clearLoginRateLimit(bucket.rateKey);
    } else if (bucket.bucketType === "ip") {
      await repo.refundLoginRateLimitBucket(bucket.rateKey, bucket.maxAttempts, now);
    }
  }
}
