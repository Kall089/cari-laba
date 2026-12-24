import {
  AppError,
  demoResetAcceptedResponseSchema,
  demoResetStatusResponseSchema,
  type ActorContext,
  type DemoResetPersistencePort,
  type DemoResetRecord,
} from "@carilaba/domain";
import { describe, expect, it, vi } from "vitest";

import { createDemoResetStatusGetHandler } from "@/app/api/demo/reset/[resetId]/handler";
import { createDemoResetPostHandler } from "@/app/api/demo/reset/handler";
import type { AuthRequestDependencies } from "@/lib/auth/actor-resolver";
import { SESSION_COOKIE_NAME } from "@/lib/auth/session-cookie";
import { DemoResetService } from "@/lib/demo-reset/demo-reset-service";
import type { DemoResetRouteDependencies } from "@/lib/demo-reset/dependencies";
import { setSecurityLogObserver } from "@/lib/security/logger";
import { hashToken } from "@/lib/security/tokens";

const ORIGIN = "http://localhost:3000";
const EVIL_ORIGIN = "https://evil.example.com";
const WS_A = "11111111-1111-4111-8111-111111111111";
const WS_B = "22222222-2222-4222-8222-222222222222";
const USER_A = "33333333-3333-4333-8333-333333333333";
const USER_B = "44444444-4444-4444-8444-444444444444";
const RESET_A = "55555555-5555-4555-8555-555555555555";
const RESET_OTHER = "66666666-6666-4666-8666-666666666666";
const TOKEN_A = "a".repeat(64);
const TOKEN_B_NONDEMO = "b".repeat(64);
const CSRF_A = "c".repeat(64);
const CSRF_B = "d".repeat(64);

const ACTOR_A: ActorContext = {
  userId: USER_A,
  userEmail: "private.owner.a@example.com",
  workspaceId: WS_A,
  workspaceName: "Demo Workspace A",
  isDemoWorkspace: true,
  resetEpoch: 0n,
  resetState: "ACTIVE",
  sessionId: "99999999-9999-4999-8999-999999999999",
  role: "OWNER",
  geminiConsentAt: null,
  geminiConsentRevokedAt: null,
  geminiConsentPolicyVersion: null,
};

const ACTOR_B_NONDEMO: ActorContext = {
  ...ACTOR_A,
  userId: USER_B,
  userEmail: "private.owner.b@example.com",
  workspaceId: WS_B,
  workspaceName: "Production Workspace B",
  isDemoWorkspace: false,
  sessionId: "88888888-8888-4888-8888-888888888888",
};

function makeAuthDeps(): AuthRequestDependencies {
  const now = new Date("2026-12-24T05:00:00.000Z");
  return {
    authService: {
      resolveSession: vi.fn(async (rawToken: string | null) => {
        if (rawToken === TOKEN_A) {
          return {
            actor: ACTOR_A,
            csrfToken: CSRF_A,
            session: {
              id: ACTOR_A.sessionId,
              workspaceId: ACTOR_A.workspaceId,
              userId: ACTOR_A.userId,
              tokenHash: hashToken(rawToken),
              csrfTokenHash: hashToken(CSRF_A),
              idleExpiresAt: new Date(now.getTime() + 7 * 86_400_000),
              expiresAt: new Date(now.getTime() + 30 * 86_400_000),
              revokedAt: null,
              lastSeenAt: now,
              createdAt: now,
            },
          };
        }
        if (rawToken === TOKEN_B_NONDEMO) {
          return {
            actor: ACTOR_B_NONDEMO,
            csrfToken: CSRF_B,
            session: {
              id: ACTOR_B_NONDEMO.sessionId,
              workspaceId: ACTOR_B_NONDEMO.workspaceId,
              userId: ACTOR_B_NONDEMO.userId,
              tokenHash: hashToken(rawToken),
              csrfTokenHash: hashToken(CSRF_B),
              idleExpiresAt: new Date(now.getTime() + 7 * 86_400_000),
              expiresAt: new Date(now.getTime() + 30 * 86_400_000),
              revokedAt: null,
              lastSeenAt: now,
              createdAt: now,
            },
          };
        }
        throw new AppError({ code: "UNAUTHENTICATED", message: "Sesi tidak valid." });
      }),
      touchSessionIfDue: vi.fn().mockResolvedValue(undefined),
    } as unknown as AuthRequestDependencies["authService"],
    config: {
      sessionSecret: "test-session-secret-32-chars-minimum!!",
      allowedOrigins: [ORIGIN],
      secureCookie: false,
      trustProxy: false,
      trustedProxyHops: 0,
      trustVercelEdgeHeader: false,
    },
  };
}

function makeDemoResetRecord(overrides: Partial<DemoResetRecord> = {}): DemoResetRecord {
  const now = new Date("2026-12-24T05:00:00.000Z");
  return {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    workspaceId: WS_A,
    resetId: RESET_A,
    requestedBy: USER_A,
    correlationId: "req-1",
    previousEpoch: 0n,
    targetEpoch: 1n,
    status: "RESETTING",
    applicationState: "COMPLETED",
    simulatorAState: "PENDING",
    simulatorBState: "PENDING",
    simulatorAAck: null,
    simulatorBAck: null,
    verificationSummary: null,
    leaseToken: null,
    leaseUntil: null,
    deadlineAt: new Date(now.getTime() + 120_000),
    errorCode: null,
    errorMessageSafe: null,
    startedAt: now,
    completedAt: null,
    failedAt: null,
    updatedAt: now,
    ...overrides,
  };
}

function makeRepo(overrides: Partial<DemoResetPersistencePort> = {}): DemoResetPersistencePort {
  const record = makeDemoResetRecord();
  return {
    getResetStatus: vi.fn(async () => null),
    consumeResetRateLimit: vi.fn(async () => ({
      allowed: true,
      count: 1,
      limit: 5,
      retryAfterSeconds: 0,
    })),
    initiateOrResumeReset: vi.fn(async () => ({
      record,
      wasCreated: true,
      resumed: false,
    })),
    ...overrides,
  };
}

function makeDeps(repo: DemoResetPersistencePort): DemoResetRouteDependencies {
  return {
    auth: makeAuthDeps(),
    demoResetService: new DemoResetService({
      demoResetRepo: repo,
      now: () => new Date("2026-12-24T05:00:00.000Z"),
    }),
  };
}

describe("CORE-14 Demo Reset API Security & Contract Guardrails", () => {
  it("rejects unauthenticated requests on POST /api/demo/reset and GET /api/demo/reset/:resetId with 401", async () => {
    const repo = makeRepo();
    const deps = makeDeps(repo);
    const postHandler = createDemoResetPostHandler(() => deps);
    const getHandler = createDemoResetStatusGetHandler(() => deps);

    const postRes = await postHandler(
      new Request(`${ORIGIN}/api/demo/reset`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({ confirm: true, resetId: RESET_A }),
      }),
    );
    expect(postRes.status).toBe(401);
    expect(postRes.headers.get("cache-control")).toBe("no-store");

    const getRes = await getHandler(new Request(`${ORIGIN}/api/demo/reset/${RESET_A}`), {
      params: Promise.resolve({ resetId: RESET_A }),
    });
    expect(getRes.status).toBe(401);
    expect(getRes.headers.get("cache-control")).toBe("no-store");
    expect(repo.initiateOrResumeReset).not.toHaveBeenCalled();
  });

  it("enforces Origin allowlist and synchronizer X-CSRF-Token on POST /api/demo/reset (403)", async () => {
    const repo = makeRepo();
    const deps = makeDeps(repo);
    const postHandler = createDemoResetPostHandler(() => deps);

    const badOriginRes = await postHandler(
      new Request(`${ORIGIN}/api/demo/reset`, {
        method: "POST",
        headers: {
          origin: EVIL_ORIGIN,
          cookie: `${SESSION_COOKIE_NAME}=${TOKEN_A}`,
          "x-csrf-token": CSRF_A,
          "content-type": "application/json",
        },
        body: JSON.stringify({ confirm: true, resetId: RESET_A }),
      }),
    );
    expect(badOriginRes.status).toBe(403);

    const badCsrfRes = await postHandler(
      new Request(`${ORIGIN}/api/demo/reset`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          cookie: `${SESSION_COOKIE_NAME}=${TOKEN_A}`,
          "x-csrf-token": "wrong-csrf",
          "content-type": "application/json",
        },
        body: JSON.stringify({ confirm: true, resetId: RESET_A }),
      }),
    );
    expect(badCsrfRes.status).toBe(403);
    expect(repo.initiateOrResumeReset).not.toHaveBeenCalled();
  });

  it("rejects non-demo workspaces with 403 FORBIDDEN on both POST and GET", async () => {
    const repo = makeRepo();
    const deps = makeDeps(repo);
    const postHandler = createDemoResetPostHandler(() => deps);
    const getHandler = createDemoResetStatusGetHandler(() => deps);

    const postRes = await postHandler(
      new Request(`${ORIGIN}/api/demo/reset`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          cookie: `${SESSION_COOKIE_NAME}=${TOKEN_B_NONDEMO}`,
          "x-csrf-token": CSRF_B,
          "content-type": "application/json",
        },
        body: JSON.stringify({ confirm: true, resetId: RESET_A }),
      }),
    );
    expect(postRes.status).toBe(403);

    const getRes = await getHandler(
      new Request(`${ORIGIN}/api/demo/reset/${RESET_A}`, {
        headers: { cookie: `${SESSION_COOKIE_NAME}=${TOKEN_B_NONDEMO}` },
      }),
      { params: Promise.resolve({ resetId: RESET_A }) },
    );
    expect(getRes.status).toBe(403);
    expect(repo.initiateOrResumeReset).not.toHaveBeenCalled();
  });

  it("rejects invalid payloads, workspaceId smuggling, and invalid resetId params with 400 VALIDATION_ERROR", async () => {
    const repo = makeRepo();
    const deps = makeDeps(repo);
    const postHandler = createDemoResetPostHandler(() => deps);
    const getHandler = createDemoResetStatusGetHandler(() => deps);
    const authHeaders = {
      origin: ORIGIN,
      cookie: `${SESSION_COOKIE_NAME}=${TOKEN_A}`,
      "x-csrf-token": CSRF_A,
      "content-type": "application/json",
    };

    const resFalseConfirm = await postHandler(
      new Request(`${ORIGIN}/api/demo/reset`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ confirm: false, resetId: RESET_A }),
      }),
    );
    expect(resFalseConfirm.status).toBe(400);

    const resSmuggledField = await postHandler(
      new Request(`${ORIGIN}/api/demo/reset`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          confirm: true,
          resetId: RESET_A,
          workspaceId: WS_B,
          resetEpoch: 99,
        }),
      }),
    );
    expect(resSmuggledField.status).toBe(400);

    const resInvalidParam = await getHandler(
      new Request(`${ORIGIN}/api/demo/reset/not-a-uuid`, {
        headers: { cookie: `${SESSION_COOKIE_NAME}=${TOKEN_A}` },
      }),
      { params: Promise.resolve({ resetId: "not-a-uuid" }) },
    );
    expect(resInvalidParam.status).toBe(400);
    expect(repo.initiateOrResumeReset).not.toHaveBeenCalled();
  });

  it("returns 409 IDEMPOTENCY_CONFLICT when Idempotency-Key disagrees with resetId and 429 + Retry-After when rate-limited", async () => {
    const repo = makeRepo({
      consumeResetRateLimit: vi.fn(async () => ({
        allowed: false,
        count: 6,
        limit: 5,
        retryAfterSeconds: 37,
      })),
    });
    const deps = makeDeps(repo);
    const postHandler = createDemoResetPostHandler(() => deps);

    const conflictRes = await postHandler(
      new Request(`${ORIGIN}/api/demo/reset`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          cookie: `${SESSION_COOKIE_NAME}=${TOKEN_A}`,
          "x-csrf-token": CSRF_A,
          "content-type": "application/json",
          "idempotency-key": RESET_OTHER,
        },
        body: JSON.stringify({ confirm: true, resetId: RESET_A }),
      }),
    );
    expect(conflictRes.status).toBe(409);

    const rateLimitRes = await postHandler(
      new Request(`${ORIGIN}/api/demo/reset`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          cookie: `${SESSION_COOKIE_NAME}=${TOKEN_A}`,
          "x-csrf-token": CSRF_A,
          "content-type": "application/json",
          "idempotency-key": RESET_A,
        },
        body: JSON.stringify({ confirm: true, resetId: RESET_A }),
      }),
    );
    expect(rateLimitRes.status).toBe(429);
    expect(rateLimitRes.headers.get("retry-after")).toBe("37");
    expect(repo.initiateOrResumeReset).not.toHaveBeenCalled();
  });

  it("returns 202 Accepted and 200 Status DTOs, returns 404 on unknown/cross-tenant GET, and never leaks PII/secrets", async () => {
    const emittedLogs: string[] = [];
    setSecurityLogObserver((line) => emittedLogs.push(line));

    try {
      const completedRecord = makeDemoResetRecord({
        status: "COMPLETED",
        applicationState: "COMPLETED",
        simulatorAState: "VERIFIED",
        simulatorBState: "VERIFIED",
      });

      const repo = makeRepo({
        getResetStatus: vi
          .fn()
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(completedRecord)
          .mockResolvedValueOnce(null),
      });
      const deps = makeDeps(repo);
      const postHandler = createDemoResetPostHandler(() => deps);
      const getHandler = createDemoResetStatusGetHandler(() => deps);

      const postRes = await postHandler(
        new Request(`${ORIGIN}/api/demo/reset`, {
          method: "POST",
          headers: {
            origin: ORIGIN,
            cookie: `${SESSION_COOKIE_NAME}=${TOKEN_A}`,
            "x-csrf-token": CSRF_A,
            "content-type": "application/json",
            "idempotency-key": RESET_A,
            "x-request-id": "trace-reset-01",
          },
          body: JSON.stringify({ confirm: true, resetId: RESET_A }),
        }),
      );
      expect(postRes.status).toBe(202);
      expect(postRes.headers.get("cache-control")).toBe("no-store");
      expect(postRes.headers.get("x-request-id")).toBe("trace-reset-01");

      const acceptedRaw = await postRes.text();
      expect(acceptedRaw).not.toContain("private.owner.a@example.com");
      expect(acceptedRaw).not.toContain(TOKEN_A);
      const acceptedDto = demoResetAcceptedResponseSchema.parse(JSON.parse(acceptedRaw));
      expect(acceptedDto.statusUrl).toBe(`/api/demo/reset/${RESET_A}`);
      expect(acceptedDto.resetEpoch).toBe(1);

      const getRes = await getHandler(
        new Request(`${ORIGIN}/api/demo/reset/${RESET_A}`, {
          headers: { cookie: `${SESSION_COOKIE_NAME}=${TOKEN_A}` },
        }),
        { params: Promise.resolve({ resetId: RESET_A }) },
      );
      expect(getRes.status).toBe(200);
      expect(getRes.headers.get("cache-control")).toBe("no-store");
      const statusRaw = await getRes.text();
      expect(statusRaw).not.toContain("private.owner.a@example.com");
      const statusDto = demoResetStatusResponseSchema.parse(JSON.parse(statusRaw));
      expect(statusDto.status).toBe("COMPLETED");
      expect(statusDto.progress).toEqual({
        applicationState: "COMPLETED",
        simulatorState: "COMPLETED",
        verificationState: "COMPLETED",
      });

      const notFoundRes = await getHandler(
        new Request(`${ORIGIN}/api/demo/reset/${RESET_OTHER}`, {
          headers: { cookie: `${SESSION_COOKIE_NAME}=${TOKEN_A}` },
        }),
        { params: Promise.resolve({ resetId: RESET_OTHER }) },
      );
      expect(notFoundRes.status).toBe(404);

      for (const line of emittedLogs) {
        expect(line).not.toContain("private.owner.a@example.com");
        expect(line).not.toContain(TOKEN_A);
        expect(line).not.toContain(CSRF_A);
      }
    } finally {
      setSecurityLogObserver(null);
    }
  });
});
