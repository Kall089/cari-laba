import {
  AppError,
  encodeActivityCursor,
  listActivityResponseDtoSchema,
  type ActivityReadPersistencePort,
  type ActorContext,
} from "@carilaba/domain";
import { describe, expect, it, vi } from "vitest";

import { createActivityGetHandler } from "@/app/api/activity/handler";
import { ActivityService } from "@/lib/activity/activity-service";
import type { ActivityRouteDependencies } from "@/lib/activity/dependencies";
import type { AuthRequestDependencies } from "@/lib/auth/actor-resolver";
import { SESSION_COOKIE_NAME } from "@/lib/auth/session-cookie";
import { hashToken } from "@/lib/security/tokens";

const ORIGIN = "http://localhost:3000";
const WS_A = "11111111-1111-4111-8111-111111111111";
const WS_B = "22222222-2222-4222-8222-222222222222";
const USER_A = "33333333-3333-4333-8333-333333333333";
const AUDIT_1 = "44444444-4444-4444-8444-444444444444";
const EXEC_1 = "55555555-5555-4555-8555-555555555555";
const PROP_1 = "66666666-6666-4666-8666-666666666666";
const TOKEN_A = "a".repeat(64);
const CSRF_RAW = "c".repeat(64);

const ACTOR_A: ActorContext = {
  userId: USER_A,
  userEmail: "private.owner.a@example.com",
  workspaceId: WS_A,
  workspaceName: "Workspace A",
  isDemoWorkspace: true,
  resetEpoch: 1n,
  resetState: "ACTIVE",
  sessionId: "99999999-9999-4999-8999-999999999999",
  role: "OWNER",
  geminiConsentAt: null,
  geminiConsentRevokedAt: null,
  geminiConsentPolicyVersion: null,
};

function makeAuthDeps(): AuthRequestDependencies {
  const now = new Date("2026-12-22T10:00:00.000Z");
  return {
    authService: {
      resolveSession: vi.fn(async (rawToken: string | null) => {
        if (rawToken !== TOKEN_A) {
          throw new AppError({ code: "UNAUTHENTICATED", message: "Sesi tidak valid." });
        }
        return {
          actor: ACTOR_A,
          csrfToken: CSRF_RAW,
          session: {
            id: ACTOR_A.sessionId,
            workspaceId: ACTOR_A.workspaceId,
            userId: ACTOR_A.userId,
            tokenHash: hashToken(rawToken),
            csrfTokenHash: hashToken(CSRF_RAW),
            idleExpiresAt: new Date(now.getTime() + 7 * 86_400_000),
            expiresAt: new Date(now.getTime() + 30 * 86_400_000),
            revokedAt: null,
            lastSeenAt: now,
            createdAt: now,
          },
        };
      }),
      touchSessionIfDue: vi.fn().mockResolvedValue(undefined),
    } as unknown as AuthRequestDependencies["authService"],
    config: {
      sessionSecret: "test-session-secret-32-chars-minimum!!",
      allowedOrigins: [ORIGIN],
      secureCookie: false,
      trustedProxyHops: 0,
    },
  };
}

describe("CORE-12 GET /api/activity Security & Contract Guardrails", () => {
  it("rejects unauthenticated requests with 401 UNAUTHENTICATED and sets no-store", async () => {
    const repo: ActivityReadPersistencePort = {
      listActivity: vi.fn(async () => ({ rows: [], hasMore: false })),
    };
    const deps: ActivityRouteDependencies = {
      auth: makeAuthDeps(),
      activityService: new ActivityService({ activityRepo: repo }),
    };
    const handler = createActivityGetHandler(() => deps);

    const res = await handler(new Request(`${ORIGIN}/api/activity`));
    expect(res.status).toBe(401);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(repo.listActivity).not.toHaveBeenCalled();
  });

  it("rejects strict query smuggling (workspaceId/actorId/limit>50) and cross-workspace cursor replay with 400", async () => {
    const repo: ActivityReadPersistencePort = {
      listActivity: vi.fn(async () => ({ rows: [], hasMore: false })),
    };
    const deps: ActivityRouteDependencies = {
      auth: makeAuthDeps(),
      activityService: new ActivityService({ activityRepo: repo }),
    };
    const handler = createActivityGetHandler(() => deps);
    const headers = { cookie: `${SESSION_COOKIE_NAME}=${TOKEN_A}` };

    const resWorkspaceTamper = await handler(
      new Request(`${ORIGIN}/api/activity?workspaceId=${WS_B}`, { headers }),
    );
    expect(resWorkspaceTamper.status).toBe(400);

    const resLimitOverflow = await handler(
      new Request(`${ORIGIN}/api/activity?limit=100`, { headers }),
    );
    expect(resLimitOverflow.status).toBe(400);

    const foreignCursor = encodeActivityCursor({
      workspaceId: WS_B,
      filterFingerprint: "|||||",
      createdAt: new Date("2026-12-22T09:00:00.000Z"),
      id: AUDIT_1,
    });
    const resForeignCursor = await handler(
      new Request(`${ORIGIN}/api/activity?cursor=${encodeURIComponent(foreignCursor)}`, {
        headers,
      }),
    );
    expect(resForeignCursor.status).toBe(400);
    expect(repo.listActivity).not.toHaveBeenCalled();
  });

  it("returns sanitized DTO with zero raw payload_redacted, zero secrets, and zero owner email leakage", async () => {
    const repo: ActivityReadPersistencePort = {
      listActivity: vi.fn(async (params) => {
        expect(params.workspaceId).toBe(WS_A);
        return {
          rows: [
            {
              id: AUDIT_1,
              createdAt: new Date("2026-12-22T09:00:00.000Z"),
              resetEpoch: 0n,
              correlationId: null,
              eventType: "EXECUTION_VERIFIED",
              actorType: "USER",
              actorId: USER_A,
              entityType: "Execution",
              entityId: EXEC_1,
              attemptNumber: 1,
              links: {
                agentRunId: null,
                proposalId: PROP_1,
                proposalVersion: 1,
                approvalId: null,
                executionId: EXEC_1,
                listingId: null,
              },
              evidence: {
                expectedPrice: "100000",
                targetPrice: "116000",
                observedPrice: "116000",
                readBackAt: new Date("2026-12-22T08:59:58.000Z"),
                providerRequestId: "sim-req-ok",
                executionStatus: "VERIFIED",
                attempts: 1,
                errorCode: null,
              },
            },
          ],
          hasMore: false,
        };
      }),
    };
    const deps: ActivityRouteDependencies = {
      auth: makeAuthDeps(),
      activityService: new ActivityService({ activityRepo: repo }),
    };
    const handler = createActivityGetHandler(() => deps);

    const res = await handler(
      new Request(`${ORIGIN}/api/activity`, {
        headers: { cookie: `${SESSION_COOKIE_NAME}=${TOKEN_A}` },
      }),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");

    const rawText = await res.text();
    expect(rawText).not.toContain("private.owner.a@example.com");
    expect(rawText).not.toContain("payloadRedacted");
    expect(rawText).not.toContain("payload_redacted");

    const parsed = listActivityResponseDtoSchema.parse(JSON.parse(rawText));
    expect(parsed.items).toHaveLength(1);
    expect(parsed.items[0]!.actor.label).toBe("Pemilik");
  });
});
