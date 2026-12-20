import { randomUUID } from "node:crypto";

import type {
  AuthMembershipRecord,
  AuthRepository,
  AuthSessionRecord,
  AuthUserRecord,
  AuthWorkspaceRecord,
  CreateSessionInput,
  LoginRateLimitBucketSpec,
  LoginRateLimitConsumptionResult,
  LoginRateLimitRecord,
  SessionWithActorRecords,
} from "@carilaba/domain";
import { AppError } from "@carilaba/domain";
import { beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { createLoginPostHandler } from "@/app/api/auth/login/handler";
import { createLogoutPostHandler } from "@/app/api/auth/logout/handler";
import { createMeGetHandler } from "@/app/api/me/handler";
import type { AuthRequestDependencies } from "@/lib/auth/actor-resolver";
import { AuthService, SESSION_ABSOLUTE_TTL_MS, SESSION_IDLE_TTL_MS } from "@/lib/auth/auth-service";
import { resolveAuthRuntimeConfig } from "@/lib/auth/config";
import { SESSION_COOKIE_NAME } from "@/lib/auth/session-cookie";
import { parseStrictJsonBody } from "@/lib/security/http";
import { setSecurityLogObserver, type SecurityLogEvent } from "@/lib/security/logger";
import { hashPassword } from "@/lib/security/password";
import {
  extractClientIpSignal,
  LOGIN_EMAIL_ONLY_MAX_ATTEMPTS,
  LOGIN_IP_ONLY_MAX_ATTEMPTS,
  LOGIN_LOCKOUT_MS,
} from "@/lib/security/rate-limit";

class InMemoryAuthRepository implements AuthRepository {
  public readonly users = new Map<string, AuthUserRecord>();
  public readonly workspaces = new Map<string, AuthWorkspaceRecord>();
  public readonly memberships = new Map<string, AuthMembershipRecord>();
  public readonly sessions = new Map<string, AuthSessionRecord>();
  public readonly rateLimits = new Map<string, LoginRateLimitRecord>();

  public async findUserByNormalizedEmail(emailNormalized: string): Promise<AuthUserRecord | null> {
    for (const user of this.users.values()) {
      if (user.emailNormalized === emailNormalized) {
        return user;
      }
    }
    return null;
  }

  public async findPrimaryMembershipForUser(userId: string): Promise<{
    readonly membership: AuthMembershipRecord;
    readonly workspace: AuthWorkspaceRecord;
  } | null> {
    for (const membership of this.memberships.values()) {
      if (membership.userId === userId) {
        const workspace = this.workspaces.get(membership.workspaceId);
        if (workspace) {
          return { membership, workspace };
        }
      }
    }
    return null;
  }

  public async findWorkspaceForActor(
    workspaceId: string,
    targetWorkspaceId: string,
  ): Promise<AuthWorkspaceRecord | null> {
    if (workspaceId !== targetWorkspaceId) {
      return null;
    }
    return this.workspaces.get(workspaceId) ?? null;
  }

  public async createSession(input: CreateSessionInput): Promise<AuthSessionRecord> {
    const membershipKey = `${input.workspaceId}:${input.userId}`;
    if (!this.memberships.has(membershipKey)) {
      throw new Error("Composite FK violation: membership does not exist");
    }

    const session: AuthSessionRecord = {
      id: randomUUID(),
      workspaceId: input.workspaceId,
      userId: input.userId,
      tokenHash: input.tokenHash,
      csrfTokenHash: input.csrfTokenHash,
      idleExpiresAt: input.idleExpiresAt,
      expiresAt: input.expiresAt,
      revokedAt: null,
      lastSeenAt: input.lastSeenAt,
      createdAt: input.lastSeenAt,
    };

    this.sessions.set(session.id, session);
    return session;
  }

  public async findSessionWithActorByTokenHash(
    tokenHash: string,
  ): Promise<SessionWithActorRecords | null> {
    for (const session of this.sessions.values()) {
      if (session.tokenHash === tokenHash) {
        const user = this.users.get(session.userId);
        const workspace = this.workspaces.get(session.workspaceId);
        const membership = this.memberships.get(`${session.workspaceId}:${session.userId}`);
        if (!user || !workspace || !membership) {
          return null;
        }
        return { session, user, workspace, membership };
      }
    }
    return null;
  }

  public async touchSessionIdleExpiry(
    workspaceId: string,
    sessionId: string,
    lastSeenAt: Date,
    idleExpiresAt: Date,
  ): Promise<void> {
    const existing = this.sessions.get(sessionId);
    if (existing && existing.workspaceId === workspaceId && existing.revokedAt === null) {
      this.sessions.set(sessionId, {
        ...existing,
        lastSeenAt,
        idleExpiresAt,
      });
    }
  }

  public async revokeSession(
    workspaceId: string,
    sessionId: string,
    revokedAt: Date,
  ): Promise<void> {
    const existing = this.sessions.get(sessionId);
    if (existing && existing.workspaceId === workspaceId && existing.revokedAt === null) {
      this.sessions.set(sessionId, {
        ...existing,
        revokedAt,
      });
    }
  }

  public async revokeSessionByTokenHash(tokenHash: string, revokedAt: Date): Promise<void> {
    for (const [id, existing] of this.sessions.entries()) {
      if (existing.tokenHash === tokenHash && existing.revokedAt === null) {
        this.sessions.set(id, {
          ...existing,
          revokedAt,
        });
      }
    }
  }

  public async consumeLoginRateLimitBuckets(
    buckets: readonly LoginRateLimitBucketSpec[],
    now: Date,
  ): Promise<LoginRateLimitConsumptionResult> {
    const ordered = [...buckets].sort((a, b) =>
      a.rateKey < b.rateKey ? -1 : a.rateKey > b.rateKey ? 1 : 0,
    );
    const nowMs = now.getTime();

    // Atomic check across all buckets before mutating any bucket.
    let maxRetryAfterSec = 0;
    let blockedByBucket: LoginRateLimitBucketSpec["bucketType"] | null = null;
    for (const bucket of ordered) {
      const existing = this.rateLimits.get(bucket.rateKey);
      if (existing?.lockedUntil && existing.lockedUntil.getTime() > nowMs) {
        const retryAfterSec = Math.max(
          1,
          Math.ceil((existing.lockedUntil.getTime() - nowMs) / 1000),
        );
        if (retryAfterSec > maxRetryAfterSec) {
          maxRetryAfterSec = retryAfterSec;
          blockedByBucket = bucket.bucketType;
        }
      }
    }

    if (blockedByBucket !== null) {
      return {
        allowed: false,
        retryAfterSec: maxRetryAfterSec,
        blockedByBucket,
        newlyLockedBuckets: [],
      };
    }

    const newlyLockedBuckets: LoginRateLimitBucketSpec["bucketType"][] = [];
    for (const bucket of ordered) {
      const existing = this.rateLimits.get(bucket.rateKey);
      const windowExpired =
        !existing ||
        existing.failedCount === 0 ||
        nowMs - existing.windowStartedAt.getTime() >= bucket.windowMs;
      const previousLockExpired =
        existing?.lockedUntil !== null &&
        existing?.lockedUntil !== undefined &&
        existing.lockedUntil.getTime() <= nowMs;

      const failedCount =
        windowExpired || previousLockExpired ? 1 : (existing?.failedCount ?? 0) + 1;
      const windowStartedAt =
        windowExpired || previousLockExpired ? now : (existing?.windowStartedAt ?? now);
      const lockedUntil =
        failedCount >= bucket.maxAttempts ? new Date(nowMs + bucket.lockoutMs) : null;

      this.rateLimits.set(bucket.rateKey, {
        rateKey: bucket.rateKey,
        failedCount,
        windowStartedAt,
        lockedUntil,
        updatedAt: now,
      });

      if (lockedUntil !== null) {
        newlyLockedBuckets.push(bucket.bucketType);
      }
    }

    return {
      allowed: true,
      blockedByBucket: null,
      retryAfterSec: 0,
      newlyLockedBuckets,
    };
  }

  public async refundLoginRateLimitBucket(
    rateKey: string,
    maxAttempts: number,
    now: Date,
  ): Promise<void> {
    const existing = this.rateLimits.get(rateKey);
    if (!existing) {
      return;
    }
    const nextCount = Math.max(0, existing.failedCount - 1);
    this.rateLimits.set(rateKey, {
      ...existing,
      failedCount: nextCount,
      lockedUntil: nextCount < maxAttempts ? null : existing.lockedUntil,
      updatedAt: now,
    });
  }

  public async clearLoginRateLimit(rateKey: string): Promise<void> {
    this.rateLimits.delete(rateKey);
  }
}

function extractCookiePair(setCookieHeader: string | null): string {
  expect(setCookieHeader).toBeTruthy();
  return (setCookieHeader ?? "").split(";")[0] ?? "";
}

function extractRawTokenFromCookie(cookiePair: string): string {
  return cookiePair.replace(`${SESSION_COOKIE_NAME}=`, "");
}

describe("CORE-01 Auth, Session, CSRF, Rate Limit & Workspace Isolation", () => {
  const APP_ORIGIN = "https://app.carilaba.test";
  const TEST_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef";

  let repo: InMemoryAuthRepository;
  let currentNowMs: number;
  let deps: AuthRequestDependencies;
  let loginHandler: (request: Request) => Promise<Response>;
  let logoutHandler: (request: Request) => Promise<Response>;
  let meHandler: (request: Request) => Promise<Response>;

  let workspaceAId: string;
  let workspaceBId: string;
  let userAId: string;
  let userBId: string;
  let noWorkspaceUserId: string;

  beforeEach(async () => {
    repo = new InMemoryAuthRepository();
    currentNowMs = Date.parse("2026-12-20T08:00:00.000Z");

    const now = () => new Date(currentNowMs);
    const authService = new AuthService({
      repository: repo,
      sessionSecret: TEST_SECRET,
      now,
    });

    deps = {
      authService,
      config: {
        sessionSecret: TEST_SECRET,
        allowedOrigins: [APP_ORIGIN],
        secureCookie: true,
        trustProxy: false,
        trustedProxyHops: 1,
        trustVercelEdgeHeader: false,
      },
    };

    loginHandler = createLoginPostHandler(() => deps);
    logoutHandler = createLogoutPostHandler(() => deps);
    meHandler = createMeGetHandler(() => deps);

    const passwordHash = await hashPassword("ValidPass!2026");
    workspaceAId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    workspaceBId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    userAId = "11111111-1111-4111-8111-111111111111";
    userBId = "22222222-2222-4222-8222-222222222222";
    noWorkspaceUserId = "33333333-3333-4333-8333-333333333333";

    const createdAt = new Date(currentNowMs);

    repo.workspaces.set(workspaceAId, {
      id: workspaceAId,
      name: "Toko Alpha (Sintetis)",
      isDemo: true,
      demoSessionId: null,
      resetEpoch: 1n,
      resetState: "ACTIVE",
      createdAt,
      updatedAt: createdAt,
    });

    repo.workspaces.set(workspaceBId, {
      id: workspaceBId,
      name: "Toko Beta (Sintetis)",
      isDemo: true,
      demoSessionId: null,
      resetEpoch: 0n,
      resetState: "ACTIVE",
      createdAt,
      updatedAt: createdAt,
    });

    repo.users.set(userAId, {
      id: userAId,
      email: "owner-a@demo.carilaba.local",
      emailNormalized: "owner-a@demo.carilaba.local",
      passwordHash,
      status: "ACTIVE",
      createdAt,
      updatedAt: createdAt,
    });

    repo.users.set(userBId, {
      id: userBId,
      email: "owner-b@demo.carilaba.local",
      emailNormalized: "owner-b@demo.carilaba.local",
      passwordHash,
      status: "ACTIVE",
      createdAt,
      updatedAt: createdAt,
    });

    repo.users.set(noWorkspaceUserId, {
      id: noWorkspaceUserId,
      email: "orphan@demo.carilaba.local",
      emailNormalized: "orphan@demo.carilaba.local",
      passwordHash,
      status: "ACTIVE",
      createdAt,
      updatedAt: createdAt,
    });

    repo.memberships.set(`${workspaceAId}:${userAId}`, {
      workspaceId: workspaceAId,
      userId: userAId,
      role: "OWNER",
      geminiConsentAt: null,
      geminiConsentRevokedAt: null,
      geminiConsentPolicyVersion: null,
      createdAt,
      updatedAt: createdAt,
    });

    repo.memberships.set(`${workspaceBId}:${userBId}`, {
      workspaceId: workspaceBId,
      userId: userBId,
      role: "OWNER",
      geminiConsentAt: null,
      geminiConsentRevokedAt: null,
      geminiConsentPolicyVersion: null,
      createdAt,
      updatedAt: createdAt,
    });
  });

  async function loginAs(email: string, password: string) {
    const response = await loginHandler(
      new Request(`${APP_ORIGIN}/api/auth/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: APP_ORIGIN,
        },
        body: JSON.stringify({ email, password }),
      }),
    );

    const body = await response.json();
    const setCookie = response.headers.get("set-cookie");
    return { response, body, setCookie };
  }

  it("authenticates valid credentials, sets HttpOnly/Secure/SameSite=Lax cookie, stores only hashes, and resolves GET /api/me", async () => {
    const { response, body, setCookie } = await loginAs(
      "OWNER-A@demo.carilaba.local",
      "ValidPass!2026",
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("x-request-id")).toBeTruthy();
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(setCookie).toContain(`${SESSION_COOKIE_NAME}=`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Path=/");
    expect(setCookie).toContain(`Max-Age=${Math.floor(SESSION_ABSOLUTE_TTL_MS / 1000)}`);

    expect(body.user.id).toBe(userAId);
    expect(body.workspace.id).toBe(workspaceAId);
    expect(body.membership.role).toBe("OWNER");
    expect(typeof body.csrf.token).toBe("string");
    expect(body.csrf.token.length).toBeGreaterThanOrEqual(32);

    // Ensure DB stores ONLY hashes, never raw session or CSRF token.
    const cookiePair = extractCookiePair(setCookie);
    const rawSessionToken = extractRawTokenFromCookie(cookiePair);
    const storedSessions = [...repo.sessions.values()];
    expect(storedSessions).toHaveLength(1);
    expect(storedSessions[0]?.tokenHash).not.toBe(rawSessionToken);
    expect(storedSessions[0]?.csrfTokenHash).not.toBe(body.csrf.token);

    // GET /api/me returns exact same workspace/actor context and matching CSRF token.
    const meResponse = await meHandler(
      new Request(`${APP_ORIGIN}/api/me`, {
        method: "GET",
        headers: {
          Cookie: cookiePair,
        },
      }),
    );
    expect(meResponse.status).toBe(200);
    const meBody = await meResponse.json();
    expect(meBody).toEqual(body);
  });

  it("rotates session ID and token on each login", async () => {
    const first = await loginAs("owner-a@demo.carilaba.local", "ValidPass!2026");
    const second = await loginAs("owner-a@demo.carilaba.local", "ValidPass!2026");

    expect(first.response.status).toBe(200);
    expect(second.response.status).toBe(200);
    expect(repo.sessions.size).toBe(2);
    expect(extractCookiePair(first.setCookie)).not.toBe(extractCookiePair(second.setCookie));
  });

  it("revokes server session on valid logout, clears cookie, and rejects subsequent reuse", async () => {
    const login = await loginAs("owner-a@demo.carilaba.local", "ValidPass!2026");
    const cookiePair = extractCookiePair(login.setCookie);

    const logoutRes = await logoutHandler(
      new Request(`${APP_ORIGIN}/api/auth/logout`, {
        method: "POST",
        headers: {
          Origin: APP_ORIGIN,
          Cookie: cookiePair,
          "X-CSRF-Token": login.body.csrf.token,
        },
      }),
    );

    expect(logoutRes.status).toBe(200);
    expect(await logoutRes.json()).toEqual({ loggedOut: true });
    expect(logoutRes.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(logoutRes.headers.get("set-cookie")).toContain("HttpOnly");
    expect(logoutRes.headers.get("set-cookie")).toContain("Secure");

    const meAfterLogout = await meHandler(
      new Request(`${APP_ORIGIN}/api/me`, {
        method: "GET",
        headers: { Cookie: cookiePair },
      }),
    );
    expect(meAfterLogout.status).toBe(401);
    expect((await meAfterLogout.json()).code).toBe("UNAUTHENTICATED");
  });

  it("sets 30-day browser cookie Max-Age while enforcing server-side 7-day sliding idle expiry and 30-day absolute expiry", async () => {
    const expectedCookieMaxAgeSec = Math.floor(SESSION_ABSOLUTE_TTL_MS / 1000);
    expect(expectedCookieMaxAgeSec).toBe(30 * 24 * 60 * 60);

    const login1 = await loginAs("owner-a@demo.carilaba.local", "ValidPass!2026");
    expect(login1.setCookie).toContain(`Max-Age=${expectedCookieMaxAgeSec}`);
    const cookie1 = extractCookiePair(login1.setCookie);

    // Advance 7 days + 1 second without activity -> server rejects idle-expired session even though cookie Max-Age is 30 days.
    currentNowMs += SESSION_IDLE_TTL_MS + 1000;
    const idleExpiredRes = await meHandler(
      new Request(`${APP_ORIGIN}/api/me`, {
        method: "GET",
        headers: { Cookie: cookie1 },
      }),
    );
    expect(idleExpiredRes.status).toBe(401);

    // Login again: cookie Max-Age=30d keeps browser cookie alive past day 7 while activity every 5 days
    // slides server-side idle_expires_at up to the 30-day absolute cap.
    const login2 = await loginAs("owner-a@demo.carilaba.local", "ValidPass!2026");
    expect(login2.setCookie).toContain(`Max-Age=${expectedCookieMaxAgeSec}`);
    const cookie2 = extractCookiePair(login2.setCookie);

    const login2StartMs = currentNowMs;
    for (let step = 1; step <= 5; step += 1) {
      currentNowMs += 5 * 24 * 60 * 60 * 1000;
      const elapsedSec = Math.floor((currentNowMs - login2StartMs) / 1000);
      // Confirm browser cookie Max-Age has not expired yet at day 5, 10, 15, 20, 25 (> 7 days!).
      expect(elapsedSec).toBeLessThan(expectedCookieMaxAgeSec);

      const aliveRes = await meHandler(
        new Request(`${APP_ORIGIN}/api/me`, {
          method: "GET",
          headers: { Cookie: cookie2 },
        }),
      );
      expect(aliveRes.status).toBe(200);
    }

    // Now advance past 30 days absolute from login2 creation -> server rejects despite prior activity.
    currentNowMs += 6 * 24 * 60 * 60 * 1000;
    expect(SESSION_ABSOLUTE_TTL_MS).toBe(30 * 24 * 60 * 60 * 1000);
    const absExpiredRes = await meHandler(
      new Request(`${APP_ORIGIN}/api/me`, {
        method: "GET",
        headers: { Cookie: cookie2 },
      }),
    );
    expect(absExpiredRes.status).toBe(401);
  });

  it("rejects missing, malformed, and tampered session cookies with 401 UNAUTHENTICATED", async () => {
    const login = await loginAs("owner-a@demo.carilaba.local", "ValidPass!2026");
    const rawToken = extractRawTokenFromCookie(extractCookiePair(login.setCookie));
    const tamperedToken = `${rawToken.slice(0, -1)}${rawToken.endsWith("A") ? "B" : "A"}`;

    for (const headers of [
      {},
      { Cookie: `${SESSION_COOKIE_NAME}=short` },
      { Cookie: `${SESSION_COOKIE_NAME}=${tamperedToken}` },
      { Cookie: `${SESSION_COOKIE_NAME}=invalid!chars!$$$` },
    ]) {
      const res = await meHandler(new Request(`${APP_ORIGIN}/api/me`, { method: "GET", headers }));
      expect(res.status).toBe(401);
      expect((await res.json()).code).toBe("UNAUTHENTICATED");
    }
  });

  it("rejects missing or invalid Origin and CSRF tokens with 403 FORBIDDEN", async () => {
    // Missing Origin on login
    const noOriginLogin = await loginHandler(
      new Request(`${APP_ORIGIN}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "owner-a@demo.carilaba.local",
          password: "ValidPass!2026",
        }),
      }),
    );
    expect(noOriginLogin.status).toBe(403);
    expect((await noOriginLogin.json()).code).toBe("FORBIDDEN");

    // Evil Origin on login
    const evilOriginLogin = await loginHandler(
      new Request(`${APP_ORIGIN}/api/auth/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://attacker.example",
        },
        body: JSON.stringify({
          email: "owner-a@demo.carilaba.local",
          password: "ValidPass!2026",
        }),
      }),
    );
    expect(evilOriginLogin.status).toBe(403);

    const loginA = await loginAs("owner-a@demo.carilaba.local", "ValidPass!2026");
    const loginB = await loginAs("owner-b@demo.carilaba.local", "ValidPass!2026");
    const cookieA = extractCookiePair(loginA.setCookie);

    // Logout without CSRF token -> 403
    const missingCsrf = await logoutHandler(
      new Request(`${APP_ORIGIN}/api/auth/logout`, {
        method: "POST",
        headers: {
          Origin: APP_ORIGIN,
          Cookie: cookieA,
        },
      }),
    );
    expect(missingCsrf.status).toBe(403);
    expect((await missingCsrf.json()).code).toBe("FORBIDDEN");

    // Logout with User B's CSRF token on User A's cookie -> 403
    const crossSessionCsrf = await logoutHandler(
      new Request(`${APP_ORIGIN}/api/auth/logout`, {
        method: "POST",
        headers: {
          Origin: APP_ORIGIN,
          Cookie: cookieA,
          "X-CSRF-Token": loginB.body.csrf.token,
        },
      }),
    );
    expect(crossSessionCsrf.status).toBe(403);

    // Logout with evil Origin even with valid CSRF -> 403
    const evilOriginLogout = await logoutHandler(
      new Request(`${APP_ORIGIN}/api/auth/logout`, {
        method: "POST",
        headers: {
          Origin: "https://evil.example",
          Cookie: cookieA,
          "X-CSRF-Token": loginA.body.csrf.token,
        },
      }),
    );
    expect(evilOriginLogout.status).toBe(403);

    // Session A must remain intact because all forged logouts were rejected.
    const stillAlive = await meHandler(
      new Request(`${APP_ORIGIN}/api/me`, {
        method: "GET",
        headers: { Cookie: cookieA },
      }),
    );
    expect(stillAlive.status).toBe(200);
  });

  it("enforces persistent 5-failure / 15-minute lockout and prevents email enumeration", async () => {
    const existingEmail = "owner-a@demo.carilaba.local";
    const missingEmail = "nonexistent@demo.carilaba.local";

    let lastExistingBody: unknown;
    let lastMissingBody: unknown;

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const resExisting = await loginHandler(
        new Request(`${APP_ORIGIN}/api/auth/login`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: APP_ORIGIN,
            // Spoofed forwarding header must not bypass rate limiting when trustProxy=false.
            "X-Forwarded-For": `203.0.113.${attempt}`,
          },
          body: JSON.stringify({ email: existingEmail, password: "WrongPassword!" }),
        }),
      );
      expect(resExisting.status).toBe(401);
      lastExistingBody = await resExisting.json();

      const resMissing = await loginHandler(
        new Request(`${APP_ORIGIN}/api/auth/login`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: APP_ORIGIN,
            "X-Forwarded-For": `198.51.100.${attempt}`,
          },
          body: JSON.stringify({ email: missingEmail, password: "WrongPassword!" }),
        }),
      );
      expect(resMissing.status).toBe(401);
      lastMissingBody = await resMissing.json();
    }

    // Identical error payload for existing vs non-existent email (anti-enumeration).
    expect(lastExistingBody).toEqual(lastMissingBody);

    // 6th attempt must be rate-limited (429) for BOTH existing (even with valid password!) and missing emails.
    const lockedExisting = await loginAs(existingEmail, "ValidPass!2026");
    const lockedMissing = await loginAs(missingEmail, "ValidPass!2026");

    expect(lockedExisting.response.status).toBe(429);
    expect(lockedMissing.response.status).toBe(429);
    expect(lockedExisting.body.code).toBe("RATE_LIMITED");
    expect(lockedMissing.body.code).toBe("RATE_LIMITED");
    expect(lockedExisting.body.message).toBe(lockedMissing.body.message);
    expect(Number(lockedExisting.response.headers.get("retry-after"))).toBeGreaterThan(0);

    // Rate-limit keys stored in DB must be hashed (never plaintext email).
    for (const key of repo.rateLimits.keys()) {
      expect(key).not.toContain(existingEmail);
      expect(key).not.toContain(missingEmail);
    }

    // After 15-minute lockout expires, valid login succeeds and resets rate limit.
    currentNowMs += LOGIN_LOCKOUT_MS + 1000;
    const recovered = await loginAs(existingEmail, "ValidPass!2026");
    expect(recovered.response.status).toBe(200);
  });

  it("rejects manipulated workspaceId/userId/ownerId/role in login body and ignores query tampering on GET /api/me", async () => {
    const tamperedBodyLogin = await loginHandler(
      new Request(`${APP_ORIGIN}/api/auth/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: APP_ORIGIN,
        },
        body: JSON.stringify({
          email: "owner-a@demo.carilaba.local",
          password: "ValidPass!2026",
          workspaceId: workspaceBId,
          userId: userBId,
          ownerId: userBId,
          role: "OWNER",
        }),
      }),
    );

    expect(tamperedBodyLogin.status).toBe(400);
    const errBody = await tamperedBodyLogin.json();
    expect(errBody.code).toBe("VALIDATION_ERROR");

    const loginA = await loginAs("owner-a@demo.carilaba.local", "ValidPass!2026");
    const cookieA = extractCookiePair(loginA.setCookie);

    const queryTamperedMe = await meHandler(
      new Request(
        `${APP_ORIGIN}/api/me?workspaceId=${workspaceBId}&userId=${userBId}&ownerId=${userBId}&role=ADMIN`,
        {
          method: "GET",
          headers: { Cookie: cookieA },
        },
      ),
    );

    expect(queryTamperedMe.status).toBe(200);
    const meBody = await queryTamperedMe.json();
    expect(meBody.user.id).toBe(userAId);
    expect(meBody.workspace.id).toBe(workspaceAId);
    expect(meBody.membership.role).toBe("OWNER");
  });

  it("prevents IDOR and cross-workspace access with 404 NOT_FOUND (C06) and handles forbidden/disabled accounts", async () => {
    const loginA = await loginAs("owner-a@demo.carilaba.local", "ValidPass!2026");
    const rawTokenA = extractRawTokenFromCookie(extractCookiePair(loginA.setCookie));
    const resolvedA = await deps.authService.resolveSession(rawTokenA);

    // Own workspace lookup succeeds.
    const ownWorkspace = await deps.authService.getAuthorizedWorkspace(
      resolvedA.actor,
      workspaceAId,
    );
    expect(ownWorkspace.id).toBe(workspaceAId);

    // Foreign workspace lookup (IDOR / C06) throws 404 NOT_FOUND (anti-enumeration).
    try {
      await deps.authService.getAuthorizedWorkspace(resolvedA.actor, workspaceBId);
      expect.unreachable("Must reject cross-workspace access");
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).code).toBe("NOT_FOUND");
      expect((error as AppError).statusCode).toBe(404);
    }

    // Account with no active workspace membership receives 403 FORBIDDEN on login.
    const orphanLogin = await loginAs("orphan@demo.carilaba.local", "ValidPass!2026");
    expect(orphanLogin.response.status).toBe(403);
    expect(orphanLogin.body.code).toBe("FORBIDDEN");

    // Disabled user's existing session is immediately invalidated on next request.
    const userA = repo.users.get(userAId);
    expect(userA).toBeTruthy();
    if (userA) {
      repo.users.set(userAId, { ...userA, status: "DISABLED" });
    }
    const disabledRes = await meHandler(
      new Request(`${APP_ORIGIN}/api/me`, {
        method: "GET",
        headers: { Cookie: extractCookiePair(loginA.setCookie) },
      }),
    );
    expect(disabledRes.status).toBe(401);
  });

  it("revokes prior valid session on successful re-login while preserving it on failed re-login (Phase 8)", async () => {
    const first = await loginAs("owner-a@demo.carilaba.local", "ValidPass!2026");
    expect(first.response.status).toBe(200);
    const firstCookie = extractCookiePair(first.setCookie);

    // Failed login with existing valid cookie must NOT revoke the existing session.
    const failedRelogin = await loginHandler(
      new Request(`${APP_ORIGIN}/api/auth/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: APP_ORIGIN,
          Cookie: firstCookie,
        },
        body: JSON.stringify({
          email: "owner-a@demo.carilaba.local",
          password: "WrongPassword!999",
        }),
      }),
    );
    expect(failedRelogin.status).toBe(401);

    const meAfterFailedRelogin = await meHandler(
      new Request(`${APP_ORIGIN}/api/me`, {
        method: "GET",
        headers: { Cookie: firstCookie },
      }),
    );
    expect(meAfterFailedRelogin.status).toBe(200);

    // Valid re-login with existing cookie revokes the old session and keeps the new session active.
    const second = await loginHandler(
      new Request(`${APP_ORIGIN}/api/auth/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: APP_ORIGIN,
          Cookie: firstCookie,
        },
        body: JSON.stringify({
          email: "owner-a@demo.carilaba.local",
          password: "ValidPass!2026",
        }),
      }),
    );
    expect(second.status).toBe(200);
    const secondCookie = extractCookiePair(second.headers.get("set-cookie"));
    expect(secondCookie).not.toBe(firstCookie);

    const oldSessionMe = await meHandler(
      new Request(`${APP_ORIGIN}/api/me`, {
        method: "GET",
        headers: { Cookie: firstCookie },
      }),
    );
    expect(oldSessionMe.status).toBe(401);

    const newSessionMe = await meHandler(
      new Request(`${APP_ORIGIN}/api/me`, {
        method: "GET",
        headers: { Cookie: secondCookie },
      }),
    );
    expect(newSessionMe.status).toBe(200);
  });

  it("enforces fail-closed runtime config outside development/test across production, staging, preview, and unset NODE_ENV (Phase 2)", () => {
    const strongSecret = "a".repeat(48);

    // Local development and test allow fallbacks cleanly.
    for (const localEnv of ["development", "test"]) {
      const cfg = resolveAuthRuntimeConfig({ NODE_ENV: localEnv });
      expect(cfg.sessionSecret.length).toBeGreaterThanOrEqual(32);
      expect(cfg.allowedOrigins).toEqual(["http://localhost:3000"]);
      expect(cfg.secureCookie).toBe(false);
      expect(cfg.trustProxy).toBe(false);
      expect(cfg.trustedProxyHops).toBe(1);
    }

    // All non-local environments MUST fail closed on missing/placeholder secret or non-HTTPS/localhost origin.
    for (const nonLocalEnv of ["production", "staging", "preview", "", undefined]) {
      expect(() => resolveAuthRuntimeConfig({ NODE_ENV: nonLocalEnv })).toThrow(AppError);
      expect(() =>
        resolveAuthRuntimeConfig({
          NODE_ENV: nonLocalEnv,
          SESSION_SECRET: "replace-with-32-byte-random-hex",
          APP_ORIGIN: "https://app.carilaba.id",
        }),
      ).toThrow(AppError);
      expect(() =>
        resolveAuthRuntimeConfig({
          NODE_ENV: nonLocalEnv,
          SESSION_SECRET: "short-secret",
          APP_ORIGIN: "https://app.carilaba.id",
        }),
      ).toThrow(AppError);
      expect(() =>
        resolveAuthRuntimeConfig({
          NODE_ENV: nonLocalEnv,
          SESSION_SECRET: strongSecret,
          APP_ORIGIN: "http://app.carilaba.id",
        }),
      ).toThrow(AppError);
      expect(() =>
        resolveAuthRuntimeConfig({
          NODE_ENV: nonLocalEnv,
          SESSION_SECRET: strongSecret,
          APP_ORIGIN: "https://localhost:3000",
        }),
      ).toThrow(AppError);
      expect(() =>
        resolveAuthRuntimeConfig({
          NODE_ENV: nonLocalEnv,
          SESSION_SECRET: strongSecret,
          APP_ORIGIN: "https://[::1]:3000",
        }),
      ).toThrow(AppError);
      expect(() =>
        resolveAuthRuntimeConfig({
          NODE_ENV: nonLocalEnv,
          SESSION_SECRET: strongSecret,
          APP_ORIGIN: "https://0.0.0.0:3000",
        }),
      ).toThrow(AppError);
      expect(() =>
        resolveAuthRuntimeConfig({
          NODE_ENV: nonLocalEnv,
          SESSION_SECRET: strongSecret,
          APP_ORIGIN: "https://app.localhost:3000",
        }),
      ).toThrow(AppError);
      expect(() =>
        resolveAuthRuntimeConfig({
          NODE_ENV: nonLocalEnv,
          SESSION_SECRET: strongSecret,
          APP_ORIGIN: "https://app.carilaba.id",
          ALLOWED_ORIGINS: "http://insecure.carilaba.id",
        }),
      ).toThrow(AppError);

      // Valid HTTPS + strong secret passes with secureCookie=true.
      const valid = resolveAuthRuntimeConfig({
        NODE_ENV: nonLocalEnv,
        SESSION_SECRET: strongSecret,
        APP_ORIGIN: "https://app.carilaba.id",
        TRUST_PROXY: "true",
        TRUSTED_PROXY_HOPS: "2",
      });
      expect(valid.secureCookie).toBe(true);
      expect(valid.allowedOrigins).toEqual(["https://app.carilaba.id"]);
      expect(valid.trustProxy).toBe(true);
      expect(valid.trustedProxyHops).toBe(2);
    }

    // Invalid TRUSTED_PROXY_HOPS fails closed.
    expect(() =>
      resolveAuthRuntimeConfig({
        NODE_ENV: "development",
        TRUSTED_PROXY_HOPS: "0",
      }),
    ).toThrow(AppError);
    expect(() =>
      resolveAuthRuntimeConfig({
        NODE_ENV: "development",
        TRUSTED_PROXY_HOPS: "9",
      }),
    ).toThrow(AppError);
  });

  it("defends against proxy header spoofing, account lockout DoS, distributed attacks, and IP credential spraying (Phase 3)", async () => {
    // 1. Proxy extraction ignores spoofed leftmost X-Forwarded-For, gates Vercel edge header,
    //    and never falls back to X-Real-IP when X-Forwarded-For is present.
    const spoofedReq = new Request(`${APP_ORIGIN}/api/auth/login`, {
      method: "POST",
      headers: {
        "x-forwarded-for": "1.1.1.1, 2.2.2.2, 198.51.100.7",
        "x-real-ip": "198.51.100.8",
      },
    });
    expect(extractClientIpSignal(spoofedReq, false, 1, false)).toBe("direct");
    expect(extractClientIpSignal(spoofedReq, true, 1, false)).toBe("198.51.100.7");
    expect(extractClientIpSignal(spoofedReq, true, 2, false)).toBe("2.2.2.2");

    // Malformed X-Forwarded-For must NOT fall through to spoofable X-Real-IP.
    const malformedXffReq = new Request(`${APP_ORIGIN}/api/auth/login`, {
      method: "POST",
      headers: {
        "x-forwarded-for": "not-an-ip-value",
        "x-real-ip": "198.51.100.8",
      },
    });
    expect(extractClientIpSignal(malformedXffReq, true, 1, false)).toBe("unknown");

    // X-Vercel-Forwarded-For is ignored on non-Vercel proxies (trustVercelEdgeHeader=false),
    // and preferred ONLY when running behind Vercel Edge (trustVercelEdgeHeader=true).
    const vercelEdgeReq = new Request(`${APP_ORIGIN}/api/auth/login`, {
      method: "POST",
      headers: {
        "x-vercel-forwarded-for": "203.0.113.42",
        "x-forwarded-for": "1.1.1.1, 198.51.100.7",
      },
    });
    expect(extractClientIpSignal(vercelEdgeReq, true, 1, false)).toBe("198.51.100.7");
    expect(extractClientIpSignal(vercelEdgeReq, true, 1, true)).toBe("203.0.113.42");

    // 2. Enable trusted Vercel proxy mode to test per-(email, IP), distributed email-only,
    //    IP-only spray, and valid-login IP refund semantics.
    deps = {
      ...deps,
      config: {
        ...deps.config,
        trustProxy: true,
        trustedProxyHops: 1,
        trustVercelEdgeHeader: true,
      },
    };

    // Single attacker IP fails 5 times on owner-a -> attacker IP is locked (429),
    // but legitimate owner from a different IP is NOT DoS-locked and logs in cleanly (200)!
    for (let i = 0; i < 5; i += 1) {
      const res = await loginHandler(
        new Request(`${APP_ORIGIN}/api/auth/login`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: APP_ORIGIN,
            "x-forwarded-for": `10.0.0.${i}, 203.0.113.99`,
          },
          body: JSON.stringify({
            email: "owner-a@demo.carilaba.local",
            password: "WrongPassword!",
          }),
        }),
      );
      expect(res.status).toBe(401);
    }

    const attackerLocked = await loginHandler(
      new Request(`${APP_ORIGIN}/api/auth/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: APP_ORIGIN,
          "x-forwarded-for": "10.0.0.99, 203.0.113.99",
        },
        body: JSON.stringify({
          email: "owner-a@demo.carilaba.local",
          password: "ValidPass!2026",
        }),
      }),
    );
    expect(attackerLocked.status).toBe(429);

    const victimFromOwnIp = await loginHandler(
      new Request(`${APP_ORIGIN}/api/auth/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: APP_ORIGIN,
          "x-vercel-forwarded-for": "198.51.100.10",
        },
        body: JSON.stringify({
          email: "owner-a@demo.carilaba.local",
          password: "ValidPass!2026",
        }),
      }),
    );
    expect(victimFromOwnIp.status).toBe(200);

    // 3. Distributed botnet ceiling: 25 failed attempts across 25 distinct IPs locks email bucket.
    for (let i = 1; i <= LOGIN_EMAIL_ONLY_MAX_ATTEMPTS; i += 1) {
      const res = await loginHandler(
        new Request(`${APP_ORIGIN}/api/auth/login`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: APP_ORIGIN,
            "x-vercel-forwarded-for": `198.51.101.${i}`,
          },
          body: JSON.stringify({
            email: "owner-b@demo.carilaba.local",
            password: "WrongPassword!",
          }),
        }),
      );
      expect(res.status).toBe(401);
    }

    const distributedBlocked = await loginHandler(
      new Request(`${APP_ORIGIN}/api/auth/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: APP_ORIGIN,
          "x-vercel-forwarded-for": "198.51.101.200",
        },
        body: JSON.stringify({
          email: "owner-b@demo.carilaba.local",
          password: "ValidPass!2026",
        }),
      }),
    );
    expect(distributedBlocked.status).toBe(429);

    // 4. IP-only credential spray protection: 30 distinct accounts from 1 IP triggers IP lockout.
    const sprayerIp = "203.0.113.55";
    for (let i = 1; i <= LOGIN_IP_ONLY_MAX_ATTEMPTS; i += 1) {
      const res = await loginHandler(
        new Request(`${APP_ORIGIN}/api/auth/login`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: APP_ORIGIN,
            "x-vercel-forwarded-for": sprayerIp,
          },
          body: JSON.stringify({
            email: `spray-${i}@demo.carilaba.local`,
            password: "WrongPassword!",
          }),
        }),
      );
      expect(res.status).toBe(401);
    }

    const sprayBlocked = await loginHandler(
      new Request(`${APP_ORIGIN}/api/auth/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: APP_ORIGIN,
          "x-vercel-forwarded-for": sprayerIp,
        },
        body: JSON.stringify({
          email: "spray-31@demo.carilaba.local",
          password: "WrongPassword!",
        }),
      }),
    );
    expect(sprayBlocked.status).toBe(429);

    // 5. Valid logins from a shared office NAT IP refund their ip-bucket slot so legitimate users
    //    never self-DoS even across repeated logins.
    const officeNatIp = "198.51.100.250";
    for (let i = 0; i < 6; i += 1) {
      const validOfficeRes = await loginHandler(
        new Request(`${APP_ORIGIN}/api/auth/login`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: APP_ORIGIN,
            "x-vercel-forwarded-for": officeNatIp,
          },
          body: JSON.stringify({
            email: "owner-a@demo.carilaba.local",
            password: "ValidPass!2026",
          }),
        }),
      );
      expect(validOfficeRes.status).toBe(200);
    }
    const officeIpRecord = [...repo.rateLimits.values()].find((r) => r.failedCount === 0);
    expect(officeIpRecord).toBeDefined();
  }, 25_000);

  it("blocks concurrent brute-force bursts atomically without lost-updates (Phase 1)", async () => {
    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        loginHandler(
          new Request(`${APP_ORIGIN}/api/auth/login`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Origin: APP_ORIGIN,
            },
            body: JSON.stringify({
              email: "owner-a@demo.carilaba.local",
              password: "WrongPassword!",
            }),
          }),
        ),
      ),
    );

    const statusCounts = responses.reduce<Record<number, number>>((acc, res) => {
      acc[res.status] = (acc[res.status] ?? 0) + 1;
      return acc;
    }, {});

    expect(statusCounts[401]).toBe(5);
    expect(statusCounts[429]).toBe(5);
  }, 15_000);

  it("emits sanitized AUTH_LOCKOUT, RATE_LIMITED, AUTH_ORIGIN_REJECTED, and AUTH_CSRF_REJECTED telemetry (Phase 5)", async () => {
    const captured: { readonly line: string; readonly payload: SecurityLogEvent }[] = [];
    setSecurityLogObserver((line, payload) => {
      captured.push({ line, payload });
    });

    try {
      // 1. Origin rejection -> AUTH_ORIGIN_REJECTED
      const badOriginRes = await loginHandler(
        new Request(`${APP_ORIGIN}/api/auth/login`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: `${APP_ORIGIN}/forged-path`,
          },
          body: JSON.stringify({
            email: "owner-a@demo.carilaba.local",
            password: "ValidPass!2026",
          }),
        }),
      );
      expect(badOriginRes.status).toBe(403);

      // 2. Valid login then CSRF rejection -> AUTH_CSRF_REJECTED (and does NOT touch session!)
      const login = await loginAs("owner-a@demo.carilaba.local", "ValidPass!2026");
      const cookieA = extractCookiePair(login.setCookie);
      const rawTokenA = extractRawTokenFromCookie(cookieA);
      const initialLastSeenMs = [...repo.sessions.values()][0]!.lastSeenAt.getTime();

      currentNowMs += 10 * 60 * 1000;
      const badCsrfRes = await logoutHandler(
        new Request(`${APP_ORIGIN}/api/auth/logout`, {
          method: "POST",
          headers: {
            Origin: APP_ORIGIN,
            Cookie: cookieA,
            "X-CSRF-Token": "wrong-csrf-token-value",
          },
        }),
      );
      expect(badCsrfRes.status).toBe(403);
      expect([...repo.sessions.values()][0]!.lastSeenAt.getTime()).toBe(initialLastSeenMs);

      // 3. 5 failed logins -> AUTH_LOCKOUT; 6th attempt -> RATE_LIMITED
      for (let i = 0; i < 5; i += 1) {
        await loginAs("owner-b@demo.carilaba.local", "SuperSecretWrongPass!99");
      }
      const locked = await loginAs("owner-b@demo.carilaba.local", "SuperSecretWrongPass!99");
      expect(locked.response.status).toBe(429);

      const events = captured.map((entry) => entry.payload.event);
      expect(events).toContain("AUTH_ORIGIN_REJECTED");
      expect(events).toContain("AUTH_CSRF_REJECTED");
      expect(events).toContain("AUTH_LOCKOUT");
      expect(events).toContain("RATE_LIMITED");

      // Verify zero leakage of credentials, session tokens, CSRF tokens, or emails in any telemetry line.
      for (const { line } of captured) {
        expect(line).not.toContain("ValidPass!2026");
        expect(line).not.toContain("SuperSecretWrongPass!99");
        expect(line).not.toContain(rawTokenA);
        expect(line).not.toContain(login.body.csrf.token);
        expect(line).not.toContain("wrong-csrf-token-value");
        expect(line).not.toContain("owner-a@demo.carilaba.local");
        expect(line).not.toContain("owner-b@demo.carilaba.local");
      }
    } finally {
      setSecurityLogObserver(null);
    }
  });

  it("enforces exact application/json media type and streaming 16 KB body cutoff (Phase 7)", async () => {
    const schema = z.object({ message: z.string() }).strict();

    // Exact media-type check rejects spoofed substrings like text/plain; application/json.
    for (const badContentType of [
      "text/plain",
      "text/plain; charset=utf-8; application/json",
      "application/json-patch+json",
      "",
    ]) {
      await expect(
        parseStrictJsonBody(
          new Request(`${APP_ORIGIN}/api/test`, {
            method: "POST",
            headers: badContentType ? { "Content-Type": badContentType } : {},
            body: JSON.stringify({ message: "ok" }),
          }),
          schema,
        ),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR", statusCode: 400 });
    }

    // Valid application/json with charset parameter passes cleanly.
    const validParsed = await parseStrictJsonBody(
      new Request(`${APP_ORIGIN}/api/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ message: "hello" }),
      }),
      schema,
    );
    expect(validParsed).toEqual({ message: "hello" });

    // Declared Content-Length > 16 KB is rejected immediately.
    await expect(
      parseStrictJsonBody(
        new Request(`${APP_ORIGIN}/api/test`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(20 * 1024),
          },
          body: JSON.stringify({ message: "x".repeat(17 * 1024) }),
        }),
        schema,
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR", statusCode: 400 });

    // Chunked stream without Content-Length stops reading as soon as 16 KB is exceeded.
    let chunksProduced = 0;
    const oversizedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksProduced += 1;
        if (chunksProduced > 16) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(4096).fill(0x61)); // 4 KB per chunk (up to 64 KB)
      },
    });

    const streamRequest = new Request(`${APP_ORIGIN}/api/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: oversizedStream,
      duplex: "half",
    } as RequestInit);

    await expect(parseStrictJsonBody(streamRequest, schema)).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      statusCode: 400,
    });
    // Must abort early (~5 chunks = 20 KB), never buffering all 16 chunks (64 KB).
    expect(chunksProduced).toBeLessThan(10);
  });
});
