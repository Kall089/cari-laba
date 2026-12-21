import { createPrismaClient, PrismaAuthRepository } from "@carilaba/db";
import { AppError } from "@carilaba/domain";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createLoginPostHandler } from "@/app/api/auth/login/handler";
import { createLogoutPostHandler } from "@/app/api/auth/logout/handler";
import { createMeGetHandler } from "@/app/api/me/handler";
import type { AuthRequestDependencies } from "@/lib/auth/actor-resolver";
import { AuthService, SESSION_ABSOLUTE_TTL_MS } from "@/lib/auth/auth-service";
import { SESSION_COOKIE_NAME } from "@/lib/auth/session-cookie";
import { hashPassword } from "@/lib/security/password";
import { LOGIN_LOCKOUT_MS } from "@/lib/security/rate-limit";
import { generateOpaqueToken, hashToken } from "@/lib/security/tokens";

import { seedDemoAuthWorkspaces } from "../../packages/db/src/seeds/demo-auth";

const RUN_PG_TESTS = process.env.RUN_PG_INTEGRATION_TESTS === "true";
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? "";

function assertSafeTestDatabaseUrl(url: string): void {
  if (!url.includes("carilaba_test")) {
    throw new Error(
      "Refusing to run destructive live PostgreSQL integration tests unless TEST_DATABASE_URL targets carilaba_test.",
    );
  }
}

const describePg = RUN_PG_TESTS ? describe : describe.skip;

describePg("CORE-01 Live PostgreSQL Integration Tests (carilaba_test)", () => {
  const APP_ORIGIN = "http://localhost:3000";
  const TEST_SECRET = "live-pg-integration-test-secret-with-at-least-32-chars";

  let prisma: ReturnType<typeof createPrismaClient>;
  let repo: PrismaAuthRepository;
  let currentNowMs: number;
  let deps: AuthRequestDependencies;

  beforeAll(() => {
    assertSafeTestDatabaseUrl(TEST_DATABASE_URL);
    prisma = createPrismaClient(TEST_DATABASE_URL);
    repo = new PrismaAuthRepository(prisma);
  });

  beforeEach(async () => {
    currentNowMs = Date.parse("2026-12-20T09:00:00.000Z");
    deps = {
      authService: new AuthService({
        repository: repo,
        sessionSecret: TEST_SECRET,
        now: () => new Date(currentNowMs),
      }),
      config: {
        sessionSecret: TEST_SECRET,
        allowedOrigins: [APP_ORIGIN],
        secureCookie: false,
        trustProxy: false,
        trustedProxyHops: 1,
        trustVercelEdgeHeader: false,
      },
    };

    // Clean ONLY carilaba_test in FK-safe order (ON DELETE RESTRICT).
    await prisma.session.deleteMany();
    await prisma.loginRateLimit.deleteMany();
    await prisma.workspaceMember.deleteMany();
    await prisma.workspace.deleteMany();
    await prisma.user.deleteMany();
  });

  afterAll(async () => {
    if (prisma) {
      await prisma.$disconnect();
    }
  });

  async function createFixtureUserAndWorkspace(email: string, workspaceName: string) {
    const passwordHash = await hashPassword("PgTestPass!2026");
    return prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          email,
          emailNormalized: email.toLowerCase(),
          passwordHash,
          status: "ACTIVE",
        },
      });
      const workspace = await tx.workspace.create({
        data: {
          name: workspaceName,
          isDemo: true,
          resetEpoch: 0n,
          resetState: "ACTIVE",
        },
      });
      await tx.workspaceMember.create({
        data: {
          workspaceId: workspace.id,
          userId: user.id,
          role: "OWNER",
        },
      });
      return { user, workspace };
    });
  }

  it("persists opaque sessions in PostgreSQL, resolves GET /api/me, touches idle expiry, and revokes on logout", async () => {
    const { user, workspace } = await createFixtureUserAndWorkspace(
      "pg-owner-a@test.local",
      "PG Alpha",
    );

    const loginHandler = createLoginPostHandler(() => deps);
    const meHandler = createMeGetHandler(() => deps);
    const logoutHandler = createLogoutPostHandler(() => deps);

    const loginRes = await loginHandler(
      new Request(`${APP_ORIGIN}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: APP_ORIGIN },
        body: JSON.stringify({ email: user.email, password: "PgTestPass!2026" }),
      }),
    );
    expect(loginRes.status).toBe(200);
    const loginBody = await loginRes.json();
    const setCookie = loginRes.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain(`Max-Age=${Math.floor(SESSION_ABSOLUTE_TTL_MS / 1000)}`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    const cookiePair = setCookie.split(";")[0] ?? "";
    const rawToken = cookiePair.replace(`${SESSION_COOKIE_NAME}=`, "");

    // Verify DB row stores ONLY hashes, not raw tokens.
    const dbSessions = await prisma.session.findMany({ where: { workspaceId: workspace.id } });
    expect(dbSessions).toHaveLength(1);
    expect(dbSessions[0]?.tokenHash).toBe(hashToken(rawToken));
    expect(dbSessions[0]?.tokenHash).not.toBe(rawToken);
    expect(dbSessions[0]?.csrfTokenHash).toBe(hashToken(loginBody.csrf.token));
    expect(dbSessions[0]?.revokedAt).toBeNull();

    // Advance 5 days and call GET /api/me -> sliding idle expiry extended in PostgreSQL.
    currentNowMs += 5 * 24 * 60 * 60 * 1000;
    const meResDay5 = await meHandler(
      new Request(`${APP_ORIGIN}/api/me`, {
        method: "GET",
        headers: { Cookie: cookiePair },
      }),
    );
    expect(meResDay5.status).toBe(200);
    const touchedRow = await prisma.session.findUniqueOrThrow({
      where: { id: dbSessions[0]!.id },
    });
    expect(touchedRow.lastSeenAt.getTime()).toBe(currentNowMs);

    // Advance another 4 days (day 9 > 7 days since login) -> still active in PostgreSQL & within 30d cookie Max-Age.
    currentNowMs += 4 * 24 * 60 * 60 * 1000;
    const meResDay9 = await meHandler(
      new Request(`${APP_ORIGIN}/api/me`, {
        method: "GET",
        headers: { Cookie: cookiePair },
      }),
    );
    expect(meResDay9.status).toBe(200);

    // Logout with valid Origin + CSRF revokes session in PostgreSQL and clears cookie with Max-Age=0.
    const logoutRes = await logoutHandler(
      new Request(`${APP_ORIGIN}/api/auth/logout`, {
        method: "POST",
        headers: {
          Origin: APP_ORIGIN,
          Cookie: cookiePair,
          "X-CSRF-Token": loginBody.csrf.token,
        },
      }),
    );
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.headers.get("set-cookie")).toContain("Max-Age=0");

    const revokedRow = await prisma.session.findUniqueOrThrow({
      where: { id: dbSessions[0]!.id },
    });
    expect(revokedRow.revokedAt).not.toBeNull();

    const meAfterLogout = await meHandler(
      new Request(`${APP_ORIGIN}/api/me`, {
        method: "GET",
        headers: { Cookie: cookiePair },
      }),
    );
    expect(meAfterLogout.status).toBe(401);
  });

  it("persists login rate limiting in PostgreSQL across fresh AuthService instances", async () => {
    const { user } = await createFixtureUserAndWorkspace("pg-lockout@test.local", "PG Lockout");

    for (let i = 0; i < 5; i += 1) {
      const freshService = new AuthService({
        repository: repo,
        sessionSecret: TEST_SECRET,
        now: () => new Date(currentNowMs),
      });

      await expect(
        freshService.login({
          email: user.email,
          password: "WrongPassword!999",
          ipSignal: "direct",
          requestId: `req-fail-${i}`,
        }),
      ).rejects.toMatchObject({ code: "UNAUTHENTICATED", statusCode: 401 });
    }

    // When ipSignal="direct" (TRUST_PROXY=false), only email_ip and email buckets are persisted
    // (no global ip="direct" bucket that could DoS unrelated users).
    const rateRows = await prisma.loginRateLimit.findMany();
    expect(rateRows).toHaveLength(2);
    const lockedRows = rateRows.filter((row) => row.lockedUntil !== null);
    expect(lockedRows).toHaveLength(1);
    for (const row of rateRows) {
      expect(row.failedCount).toBe(5);
      expect(row.rateKey).not.toContain(user.email);
    }

    // Fresh service instance must reject 6th attempt (even with valid password) with 429.
    const lockedService = new AuthService({
      repository: repo,
      sessionSecret: TEST_SECRET,
      now: () => new Date(currentNowMs),
    });
    await expect(
      lockedService.login({
        email: user.email,
        password: "PgTestPass!2026",
        ipSignal: "direct",
        requestId: "req-locked-6",
      }),
    ).rejects.toMatchObject({ code: "RATE_LIMITED", statusCode: 429 });

    // After 15m lockout window expires, valid login succeeds and clears PostgreSQL account buckets.
    currentNowMs += LOGIN_LOCKOUT_MS + 1000;
    const recovered = await lockedService.login({
      email: user.email,
      password: "PgTestPass!2026",
      ipSignal: "direct",
      requestId: "req-recovered",
    });
    expect(recovered.actor.userId).toBe(user.id);
    expect(await prisma.loginRateLimit.count()).toBe(0);
  });

  it("enforces atomic PostgreSQL login rate limiting under 12-way concurrency with zero lost-updates (Phase 1)", async () => {
    const { user } = await createFixtureUserAndWorkspace(
      "pg-concurrent@test.local",
      "PG Concurrent",
    );

    const results = await Promise.allSettled(
      Array.from({ length: 12 }, (_, idx) => {
        const instance = new AuthService({
          repository: repo,
          sessionSecret: TEST_SECRET,
          now: () => new Date(currentNowMs),
        });
        return instance.login({
          email: user.email,
          password: "WrongPassword!Concurrent",
          ipSignal: "198.51.100.77",
          requestId: `req-conc-${idx}`,
        });
      }),
    );

    const unauthenticated = results.filter(
      (r) =>
        r.status === "rejected" &&
        r.reason instanceof AppError &&
        r.reason.code === "UNAUTHENTICATED",
    );
    const rateLimited = results.filter(
      (r) =>
        r.status === "rejected" && r.reason instanceof AppError && r.reason.code === "RATE_LIMITED",
    );

    // Strictly 5 attempts pass the atomic gate; all remaining 7 are blocked with 429.
    expect(unauthenticated).toHaveLength(5);
    expect(rateLimited).toHaveLength(7);

    // Verify PostgreSQL persisted exact failed_count=5 with ZERO lost-updates.
    const rows = await prisma.loginRateLimit.findMany();
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.failedCount).toBe(5);
    }
    expect(rows.filter((row) => row.lockedUntil !== null)).toHaveLength(1);

    // Recovery after 15-minute lockout succeeds cleanly and refunds the ip bucket back to 0.
    currentNowMs += LOGIN_LOCKOUT_MS + 1000;
    const recovered = await deps.authService.login({
      email: user.email,
      password: "PgTestPass!2026",
      ipSignal: "198.51.100.77",
      requestId: "req-conc-recover",
    });
    expect(recovered.actor.userId).toBe(user.id);
    const remainingAfterRecover = await prisma.loginRateLimit.findMany();
    expect(remainingAfterRecover).toHaveLength(1);
    expect(remainingAfterRecover[0]?.failedCount).toBe(0);
    expect(remainingAfterRecover[0]?.lockedUntil).toBeNull();
  }, 20_000);

  it("revokes previous PostgreSQL session on valid re-login and preserves it on failed re-login (Phase 8)", async () => {
    const { user } = await createFixtureUserAndWorkspace("pg-relogin@test.local", "PG Relogin");
    const loginHandler = createLoginPostHandler(() => deps);
    const meHandler = createMeGetHandler(() => deps);

    const firstRes = await loginHandler(
      new Request(`${APP_ORIGIN}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: APP_ORIGIN },
        body: JSON.stringify({ email: user.email, password: "PgTestPass!2026" }),
      }),
    );
    expect(firstRes.status).toBe(200);
    const firstCookie = (firstRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const firstTokenHash = hashToken(firstCookie.replace(`${SESSION_COOKIE_NAME}=`, ""));

    // Failed re-login with firstCookie must leave first session active in PostgreSQL.
    const failedRes = await loginHandler(
      new Request(`${APP_ORIGIN}/api/auth/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: APP_ORIGIN,
          Cookie: firstCookie,
        },
        body: JSON.stringify({ email: user.email, password: "WrongPassword!999" }),
      }),
    );
    expect(failedRes.status).toBe(401);
    const firstAfterFailure = await prisma.session.findUniqueOrThrow({
      where: { tokenHash: firstTokenHash },
    });
    expect(firstAfterFailure.revokedAt).toBeNull();

    // Valid re-login with firstCookie revokes first session in PostgreSQL and activates second session.
    const secondRes = await loginHandler(
      new Request(`${APP_ORIGIN}/api/auth/login`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: APP_ORIGIN,
          Cookie: firstCookie,
        },
        body: JSON.stringify({ email: user.email, password: "PgTestPass!2026" }),
      }),
    );
    expect(secondRes.status).toBe(200);
    const secondCookie = (secondRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";

    const firstAfterRelogin = await prisma.session.findUniqueOrThrow({
      where: { tokenHash: firstTokenHash },
    });
    expect(firstAfterRelogin.revokedAt).not.toBeNull();

    const oldMe = await meHandler(
      new Request(`${APP_ORIGIN}/api/me`, {
        method: "GET",
        headers: { Cookie: firstCookie },
      }),
    );
    expect(oldMe.status).toBe(401);

    const newMe = await meHandler(
      new Request(`${APP_ORIGIN}/api/me`, {
        method: "GET",
        headers: { Cookie: secondCookie },
      }),
    );
    expect(newMe.status).toBe(200);
  });

  it("enforces composite membership FK, ON DELETE RESTRICT, and cross-workspace 404 in PostgreSQL", async () => {
    const a = await createFixtureUserAndWorkspace("pg-tenant-a@test.local", "PG Tenant A");
    const b = await createFixtureUserAndWorkspace("pg-tenant-b@test.local", "PG Tenant B");

    // 1. Composite FK violation: User A cannot have a session in Workspace B.
    const now = new Date(currentNowMs);
    await expect(
      repo.createSession({
        workspaceId: b.workspace.id,
        userId: a.user.id,
        tokenHash: hashToken(generateOpaqueToken()),
        csrfTokenHash: hashToken(generateOpaqueToken()),
        idleExpiresAt: new Date(now.getTime() + 60_000),
        expiresAt: new Date(now.getTime() + 120_000),
        lastSeenAt: now,
      }),
    ).rejects.toThrow();

    // 2. ON DELETE RESTRICT: deleting a workspace with active membership fails.
    await expect(prisma.workspace.delete({ where: { id: a.workspace.id } })).rejects.toThrow();

    // 3. Cross-workspace access via AuthService + PrismaAuthRepository returns 404 NOT_FOUND.
    const loginA = await deps.authService.login({
      email: a.user.email,
      password: "PgTestPass!2026",
      ipSignal: "direct",
      requestId: "req-tenant-a",
    });

    const own = await deps.authService.getAuthorizedWorkspace(loginA.actor, a.workspace.id);
    expect(own.id).toBe(a.workspace.id);

    try {
      await deps.authService.getAuthorizedWorkspace(loginA.actor, b.workspace.id);
      expect.unreachable("Foreign workspace must be rejected with 404");
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).code).toBe("NOT_FOUND");
      expect((error as AppError).statusCode).toBe(404);
    }
  });

  it("enforces PostgreSQL CHECK and UNIQUE constraints directly at the database layer", async () => {
    const a = await createFixtureUserAndWorkspace("pg-checks@test.local", "PG Checks");

    // Negative reset_epoch violates chk_workspaces_reset_epoch_non_negative.
    await expect(
      prisma.$executeRaw`UPDATE "workspaces" SET "reset_epoch" = -1 WHERE "id" = ${a.workspace.id}::uuid`,
    ).rejects.toThrow();

    // idle_expires_at > expires_at violates chk_sessions_idle_le_absolute.
    const now = new Date(currentNowMs);
    await expect(
      repo.createSession({
        workspaceId: a.workspace.id,
        userId: a.user.id,
        tokenHash: hashToken(generateOpaqueToken()),
        csrfTokenHash: hashToken(generateOpaqueToken()),
        idleExpiresAt: new Date(now.getTime() + 120_000),
        expiresAt: new Date(now.getTime() + 60_000),
        lastSeenAt: now,
      }),
    ).rejects.toThrow();

    // Negative failed_count violates chk_login_rate_limits_failed_non_negative.
    await expect(
      prisma.$executeRaw`INSERT INTO "login_rate_limits" ("rate_key", "failed_count", "window_started_at") VALUES ('bad-key', -1, NOW())`,
    ).rejects.toThrow();

    // gemini_consent_revoked_at < gemini_consent_at violates chk_workspace_members_consent_order.
    await expect(
      prisma.$executeRaw`UPDATE "workspace_members" SET "gemini_consent_at" = '2026-12-20T10:00:00Z'::timestamptz, "gemini_consent_revoked_at" = '2026-12-20T09:00:00Z'::timestamptz WHERE "workspace_id" = ${a.workspace.id}::uuid AND "user_id" = ${a.user.id}::uuid`,
    ).rejects.toThrow();

    // User with neither password_hash nor external provider violates chk_users_auth_mechanism.
    await expect(
      prisma.$executeRaw`INSERT INTO "users" ("email", "email_normalized") VALUES ('noauth@test.local', 'noauth@test.local')`,
    ).rejects.toThrow();

    // Duplicate email_normalized violates unique index.
    await expect(
      prisma.user.create({
        data: {
          email: "PG-CHECKS@test.local",
          emailNormalized: "pg-checks@test.local",
          passwordHash: await hashPassword("AnotherPass!2026"),
        },
      }),
    ).rejects.toThrow();
  });

  it("proves seedDemoAuthWorkspaces idempotency against real PostgreSQL", async () => {
    const previousUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = TEST_DATABASE_URL;

    try {
      await seedDemoAuthWorkspaces();
      const firstUsers = await prisma.user.findMany({ orderBy: { emailNormalized: "asc" } });
      const firstWorkspaces = await prisma.workspace.findMany({ orderBy: { name: "asc" } });
      const firstMembers = await prisma.workspaceMember.findMany();

      expect(firstUsers).toHaveLength(2);
      expect(firstWorkspaces).toHaveLength(2);
      expect(firstMembers).toHaveLength(2);

      // Run seed a second time -> identical counts and identical IDs.
      await seedDemoAuthWorkspaces();
      const secondUsers = await prisma.user.findMany({ orderBy: { emailNormalized: "asc" } });
      const secondWorkspaces = await prisma.workspace.findMany({ orderBy: { name: "asc" } });
      const secondMembers = await prisma.workspaceMember.findMany();

      expect(secondUsers.map((u) => u.id)).toEqual(firstUsers.map((u) => u.id));
      expect(secondWorkspaces.map((w) => w.id)).toEqual(firstWorkspaces.map((w) => w.id));
      expect(secondMembers).toHaveLength(2);
    } finally {
      if (previousUrl === undefined) {
        delete process.env.DATABASE_URL;
      } else {
        process.env.DATABASE_URL = previousUrl;
      }
    }
  });
});
