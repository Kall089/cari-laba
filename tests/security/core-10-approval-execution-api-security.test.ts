import {
  abandonExecutionResponseDtoSchema,
  AppError,
  approveProposalResponseDtoSchema,
  retryExecutionResponseDtoSchema,
  type ActorContext,
  type ApprovalExecutionPersistencePort,
  type TransactionScope,
  type UnitOfWork,
} from "@carilaba/domain";
import { describe, expect, it, vi } from "vitest";

import { createExecutionAbandonPostHandler } from "@/app/api/executions/[id]/abandon/handler";
import { createExecutionRetryPostHandler } from "@/app/api/executions/[id]/retry/handler";
import { createProposalApprovePostHandler } from "@/app/api/proposals/[id]/approve/handler";
import type { AuthRequestDependencies } from "@/lib/auth/actor-resolver";
import type { AuthService, ResolvedSessionResult } from "@/lib/auth/auth-service";
import { SESSION_COOKIE_NAME } from "@/lib/auth/session-cookie";
import { ApprovalExecutionService } from "@/lib/executions/approval-execution-service";
import type { ApprovalExecutionRouteDependencies } from "@/lib/executions/dependencies";
import { hashToken } from "@/lib/security/tokens";

const ORIGIN = "http://localhost:3000";
const EVIL_ORIGIN = "https://evil.example";
const WS_A = "20000000-0000-4000-8000-000000000001";
const WS_B = "20000000-0000-4000-8000-000000000002";
const USER_A = "10000000-0000-4000-8000-000000000001";
const USER_B = "10000000-0000-4000-8000-000000000002";
const USER_STAFF = "10000000-0000-4000-8000-000000000003";
const PROPOSAL_A = "40000000-0000-4000-8000-000000000001";
const EXEC_A = "50000000-0000-4000-8000-000000000001";
const LISTING_1 = "30000000-0000-4000-8000-000000000001";
const SESSION_TOKEN_A = "a".repeat(64);
const SESSION_TOKEN_B = "b".repeat(64);
const SESSION_TOKEN_STAFF = "s".repeat(64);
const CSRF_TOKEN = "c".repeat(64);
const CSRF_HASH = hashToken(CSRF_TOKEN);
const NOW = new Date("2026-12-21T10:00:00.000Z");

function makeActor(overrides: Partial<ActorContext> = {}): ActorContext {
  return {
    userId: USER_A,
    userEmail: "owner-a@demo.carilaba.local",
    workspaceId: WS_A,
    workspaceName: "Demo UMKM Alpha",
    isDemoWorkspace: true,
    resetEpoch: 1n,
    resetState: "ACTIVE",
    sessionId: "60000000-0000-4000-8000-000000000001",
    role: "OWNER",
    geminiConsentAt: null,
    geminiConsentRevokedAt: null,
    geminiConsentPolicyVersion: null,
    ...overrides,
  };
}

function makeAuthDeps(actorsByToken: ReadonlyMap<string, ActorContext>): AuthRequestDependencies {
  const authService = {
    resolveSession: vi.fn(async (rawToken: string | null) => {
      if (!rawToken) {
        throw new AppError({ code: "UNAUTHENTICATED", message: "Sesi tidak ditemukan." });
      }
      const actor = actorsByToken.get(rawToken);
      if (!actor) {
        throw new AppError({ code: "UNAUTHENTICATED", message: "Sesi tidak valid." });
      }
      const resolved: ResolvedSessionResult = {
        actor,
        csrfToken: CSRF_TOKEN,
        session: {
          id: actor.sessionId,
          workspaceId: actor.workspaceId,
          userId: actor.userId,
          tokenHash: hashToken(rawToken),
          csrfTokenHash: CSRF_HASH,
          idleExpiresAt: new Date(NOW.getTime() + 7 * 86_400_000),
          expiresAt: new Date(NOW.getTime() + 30 * 86_400_000),
          revokedAt: null,
          lastSeenAt: NOW,
          createdAt: NOW,
        },
      };
      return resolved;
    }),
    touchSessionIfDue: vi.fn().mockResolvedValue(undefined),
  } as unknown as AuthService;

  return {
    authService,
    config: {
      sessionSecret: "test-session-secret-32-chars-minimum!!",
      allowedOrigins: [ORIGIN],
      secureCookie: false,
      trustedProxyHops: 0,
    },
  };
}

function makeHarness() {
  const auth = makeAuthDeps(
    new Map([
      [SESSION_TOKEN_A, makeActor()],
      [
        SESSION_TOKEN_B,
        makeActor({
          userId: USER_B,
          userEmail: "owner-b@demo.carilaba.local",
          workspaceId: WS_B,
          workspaceName: "Demo UMKM Beta",
          sessionId: "60000000-0000-4000-8000-000000000002",
        }),
      ],
      [
        SESSION_TOKEN_STAFF,
        makeActor({
          userId: USER_STAFF,
          role: "STAFF" as unknown as ActorContext["role"],
          sessionId: "60000000-0000-4000-8000-000000000003",
        }),
      ],
    ]),
  );

  const approvalExecutionRepo: ApprovalExecutionPersistencePort = {
    findIdempotencyRecord: vi.fn(async () => null),
    approveProposal: vi.fn(async (input) => {
      if (input.workspaceId !== WS_A || input.proposalId !== PROPOSAL_A) {
        throw new AppError({ code: "NOT_FOUND", message: "Usulan tidak ditemukan." });
      }
      return {
        proposalId: PROPOSAL_A,
        version: input.version,
        status: "APPROVED" as const,
        selectedListingIds: [...input.selectedListingIds],
        executions: [
          {
            executionId: EXEC_A,
            listingId: input.selectedListingIds[0]!,
            status: "QUEUED" as const,
          },
        ],
        summary: { approvedMonthlyDelta: "224400", currencyCode: "IDR" as const },
      };
    }),
    expireRetryableExecutionIfPastDeadline: vi.fn(async (workspaceId, executionId) => ({
      found: workspaceId === WS_A && executionId === EXEC_A,
      expiredDeadline: false,
    })),
    retryExecution: vi.fn(async (input) => {
      if (input.workspaceId !== WS_A || input.executionId !== EXEC_A) {
        throw new AppError({ code: "NOT_FOUND", message: "Eksekusi tidak ditemukan." });
      }
      return {
        executionId: EXEC_A,
        status: "QUEUED" as const,
        attempts: input.expectedAttempts,
        canRetry: false,
      };
    }),
    abandonExecution: vi.fn(async (input) => {
      if (input.workspaceId !== WS_A || input.executionId !== EXEC_A) {
        throw new AppError({ code: "NOT_FOUND", message: "Eksekusi tidak ditemukan." });
      }
      return {
        executionId: EXEC_A,
        status: "FAILED" as const,
        canRetry: false as const,
        retryDisabledAt: NOW.toISOString(),
      };
    }),
  };

  const unitOfWork: UnitOfWork = {
    runInTransaction: vi.fn(async (work) => work({} as TransactionScope)),
  };

  const deps: ApprovalExecutionRouteDependencies = {
    auth,
    approvalExecutionService: new ApprovalExecutionService({
      approvalExecutionRepo,
      proposalRepo: {
        expireProposalIfPastDeadline: vi.fn(async (workspaceId, proposalId) => ({
          found: workspaceId === WS_A && proposalId === PROPOSAL_A,
          isExpired: false,
        })),
      },
      unitOfWork,
      now: () => NOW,
    }),
  };

  return {
    postApprove: createProposalApprovePostHandler(() => deps),
    postRetry: createExecutionRetryPostHandler(() => deps),
    postAbandon: createExecutionAbandonPostHandler(() => deps),
  };
}

function makeMutationHeaders(
  token: string,
  origin = ORIGIN,
  csrf = CSRF_TOKEN,
): Record<string, string> {
  return {
    cookie: `${SESSION_COOKIE_NAME}=${token}`,
    origin,
    "x-csrf-token": csrf,
    "content-type": "application/json",
  };
}

describe("CORE-10 Approval, Retry & Abandon API Security Suite", () => {
  it("enforces 401 UNAUTHENTICATED across all 3 endpoints without session cookie", async () => {
    const h = makeHarness();

    const [r1, r2, r3] = await Promise.all([
      h.postApprove(
        new Request(`${ORIGIN}/api/proposals/${PROPOSAL_A}/approve`, {
          method: "POST",
          headers: { origin: ORIGIN, "content-type": "application/json" },
          body: JSON.stringify({ version: 1, selectedListingIds: [LISTING_1] }),
        }),
        { params: Promise.resolve({ id: PROPOSAL_A }) },
      ),
      h.postRetry(
        new Request(`${ORIGIN}/api/executions/${EXEC_A}/retry`, {
          method: "POST",
          headers: { origin: ORIGIN, "content-type": "application/json" },
          body: JSON.stringify({ expectedAttempts: 1 }),
        }),
        { params: Promise.resolve({ id: EXEC_A }) },
      ),
      h.postAbandon(
        new Request(`${ORIGIN}/api/executions/${EXEC_A}/abandon`, {
          method: "POST",
          headers: { origin: ORIGIN, "content-type": "application/json" },
          body: JSON.stringify({ expectedAttempts: 1 }),
        }),
        { params: Promise.resolve({ id: EXEC_A }) },
      ),
    ]);

    for (const res of [r1, r2, r3]) {
      expect(res.status).toBe(401);
      expect((await res.json()).code).toBe("UNAUTHENTICATED");
    }
  });

  it("enforces 403 FORBIDDEN on non-Owner role, evil Origin, and bad CSRF token", async () => {
    const h = makeHarness();

    const staffApprove = await h.postApprove(
      new Request(`${ORIGIN}/api/proposals/${PROPOSAL_A}/approve`, {
        method: "POST",
        headers: makeMutationHeaders(SESSION_TOKEN_STAFF),
        body: JSON.stringify({ version: 1, selectedListingIds: [LISTING_1] }),
      }),
      { params: Promise.resolve({ id: PROPOSAL_A }) },
    );
    expect(staffApprove.status).toBe(403);

    const evilRetry = await h.postRetry(
      new Request(`${ORIGIN}/api/executions/${EXEC_A}/retry`, {
        method: "POST",
        headers: makeMutationHeaders(SESSION_TOKEN_A, EVIL_ORIGIN),
        body: JSON.stringify({ expectedAttempts: 1 }),
      }),
      { params: Promise.resolve({ id: EXEC_A }) },
    );
    expect(evilRetry.status).toBe(403);

    const badCsrfAbandon = await h.postAbandon(
      new Request(`${ORIGIN}/api/executions/${EXEC_A}/abandon`, {
        method: "POST",
        headers: makeMutationHeaders(SESSION_TOKEN_A, ORIGIN, "wrong-csrf"),
        body: JSON.stringify({ expectedAttempts: 1 }),
      }),
      { params: Promise.resolve({ id: EXEC_A }) },
    );
    expect(badCsrfAbandon.status).toBe(403);
  });

  it("enforces strict Zod validation (rejects workspaceId smuggling, empty/duplicate selectedListingIds, bad UUIDs, bad Idempotency-Key)", async () => {
    const h = makeHarness();

    const smuggle = await h.postApprove(
      new Request(`${ORIGIN}/api/proposals/${PROPOSAL_A}/approve`, {
        method: "POST",
        headers: makeMutationHeaders(SESSION_TOKEN_A),
        body: JSON.stringify({
          version: 1,
          selectedListingIds: [LISTING_1],
          workspaceId: WS_B,
        }),
      }),
      { params: Promise.resolve({ id: PROPOSAL_A }) },
    );
    expect(smuggle.status).toBe(400);

    const dupSelection = await h.postApprove(
      new Request(`${ORIGIN}/api/proposals/${PROPOSAL_A}/approve`, {
        method: "POST",
        headers: makeMutationHeaders(SESSION_TOKEN_A),
        body: JSON.stringify({
          version: 1,
          selectedListingIds: [LISTING_1, LISTING_1],
        }),
      }),
      { params: Promise.resolve({ id: PROPOSAL_A }) },
    );
    expect(dupSelection.status).toBe(400);

    const badId = await h.postRetry(
      new Request(`${ORIGIN}/api/executions/not-uuid/retry`, {
        method: "POST",
        headers: makeMutationHeaders(SESSION_TOKEN_A),
        body: JSON.stringify({ expectedAttempts: 1 }),
      }),
      { params: Promise.resolve({ id: "not-uuid" }) },
    );
    expect(badId.status).toBe(400);

    const badIdem = await h.postAbandon(
      new Request(`${ORIGIN}/api/executions/${EXEC_A}/abandon`, {
        method: "POST",
        headers: {
          ...makeMutationHeaders(SESSION_TOKEN_A),
          "idempotency-key": "invalid space key!",
        },
        body: JSON.stringify({ expectedAttempts: 1 }),
      }),
      { params: Promise.resolve({ id: EXEC_A }) },
    );
    expect(badIdem.status).toBe(400);
  });

  it("enforces cross-tenant 404 anti-enumeration across approve, retry, and abandon", async () => {
    const h = makeHarness();

    const [r1, r2, r3] = await Promise.all([
      h.postApprove(
        new Request(`${ORIGIN}/api/proposals/${PROPOSAL_A}/approve`, {
          method: "POST",
          headers: makeMutationHeaders(SESSION_TOKEN_B),
          body: JSON.stringify({ version: 1, selectedListingIds: [LISTING_1] }),
        }),
        { params: Promise.resolve({ id: PROPOSAL_A }) },
      ),
      h.postRetry(
        new Request(`${ORIGIN}/api/executions/${EXEC_A}/retry`, {
          method: "POST",
          headers: makeMutationHeaders(SESSION_TOKEN_B),
          body: JSON.stringify({ expectedAttempts: 1 }),
        }),
        { params: Promise.resolve({ id: EXEC_A }) },
      ),
      h.postAbandon(
        new Request(`${ORIGIN}/api/executions/${EXEC_A}/abandon`, {
          method: "POST",
          headers: makeMutationHeaders(SESSION_TOKEN_B),
          body: JSON.stringify({ expectedAttempts: 1 }),
        }),
        { params: Promise.resolve({ id: EXEC_A }) },
      ),
    ]);

    for (const res of [r1, r2, r3]) {
      expect(res.status).toBe(404);
      expect((await res.json()).code).toBe("NOT_FOUND");
    }
  });

  it("returns strict schema-compliant 200 responses for authorized Owner requests", async () => {
    const h = makeHarness();

    const approveRes = await h.postApprove(
      new Request(`${ORIGIN}/api/proposals/${PROPOSAL_A}/approve`, {
        method: "POST",
        headers: makeMutationHeaders(SESSION_TOKEN_A),
        body: JSON.stringify({ version: 1, selectedListingIds: [LISTING_1] }),
      }),
      { params: Promise.resolve({ id: PROPOSAL_A }) },
    );
    expect(approveRes.status).toBe(200);
    expect(approveProposalResponseDtoSchema.safeParse(await approveRes.json()).success).toBe(true);

    const retryRes = await h.postRetry(
      new Request(`${ORIGIN}/api/executions/${EXEC_A}/retry`, {
        method: "POST",
        headers: makeMutationHeaders(SESSION_TOKEN_A),
        body: JSON.stringify({ expectedAttempts: 1 }),
      }),
      { params: Promise.resolve({ id: EXEC_A }) },
    );
    expect(retryRes.status).toBe(200);
    expect(retryExecutionResponseDtoSchema.safeParse(await retryRes.json()).success).toBe(true);

    const abandonRes = await h.postAbandon(
      new Request(`${ORIGIN}/api/executions/${EXEC_A}/abandon`, {
        method: "POST",
        headers: makeMutationHeaders(SESSION_TOKEN_A),
        body: JSON.stringify({ expectedAttempts: 1 }),
      }),
      { params: Promise.resolve({ id: EXEC_A }) },
    );
    expect(abandonRes.status).toBe(200);
    expect(abandonExecutionResponseDtoSchema.safeParse(await abandonRes.json()).success).toBe(true);
  });

  it("enforces Idempotency-Key <= 128 chars on POST /api/proposals/:id/approve to match approvals.idempotency_key VARCHAR(128) (PHE-A05)", async () => {
    const h = makeHarness();

    const key128 = "a".repeat(128);
    const okRes = await h.postApprove(
      new Request(`${ORIGIN}/api/proposals/${PROPOSAL_A}/approve`, {
        method: "POST",
        headers: {
          ...makeMutationHeaders(SESSION_TOKEN_A),
          "idempotency-key": key128,
        },
        body: JSON.stringify({ version: 1, selectedListingIds: [LISTING_1] }),
      }),
      { params: Promise.resolve({ id: PROPOSAL_A }) },
    );
    expect(okRes.status).toBe(200);

    const key129 = "a".repeat(129);
    const tooLongRes = await h.postApprove(
      new Request(`${ORIGIN}/api/proposals/${PROPOSAL_A}/approve`, {
        method: "POST",
        headers: {
          ...makeMutationHeaders(SESSION_TOKEN_A),
          "idempotency-key": key129,
        },
        body: JSON.stringify({ version: 1, selectedListingIds: [LISTING_1] }),
      }),
      { params: Promise.resolve({ id: PROPOSAL_A }) },
    );
    expect(tooLongRes.status).toBe(400);
    expect((await tooLongRes.json()).code).toBe("VALIDATION_ERROR");
  });
});
