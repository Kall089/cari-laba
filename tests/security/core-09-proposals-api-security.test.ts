import {
  AppError,
  encodeProposalListCursor,
  listProposalsResponseDtoSchema,
  proposalDetailResponseDtoSchema,
  rejectProposalResponseDtoSchema,
  reviseProposalResponseDtoSchema,
  summaryResponseDtoSchema,
  type ActorContext,
  type ProposalPersistencePort,
  type TransactionScope,
  type UnitOfWork,
} from "@carilaba/domain";
import { describe, expect, it, vi } from "vitest";

import { createProposalDetailGetHandler } from "@/app/api/proposals/[id]/handler";
import { createProposalRejectPostHandler } from "@/app/api/proposals/[id]/reject/handler";
import { createProposalRevisePostHandler } from "@/app/api/proposals/[id]/revise/handler";
import { createProposalsGetHandler } from "@/app/api/proposals/handler";
import { createSummaryGetHandler } from "@/app/api/summary/handler";
import type { AuthRequestDependencies } from "@/lib/auth/actor-resolver";
import type { AuthService, ResolvedSessionResult } from "@/lib/auth/auth-service";
import { SESSION_COOKIE_NAME } from "@/lib/auth/session-cookie";
import type { ProposalRouteDependencies } from "@/lib/proposals/dependencies";
import { ProposalService } from "@/lib/proposals/proposal-service";
import { hashToken } from "@/lib/security/tokens";

const ORIGIN = "http://localhost:3000";
const EVIL_ORIGIN = "https://evil.example";
const WS_A = "20000000-0000-4000-8000-000000000001";
const WS_B = "20000000-0000-4000-8000-000000000002";
const USER_A = "10000000-0000-4000-8000-000000000001";
const USER_B = "10000000-0000-4000-8000-000000000002";
const USER_STAFF = "10000000-0000-4000-8000-000000000003";
const PROPOSAL_A = "40000000-0000-4000-8000-000000000001";
const LISTING_1 = "30000000-0000-4000-8000-000000000001";
const RUN_A = "80000000-0000-4000-8000-000000000001";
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
    sessionId: "50000000-0000-4000-8000-000000000001",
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

function makeSecurityHarness() {
  const actorA = makeActor();
  const actorB = makeActor({
    userId: USER_B,
    userEmail: "owner-b@demo.carilaba.local",
    workspaceId: WS_B,
    workspaceName: "Demo UMKM Beta",
    sessionId: "50000000-0000-4000-8000-000000000002",
  });
  const actorStaff = makeActor({
    userId: USER_STAFF,
    role: "STAFF" as unknown as ActorContext["role"],
    sessionId: "50000000-0000-4000-8000-000000000003",
  });

  const auth = makeAuthDeps(
    new Map([
      [SESSION_TOKEN_A, actorA],
      [SESSION_TOKEN_B, actorB],
      [SESSION_TOKEN_STAFF, actorStaff],
    ]),
  );

  const proposalRepo: ProposalPersistencePort = {
    createProposalFromRecommendations: vi.fn(),
    expireProposalIfPastDeadline: vi.fn(async (workspaceId, proposalId) => ({
      found: workspaceId === WS_A && proposalId === PROPOSAL_A,
      isExpired: false,
    })),
    findIdempotencyRecord: vi.fn(async () => null),
    rejectProposal: vi.fn(async (input) => {
      if (input.workspaceId !== WS_A || input.proposalId !== PROPOSAL_A) {
        throw new AppError({ code: "NOT_FOUND", message: "Usulan tidak ditemukan." });
      }
      return {
        proposalId: PROPOSAL_A,
        version: input.version,
        status: "REJECTED" as const,
        rejectedAt: NOW.toISOString(),
      };
    }),
    loadPreReviseSnapshot: vi.fn(async (workspaceId, proposalId) => {
      if (workspaceId !== WS_A || proposalId !== PROPOSAL_A) {
        return null;
      }
      return {
        proposal: {
          id: PROPOSAL_A,
          workspaceId: WS_A,
          proposalGroupId: "41000000-0000-4000-8000-000000000001",
          version: 1,
          status: "PENDING",
          source: "FIXED_FLOW",
          agentRunId: RUN_A,
          expiresAt: new Date(NOW.getTime() + 10 * 60_000),
          resetEpoch: 1n,
        },
        items: [
          {
            proposalItemId: "42000000-0000-4000-8000-000000000001",
            listingId: LISTING_1,
            recommendationId: "70000000-0000-4000-8000-000000000001",
            expectedPrice: 100_000n,
            targetPrice: 110_000n,
            costVersion: 1,
            snapshotVersion: 1,
            effectiveFeeRate: { scaled: 150_000n, scale: 6 },
            context: null,
          },
        ],
      };
    }),
    commitRevisedProposal: vi.fn(async (input) => ({
      oldProposalId: input.oldProposalId,
      newProposalId: "40000000-0000-4000-8000-000000000099",
      proposalGroupId: "41000000-0000-4000-8000-000000000001",
      version: input.expectedVersion + 1,
      status: "PENDING" as const,
      items: [
        {
          listingId: LISTING_1,
          recommendationId: "70000000-0000-4000-8000-000000000099",
          expectedPrice: "100000",
          targetPrice: "108000",
          currentMargin: "0.15",
          targetMargin: "0.2",
          monthlyDelta: "200000",
        },
      ],
      summary: { potentialMonthlyDelta: "200000", currencyCode: "IDR" as const },
      expiresAt: new Date(NOW.getTime() + 15 * 60_000).toISOString(),
    })),
    listProposals: vi.fn(async () => ({ rows: [], hasMore: false })),
    getProposalDetail: vi.fn(async ({ workspaceId, proposalId }) => {
      if (workspaceId !== WS_A || proposalId !== PROPOSAL_A) {
        return null;
      }
      return {
        proposal: {
          id: PROPOSAL_A,
          proposalGroupId: "41000000-0000-4000-8000-000000000001",
          version: 1,
          status: "PENDING" as const,
          source: "FIXED_FLOW" as const,
          agentRunId: RUN_A,
          supersedesId: null,
          createdAt: NOW.toISOString(),
          expiresAt: new Date(NOW.getTime() + 15 * 60_000).toISOString(),
          resetEpoch: 1,
        },
        items: [],
        approval: null,
        executions: [],
        summary: {
          potentialMonthlyDelta: "0",
          approvedMonthlyDelta: "0",
          verifiedMonthlyDelta: "0",
          excludedWithoutValidVolumeCount: 0,
          currencyCode: "IDR" as const,
          aggregateStatus: "PENDING" as const,
          isSensitivitySimulation: true as const,
          disclaimer:
            "Perkiraan dengan asumsi jumlah terjual per bulan. Bukan prediksi permintaan, jaminan penjualan, atau laba bersih yang sudah diterima.",
        },
      };
    }),
    loadSummaryData: vi.fn(async ({ workspaceId, runId }) => {
      if (runId !== null && (workspaceId !== WS_A || runId !== RUN_A)) {
        throw new AppError({ code: "NOT_FOUND", message: "Agent run tidak ditemukan." });
      }
      return {
        runId,
        initialRunRecommendations: [],
        proposalVersions: [],
        counters: {
          pendingProposalCount: 1,
          incompleteCostCount: 0,
          lowMarginListingCount: 1,
          freshness: "FRESH" as const,
        },
      };
    }),
  };

  const unitOfWork: UnitOfWork = {
    runInTransaction: vi.fn(async (work) => work({} as TransactionScope)),
  };

  const deps: ProposalRouteDependencies = {
    auth,
    proposalService: new ProposalService({
      proposalRepo,
      unitOfWork,
      providerConstraintPort: null,
      now: () => NOW,
    }),
  };

  return {
    getProposals: createProposalsGetHandler(() => deps),
    getProposalDetail: createProposalDetailGetHandler(() => deps),
    postReject: createProposalRejectPostHandler(() => deps),
    postRevise: createProposalRevisePostHandler(() => deps),
    getSummary: createSummaryGetHandler(() => deps),
  };
}

function makeAuthHeaders(token: string, includeCsrf = false): Record<string, string> {
  return {
    cookie: `${SESSION_COOKIE_NAME}=${token}`,
    ...(includeCsrf
      ? {
          origin: ORIGIN,
          "x-csrf-token": CSRF_TOKEN,
          "content-type": "application/json",
        }
      : {}),
  };
}

describe("CORE-09 Proposals & Summary API Security Suite", () => {
  it("enforces 401 UNAUTHENTICATED across all 5 endpoints when session cookie is missing", async () => {
    const h = makeSecurityHarness();
    const ctx = { params: Promise.resolve({ id: PROPOSAL_A }) };

    const responses = await Promise.all([
      h.getProposals(new Request(`${ORIGIN}/api/proposals`)),
      h.getProposalDetail(new Request(`${ORIGIN}/api/proposals/${PROPOSAL_A}`), ctx),
      h.postReject(
        new Request(`${ORIGIN}/api/proposals/${PROPOSAL_A}/reject`, {
          method: "POST",
          headers: { origin: ORIGIN, "content-type": "application/json" },
          body: JSON.stringify({ version: 1 }),
        }),
        ctx,
      ),
      h.postRevise(
        new Request(`${ORIGIN}/api/proposals/${PROPOSAL_A}/revise`, {
          method: "POST",
          headers: { origin: ORIGIN, "content-type": "application/json" },
          body: JSON.stringify({
            version: 1,
            changes: [{ listingId: LISTING_1, price: "108000" }],
          }),
        }),
        ctx,
      ),
      h.getSummary(new Request(`${ORIGIN}/api/summary`)),
    ]);

    for (const res of responses) {
      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.code).toBe("UNAUTHENTICATED");
    }
  });

  it("enforces 403 FORBIDDEN for non-Owner roles and missing/invalid Origin or CSRF on mutations", async () => {
    const h = makeSecurityHarness();
    const ctx = { params: Promise.resolve({ id: PROPOSAL_A }) };

    // Non-Owner rejected on read and write
    const staffRead = await h.getProposals(
      new Request(`${ORIGIN}/api/proposals`, { headers: makeAuthHeaders(SESSION_TOKEN_STAFF) }),
    );
    expect(staffRead.status).toBe(403);

    const staffSummary = await h.getSummary(
      new Request(`${ORIGIN}/api/summary`, { headers: makeAuthHeaders(SESSION_TOKEN_STAFF) }),
    );
    expect(staffSummary.status).toBe(403);

    // Evil Origin rejected on reject & revise
    const evilReject = await h.postReject(
      new Request(`${ORIGIN}/api/proposals/${PROPOSAL_A}/reject`, {
        method: "POST",
        headers: {
          ...makeAuthHeaders(SESSION_TOKEN_A, true),
          origin: EVIL_ORIGIN,
        },
        body: JSON.stringify({ version: 1 }),
      }),
      ctx,
    );
    expect(evilReject.status).toBe(403);

    // Missing CSRF token rejected on revise
    const noCsrfRevise = await h.postRevise(
      new Request(`${ORIGIN}/api/proposals/${PROPOSAL_A}/revise`, {
        method: "POST",
        headers: {
          cookie: `${SESSION_COOKIE_NAME}=${SESSION_TOKEN_A}`,
          origin: ORIGIN,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          version: 1,
          changes: [{ listingId: LISTING_1, price: "108000" }],
        }),
      }),
      ctx,
    );
    expect(noCsrfRevise.status).toBe(403);
  });

  it("enforces strict Zod validation, rejects extra tenant fields, invalid UUIDs, tampered cursors, and bad Idempotency-Key", async () => {
    const h = makeSecurityHarness();

    // Extra field workspaceId in reject body
    const smuggleReject = await h.postReject(
      new Request(`${ORIGIN}/api/proposals/${PROPOSAL_A}/reject`, {
        method: "POST",
        headers: makeAuthHeaders(SESSION_TOKEN_A, true),
        body: JSON.stringify({ version: 1, workspaceId: WS_B }),
      }),
      { params: Promise.resolve({ id: PROPOSAL_A }) },
    );
    expect(smuggleReject.status).toBe(400);

    // Malformed proposal UUID
    const badId = await h.getProposalDetail(
      new Request(`${ORIGIN}/api/proposals/not-a-uuid`, {
        headers: makeAuthHeaders(SESSION_TOKEN_A),
      }),
      { params: Promise.resolve({ id: "not-a-uuid" }) },
    );
    expect(badId.status).toBe(400);

    // Cross-workspace tampered cursor on GET /api/proposals
    const otherWsCursor = encodeProposalListCursor({
      workspaceId: WS_B,
      statusFilter: null,
      createdAt: NOW,
      id: PROPOSAL_A,
    });
    const tamperedCursorRes = await h.getProposals(
      new Request(`${ORIGIN}/api/proposals?cursor=${encodeURIComponent(otherWsCursor)}`, {
        headers: makeAuthHeaders(SESSION_TOKEN_A),
      }),
    );
    expect(tamperedCursorRes.status).toBe(400);

    // Invalid Idempotency-Key format (spaces / CRLF-like chars)
    const badIdem = await h.postRevise(
      new Request(`${ORIGIN}/api/proposals/${PROPOSAL_A}/revise`, {
        method: "POST",
        headers: {
          ...makeAuthHeaders(SESSION_TOKEN_A, true),
          "idempotency-key": "invalid key with spaces!",
        },
        body: JSON.stringify({
          version: 1,
          changes: [{ listingId: LISTING_1, price: "108000" }],
        }),
      }),
      { params: Promise.resolve({ id: PROPOSAL_A }) },
    );
    expect(badIdem.status).toBe(400);
  });

  it("enforces cross-tenant 404 anti-enumeration on proposal detail, reject, revise, and summary ?runId", async () => {
    const h = makeSecurityHarness();
    const ctx = { params: Promise.resolve({ id: PROPOSAL_A }) };

    const [detailB, rejectB, reviseB, summaryB] = await Promise.all([
      h.getProposalDetail(
        new Request(`${ORIGIN}/api/proposals/${PROPOSAL_A}`, {
          headers: makeAuthHeaders(SESSION_TOKEN_B),
        }),
        ctx,
      ),
      h.postReject(
        new Request(`${ORIGIN}/api/proposals/${PROPOSAL_A}/reject`, {
          method: "POST",
          headers: makeAuthHeaders(SESSION_TOKEN_B, true),
          body: JSON.stringify({ version: 1 }),
        }),
        ctx,
      ),
      h.postRevise(
        new Request(`${ORIGIN}/api/proposals/${PROPOSAL_A}/revise`, {
          method: "POST",
          headers: makeAuthHeaders(SESSION_TOKEN_B, true),
          body: JSON.stringify({
            version: 1,
            changes: [{ listingId: LISTING_1, price: "108000" }],
          }),
        }),
        ctx,
      ),
      h.getSummary(
        new Request(`${ORIGIN}/api/summary?runId=${RUN_A}`, {
          headers: makeAuthHeaders(SESSION_TOKEN_B),
        }),
      ),
    ]);

    for (const res of [detailB, rejectB, reviseB, summaryB]) {
      expect(res.status).toBe(404);
      const body = await res.json();
      expect(body.code).toBe("NOT_FOUND");
    }
  });

  it("returns strict schema-compliant 200 DTOs for authorized Owner requests", async () => {
    const h = makeSecurityHarness();
    const ctx = { params: Promise.resolve({ id: PROPOSAL_A }) };

    const listRes = await h.getProposals(
      new Request(`${ORIGIN}/api/proposals`, { headers: makeAuthHeaders(SESSION_TOKEN_A) }),
    );
    expect(listRes.status).toBe(200);
    expect(listProposalsResponseDtoSchema.safeParse(await listRes.json()).success).toBe(true);

    const detailRes = await h.getProposalDetail(
      new Request(`${ORIGIN}/api/proposals/${PROPOSAL_A}`, {
        headers: makeAuthHeaders(SESSION_TOKEN_A),
      }),
      ctx,
    );
    expect(detailRes.status).toBe(200);
    expect(proposalDetailResponseDtoSchema.safeParse(await detailRes.json()).success).toBe(true);

    const rejectRes = await h.postReject(
      new Request(`${ORIGIN}/api/proposals/${PROPOSAL_A}/reject`, {
        method: "POST",
        headers: makeAuthHeaders(SESSION_TOKEN_A, true),
        body: JSON.stringify({ version: 1 }),
      }),
      ctx,
    );
    expect(rejectRes.status).toBe(200);
    expect(rejectProposalResponseDtoSchema.safeParse(await rejectRes.json()).success).toBe(true);

    const reviseRes = await h.postRevise(
      new Request(`${ORIGIN}/api/proposals/${PROPOSAL_A}/revise`, {
        method: "POST",
        headers: makeAuthHeaders(SESSION_TOKEN_A, true),
        body: JSON.stringify({
          version: 1,
          changes: [{ listingId: LISTING_1, price: "108000" }],
        }),
      }),
      ctx,
    );
    expect(reviseRes.status).toBe(200);
    expect(reviseProposalResponseDtoSchema.safeParse(await reviseRes.json()).success).toBe(true);

    const summaryRes = await h.getSummary(
      new Request(`${ORIGIN}/api/summary?runId=${RUN_A}`, {
        headers: makeAuthHeaders(SESSION_TOKEN_A),
      }),
    );
    expect(summaryRes.status).toBe(200);
    expect(summaryResponseDtoSchema.safeParse(await summaryRes.json()).success).toBe(true);
  });
});
