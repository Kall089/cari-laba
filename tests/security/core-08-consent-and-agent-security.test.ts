import { AgentRunManager } from "@carilaba/agent";
import {
  AppError,
  DEFAULT_GEMINI_3_1_FLASH_LITE_PRICING,
  GEMINI_CONSENT_POLICY_VERSION,
  PINNED_GEMINI_MODEL_ID,
  updateGeminiConsentResponseDtoSchema,
  type ActorContext,
  type AgentBudgetLedgerPort,
  type AgentCatalogReadPort,
  type AgentEventDetailsRecord,
  type AgentEventPayload,
  type AgentGeminiGatewayPort,
  type AgentRateLimiterPort,
  type AgentRecommendationPort,
  type AgentRunDetailsRecord,
  type AgentRunPersistencePort,
  type AuditLogRepository,
  type GeminiConsentPersistencePort,
  type MembershipConsentSnapshot,
  type UnitOfWork,
} from "@carilaba/domain";
import { describe, expect, it, vi } from "vitest";

import { createAgentRunsPostHandler } from "@/app/api/agent/runs/handler";
import { createConsentPostHandler } from "@/app/api/consent/handler";
import type { AgentRouteDependencies } from "@/lib/agent/agent-dependencies";
import { DeferredAgentRunScheduler } from "@/lib/agent/scheduler";
import type { AuthRequestDependencies } from "@/lib/auth/actor-resolver";
import type { AuthService, ResolvedSessionResult } from "@/lib/auth/auth-service";
import { SESSION_COOKIE_NAME } from "@/lib/auth/session-cookie";
import {
  GeminiConsentService,
  type ConsentRouteDependencies,
} from "@/lib/consent/gemini-consent-service";
import { hashToken } from "@/lib/security/tokens";

const ORIGIN = "http://localhost:3000";
const WS_A = "20000000-0000-4000-8000-000000000001";
const WS_B = "20000000-0000-4000-8000-000000000002";
const USER_A = "10000000-0000-4000-8000-000000000001";
const USER_STAFF = "10000000-0000-4000-8000-000000000003";
const TOKEN_OWNER = "a".repeat(64);
const TOKEN_STAFF = "s".repeat(64);
const CSRF_TOKEN = "c".repeat(64);
const CSRF_HASH = hashToken(CSRF_TOKEN);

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

function makeSecurityHarness(options?: { resetState?: "ACTIVE" | "RESETTING" | "RESET_FAILED" }) {
  const now = new Date("2026-12-21T08:00:00.000Z");
  const ownerActor = makeActor({ resetState: options?.resetState ?? "ACTIVE" });
  const staffActor = makeActor({
    userId: USER_STAFF,
    userEmail: "staff@demo.carilaba.local",
    role: "STAFF",
  });

  const actorsByToken = new Map<string, ActorContext>([
    [TOKEN_OWNER, ownerActor],
    [TOKEN_STAFF, staffActor],
  ]);

  let consentState: MembershipConsentSnapshot = {
    workspaceId: WS_A,
    userId: USER_A,
    granted: false,
    grantedAt: null,
    revokedAt: null,
    policyVersion: null,
  };

  const auditEvents: Array<{ event: string; payloadRedacted: Record<string, unknown> }> = [];
  const runs = new Map<string, AgentRunDetailsRecord>();
  const eventsByRun = new Map<string, AgentEventDetailsRecord[]>();
  let seq = 0;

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
          idleExpiresAt: new Date(now.getTime() + 7 * 86_400_000),
          expiresAt: new Date(now.getTime() + 30 * 86_400_000),
          revokedAt: null,
          lastSeenAt: now,
          createdAt: now,
        },
      };
      return resolved;
    }),
    touchSessionIfDue: vi.fn().mockResolvedValue(undefined),
  } as unknown as AuthService;

  const auth: AuthRequestDependencies = {
    authService,
    config: {
      sessionSecret: "test-session-secret-32-chars-minimum!!",
      allowedOrigins: [ORIGIN],
      secureCookie: false,
      trustedProxyHops: 0,
    },
  };

  const consentRepo: GeminiConsentPersistencePort = {
    getLiveMembershipConsent: vi.fn(async (wsId, userId) =>
      wsId === WS_A && userId === USER_A ? { ...consentState } : null,
    ),
    updateMembershipConsent: vi.fn(async (input) => {
      consentState = input.grant
        ? {
            workspaceId: input.workspaceId,
            userId: input.userId,
            granted: true,
            grantedAt: input.now,
            revokedAt: null,
            policyVersion: input.policyVersion,
          }
        : {
            workspaceId: input.workspaceId,
            userId: input.userId,
            granted: false,
            grantedAt: consentState.grantedAt,
            revokedAt: input.now,
            policyVersion: consentState.policyVersion ?? input.policyVersion,
          };
      return { ...consentState };
    }),
  };

  const auditLogRepo: AuditLogRepository = {
    append: vi.fn(async (entry) => {
      auditEvents.push({
        event: entry.event,
        payloadRedacted: entry.payloadRedacted as Record<string, unknown>,
      });
      return { ...entry, id: "aud-1", createdAt: now };
    }),
    listByWorkspace: vi.fn(),
  };

  const unitOfWork: UnitOfWork = {
    runInTransaction: vi.fn(async (work) => work({ brand: "TransactionScope" })),
  };

  const runRepo: AgentRunPersistencePort = {
    createRunWithInitialEvent: vi.fn(async (input) => {
      seq += 1;
      const runId = `70000000-0000-4000-8000-${String(seq).padStart(12, "0")}`;
      const run: AgentRunDetailsRecord = {
        id: runId,
        workspaceId: input.workspaceId,
        userId: input.userId,
        mode: input.mode,
        status: "QUEUED",
        modelId: input.modelId ?? null,
        promptVersion: input.promptVersion,
        sanitizedContext: input.sanitizedContext,
        toolCalls: 0,
        errorCode: null,
        startedAt: input.now,
        endedAt: null,
      };
      runs.set(runId, run);
      const evt: AgentEventDetailsRecord = {
        eventId: `80000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
        workspaceId: input.workspaceId,
        runId,
        seq: 1,
        type: "progress",
        schemaVersion: 1,
        payload: input.initialProgressEvent,
        createdAt: input.now,
      };
      eventsByRun.set(runId, [evt]);
      return { run, initialEvent: evt, supersededRunId: null, reapedRunIds: [] };
    }),
    findRunById: vi.fn(async (_ws, id) => runs.get(id) ?? null),
    readLiveWorkspaceResetState: vi.fn(async () => ({
      resetState: options?.resetState ?? ("ACTIVE" as const),
      resetEpoch: 1n,
    })),
    claimQueuedRun: vi.fn(async (_ws, id, startedAt) => {
      const r = runs.get(id);
      if (!r || r.status !== "QUEUED") return false;
      runs.set(id, { ...r, status: "RUNNING", startedAt });
      return true;
    }),
    transitionRunStatus: vi.fn(async (input) => {
      const r = runs.get(input.runId);
      if (!r || !input.fromStatuses.includes(r.status)) return false;
      runs.set(input.runId, { ...r, status: input.toStatus, endedAt: input.endedAt ?? null });
      return true;
    }),
    failRunWithErrorEvent: vi.fn(async () => ({ transitioned: true })),
    completeTimedOutRunWithPersistedRecommendations: vi.fn(async () => false),
    appendEvent: vi.fn(async (wsId, runId, payload: AgentEventPayload) => {
      const list = eventsByRun.get(runId) ?? [];
      const evt: AgentEventDetailsRecord = {
        eventId: `81000000-0000-4000-8000-${String(list.length + 1).padStart(12, "0")}`,
        workspaceId: wsId,
        runId,
        seq: list.length + 1,
        type: payload.type,
        schemaVersion: 1,
        payload,
        createdAt: now,
      };
      list.push(evt);
      eventsByRun.set(runId, list);
      return evt;
    }),
    listEventsPageAfterSeq: vi.fn(async () => ({ events: [], nextSeq: 0, hasMore: false })),
    reapStaleActiveRunsAndCount: vi.fn(async () => ({ reapedRunIds: [], activeCount: 0 })),
  };

  const budgetLedgerPort: AgentBudgetLedgerPort = {
    consumeDailyPaidRunSlot: vi.fn(async () => ({
      allowed: true,
      count: 1,
      limit: 40,
      retryAfterSeconds: 0,
      dayKey: "2026-12-21",
    })),
    reserveCallBudget: vi.fn(async (input) => ({
      periodId: "p-1",
      ledgerEntryId: "l-1",
      reservedMicroUsd: input.reserveMicroUsd,
      committedAfterReserveMicroUsd: input.reserveMicroUsd,
      earlyWarningTriggered: false,
    })),
    settleCallBudget: vi.fn(async (input) => ({
      ledgerEntryId: "l-2",
      actualMicroUsd: input.actualMicroUsd,
      releasedMicroUsd: 0n,
      committedAfterSettleMicroUsd: input.actualMicroUsd,
      earlyWarningTriggered: false,
      hardStopReached: false,
    })),
    holdCallBudgetOnUnknownUsage: vi.fn(async () => undefined),
    releasePreDispatchReservation: vi.fn(async () => undefined),
  };

  const geminiGateway: AgentGeminiGatewayPort = {
    providerId: "gemini",
    modelId: PINNED_GEMINI_MODEL_ID,
    pricing: DEFAULT_GEMINI_3_1_FLASH_LITE_PRICING,
    generateTurn: vi.fn(async () => ({
      modelId: PINNED_GEMINI_MODEL_ID,
      finishReason: "STOP",
      parts: [{ kind: "text", text: "Analisis selesai untuk workspace Anda." }],
      usage: {
        inputTokens: 120,
        outputTokens: 25,
        thoughtsTokens: 0,
        totalBillableOutputTokens: 25,
        providerRequestId: "req-sec",
      },
    })),
  };

  const rateLimiter: AgentRateLimiterPort = {
    consumeFixedWindow: vi.fn(async () => ({
      allowed: true,
      count: 1,
      limit: 15,
      retryAfterSeconds: 0,
      expiresAt: new Date(now.getTime() + 60_000),
    })),
  };

  const catalogPort: AgentCatalogReadPort = {
    listCatalogProducts: vi.fn(async () => []),
    listConnections: vi.fn(async () => []),
    loadListingContexts: vi.fn(async () => new Map()),
  };
  const recommendationPort: AgentRecommendationPort = { generateRecommendations: vi.fn() };
  const scheduler = new DeferredAgentRunScheduler();

  const consentService = new GeminiConsentService({
    consentRepo,
    auditLogRepo,
    unitOfWork,
    runRepo,
    now: () => now,
  });

  const runManager = new AgentRunManager({
    runRepo,
    rateLimiter,
    auditLogRepo,
    unitOfWork,
    catalogPort,
    recommendationPort,
    proposalCreationPort: null,
    geminiGateway,
    consentPort: consentRepo,
    budgetLedgerPort,
    scheduler,
    now: () => now,
  });

  const consentDeps: ConsentRouteDependencies = { auth, consentService };
  const agentDeps: AgentRouteDependencies = { auth, runManager };

  return {
    postConsent: createConsentPostHandler(() => consentDeps),
    postAgentRun: createAgentRunsPostHandler(() => agentDeps),
    scheduler,
    auditEvents,
    geminiGateway,
  };
}

function makeAuthedPost(
  path: string,
  body: unknown,
  options?: { token?: string; origin?: string; csrf?: string | null },
): Request {
  const headers = new Headers({
    "content-type": "application/json",
    cookie: `${SESSION_COOKIE_NAME}=${options?.token ?? TOKEN_OWNER}`,
  });
  if (options?.origin !== "") {
    headers.set("origin", options?.origin ?? ORIGIN);
  }
  if (options?.csrf !== null) {
    headers.set("x-csrf-token", options?.csrf ?? CSRF_TOKEN);
  }
  return new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

describe("CORE-08 POST /api/consent & AGENT Mode Security Boundaries (DG-CORE-08-B / CF07)", () => {
  it("enforces 401 unauth, 403 bad Origin, 403 missing CSRF, 403 non-OWNER, and 400 forged fields on POST /api/consent", async () => {
    const { postConsent } = makeSecurityHarness();

    const unauth = await postConsent(
      new Request(`${ORIGIN}/api/consent`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN },
        body: JSON.stringify({ gemini: true }),
      }),
    );
    expect(unauth.status).toBe(401);

    const badOrigin = await postConsent(
      makeAuthedPost("/api/consent", { gemini: true }, { origin: "https://evil.example" }),
    );
    expect(badOrigin.status).toBe(403);

    const missingCsrf = await postConsent(
      makeAuthedPost("/api/consent", { gemini: true }, { csrf: null }),
    );
    expect(missingCsrf.status).toBe(403);

    const nonOwner = await postConsent(
      makeAuthedPost("/api/consent", { gemini: true }, { token: TOKEN_STAFF }),
    );
    expect(nonOwner.status).toBe(403);

    const forgedBody = await postConsent(
      makeAuthedPost("/api/consent", { gemini: true, workspaceId: WS_B }),
    );
    expect(forgedBody.status).toBe(400);
  });

  it("blocks POST /api/consent with 409 RESET_BUSY while workspace is RESETTING", async () => {
    const { postConsent } = makeSecurityHarness({ resetState: "RESETTING" });
    const res = await postConsent(makeAuthedPost("/api/consent", { gemini: true }));
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe("RESET_BUSY");
  });

  it("grants consent -> enables AGENT 202 -> revokes consent -> blocks AGENT 403 while FIXED 202 keeps working", async () => {
    const { postConsent, postAgentRun, scheduler, auditEvents } = makeSecurityHarness();

    // 1. Before consent: AGENT blocked with 403 CONSENT_REQUIRED
    const blockedBefore = await postAgentRun(
      makeAuthedPost("/api/agent/runs", { message: "Cek produk saya", mode: "AGENT" }),
    );
    expect(blockedBefore.status).toBe(403);
    expect((await blockedBefore.json()).code).toBe("CONSENT_REQUIRED");

    // 2. Grant consent via POST /api/consent
    const grantRes = await postConsent(makeAuthedPost("/api/consent", { gemini: true }));
    expect(grantRes.status).toBe(200);
    const grantJson = updateGeminiConsentResponseDtoSchema.parse(await grantRes.json());
    expect(grantJson.geminiConsent.granted).toBe(true);
    expect(grantJson.geminiConsent.policyVersion).toBe(GEMINI_CONSENT_POLICY_VERSION);
    expect(auditEvents.some((e) => e.event === "GEMINI_CONSENT_GRANTED")).toBe(true);

    // 3. AGENT mode now accepted with 202 Accepted
    const allowedAgent = await postAgentRun(
      makeAuthedPost("/api/agent/runs", { message: "Cek produk saya", mode: "AGENT" }),
    );
    expect(allowedAgent.status).toBe(202);
    await scheduler.drain();

    // 4. Revoke consent via POST /api/consent
    const revokeRes = await postConsent(makeAuthedPost("/api/consent", { gemini: false }));
    expect(revokeRes.status).toBe(200);
    const revokeJson = updateGeminiConsentResponseDtoSchema.parse(await revokeRes.json());
    expect(revokeJson.geminiConsent.granted).toBe(false);
    expect(revokeJson.geminiConsent.revokedAt).toBeTruthy();
    expect(auditEvents.some((e) => e.event === "GEMINI_CONSENT_REVOKED")).toBe(true);

    // 5. Next AGENT run blocked with 403 CONSENT_REQUIRED
    const blockedAfter = await postAgentRun(
      makeAuthedPost("/api/agent/runs", { message: "Cek produk saya", mode: "AGENT" }),
    );
    expect(blockedAfter.status).toBe(403);

    // 6. FIXED mode continues working cleanly without Gemini consent
    const fixedRes = await postAgentRun(
      makeAuthedPost("/api/agent/runs", { message: "Halo", mode: "FIXED" }),
    );
    expect(fixedRes.status).toBe(202);
  });
});
