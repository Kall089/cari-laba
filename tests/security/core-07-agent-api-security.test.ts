import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { AgentRunManager } from "@carilaba/agent";
import {
  AppError,
  createAgentRunResponseDtoSchema,
  listAgentRunEventsResponseDtoSchema,
  type ActorContext,
  type AgentCatalogReadPort,
  type AgentEventDetailsRecord,
  type AgentEventPayload,
  type AgentRateLimiterPort,
  type AgentRecommendationPort,
  type AgentRunDetailsRecord,
  type AgentRunPersistencePort,
  type AuditLogRepository,
  type UnitOfWork,
} from "@carilaba/domain";
import { describe, expect, it, vi } from "vitest";

import { createAgentRunEventsGetHandler } from "@/app/api/agent/runs/[id]/events/handler";
import { createAgentRunsPostHandler } from "@/app/api/agent/runs/handler";
import type { AgentRouteDependencies } from "@/lib/agent/agent-dependencies";
import { DeferredAgentRunScheduler } from "@/lib/agent/scheduler";
import type { AuthRequestDependencies } from "@/lib/auth/actor-resolver";
import type { AuthService, ResolvedSessionResult } from "@/lib/auth/auth-service";
import { SESSION_COOKIE_NAME } from "@/lib/auth/session-cookie";
import { hashToken } from "@/lib/security/tokens";

const ORIGIN = "http://localhost:3000";
const WS_A = "20000000-0000-4000-8000-000000000001";
const WS_B = "20000000-0000-4000-8000-000000000002";
const USER_A = "10000000-0000-4000-8000-000000000001";
const USER_B = "10000000-0000-4000-8000-000000000002";
const SESSION_TOKEN_A = "a".repeat(64);
const SESSION_TOKEN_B = "b".repeat(64);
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

function makeAuthDeps(actorsByToken: ReadonlyMap<string, ActorContext>): AuthRequestDependencies {
  const now = new Date("2026-12-21T08:00:00.000Z");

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

function makeHarness(options?: {
  actorA?: ActorContext;
  actorB?: ActorContext;
  rateAllowed?: boolean;
}) {
  const actorA = options?.actorA ?? makeActor();
  const actorB =
    options?.actorB ??
    makeActor({
      userId: USER_B,
      userEmail: "owner-b@demo.carilaba.local",
      workspaceId: WS_B,
      workspaceName: "Demo UMKM Beta",
      sessionId: "50000000-0000-4000-8000-000000000002",
    });

  const runs = new Map<string, AgentRunDetailsRecord>();
  const eventsByRun = new Map<string, AgentEventDetailsRecord[]>();
  let runSeq = 0;

  const runRepo: AgentRunPersistencePort = {
    createRunWithInitialEvent: vi.fn(async (input) => {
      runSeq += 1;
      const runId = `70000000-0000-4000-8000-${String(runSeq).padStart(12, "0")}`;
      const run: AgentRunDetailsRecord = {
        id: runId,
        workspaceId: input.workspaceId,
        userId: input.userId,
        mode: input.mode,
        status: "QUEUED",
        modelId: null,
        promptVersion: input.promptVersion,
        sanitizedContext: input.sanitizedContext,
        toolCalls: 0,
        errorCode: null,
        startedAt: input.now,
        endedAt: null,
      };
      runs.set(`${input.workspaceId}:${runId}`, run);
      const initialEvent: AgentEventDetailsRecord = {
        eventId: `80000000-0000-4000-8000-${String(runSeq).padStart(12, "0")}`,
        workspaceId: input.workspaceId,
        runId,
        seq: 1,
        type: "progress",
        schemaVersion: 1,
        payload: input.initialProgressEvent,
        createdAt: input.now,
      };
      eventsByRun.set(`${input.workspaceId}:${runId}`, [initialEvent]);
      return { run, initialEvent, supersededRunId: null, reapedRunIds: [] };
    }),
    completeTimedOutRunWithPersistedRecommendations: vi.fn(async () => false),
    findRunById: vi.fn(async (wsId, id) => runs.get(`${wsId}:${id}`) ?? null),
    readLiveWorkspaceResetState: vi.fn(async () => ({
      resetState: "ACTIVE" as const,
      resetEpoch: 1n,
    })),
    claimQueuedRun: vi.fn(async (wsId, id, startedAt) => {
      const existing = runs.get(`${wsId}:${id}`);
      if (!existing || existing.status !== "QUEUED") {
        return false;
      }
      runs.set(`${wsId}:${id}`, { ...existing, status: "RUNNING", startedAt });
      return true;
    }),
    transitionRunStatus: vi.fn(async (input) => {
      const key = `${input.workspaceId}:${input.runId}`;
      const existing = runs.get(key);
      if (!existing || !input.fromStatuses.includes(existing.status)) {
        return false;
      }
      runs.set(key, {
        ...existing,
        status: input.toStatus,
        endedAt: input.endedAt !== undefined ? input.endedAt : existing.endedAt,
        errorCode: input.errorCode !== undefined ? input.errorCode : existing.errorCode,
      });
      return true;
    }),
    failRunWithErrorEvent: vi.fn(async (input) => {
      const key = `${input.workspaceId}:${input.runId}`;
      const existing = runs.get(key);
      if (!existing || !input.fromStatuses.includes(existing.status)) {
        return { transitioned: false };
      }
      const list = eventsByRun.get(key) ?? [];
      const seq = list.length + 1;
      list.push({
        eventId: `90000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
        workspaceId: input.workspaceId,
        runId: input.runId,
        seq,
        type: "error",
        schemaVersion: 1,
        payload: input.errorEvent,
        createdAt: input.endedAt,
      });
      eventsByRun.set(key, list);
      runs.set(key, {
        ...existing,
        status: "FAILED",
        endedAt: input.endedAt,
        errorCode: input.errorCode,
      });
      return { transitioned: true };
    }),
    appendEvent: vi.fn(async (wsId, runId, payload: AgentEventPayload) => {
      const list = eventsByRun.get(`${wsId}:${runId}`) ?? [];
      const seq = list.length + 1;
      const evt: AgentEventDetailsRecord = {
        eventId: `90000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
        workspaceId: wsId,
        runId,
        seq,
        type: payload.type,
        schemaVersion: 1,
        payload,
        createdAt: new Date("2026-12-21T08:00:01.000Z"),
      };
      list.push(evt);
      eventsByRun.set(`${wsId}:${runId}`, list);
      return evt;
    }),
    listEventsPageAfterSeq: vi.fn(async (wsId, runId, afterSeq, limit) => {
      const list = eventsByRun.get(`${wsId}:${runId}`) ?? [];
      const filtered = list.filter((e) => e.seq > afterSeq);
      const sliced = filtered.slice(0, limit);
      return {
        events: sliced,
        nextSeq: sliced.length > 0 ? sliced[sliced.length - 1]!.seq : afterSeq,
        hasMore: filtered.length > limit,
      };
    }),
    reapStaleActiveRunsAndCount: vi.fn(async () => ({ reapedRunIds: [], activeCount: 0 })),
  };

  const rateLimiter: AgentRateLimiterPort = {
    consumeFixedWindow: vi.fn(async () => ({
      allowed: options?.rateAllowed ?? true,
      count: options?.rateAllowed === false ? 16 : 1,
      limit: 15,
      retryAfterSeconds: options?.rateAllowed === false ? 37 : 0,
      expiresAt: new Date("2026-12-21T08:01:00.000Z"),
    })),
  };

  const auditLogRepo: AuditLogRepository = {
    append: vi.fn(async (entry) => ({
      ...entry,
      id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      createdAt: new Date("2026-12-21T08:00:00.000Z"),
    })),
    listByWorkspace: vi.fn(),
  };

  const catalogPort: AgentCatalogReadPort = {
    listConnections: vi.fn(async () => []),
    listCatalogProducts: vi.fn(async () => []),
    loadListingContexts: vi.fn(async () => new Map()),
  };

  const recommendationPort: AgentRecommendationPort = {
    generateRecommendations: vi.fn(),
  };

  const scheduler = new DeferredAgentRunScheduler();
  const unitOfWork: UnitOfWork = {
    runInTransaction: vi.fn(async (work) => work({ brand: "TransactionScope" })),
  };
  const runManager = new AgentRunManager({
    runRepo,
    rateLimiter,
    auditLogRepo,
    unitOfWork,
    catalogPort,
    recommendationPort,
    proposalCreationPort: null,
    geminiGateway: null,
    scheduler,
    now: () => new Date("2026-12-21T08:00:00.000Z"),
  });

  const deps: AgentRouteDependencies = {
    auth: makeAuthDeps(
      new Map([
        [SESSION_TOKEN_A, actorA],
        [SESSION_TOKEN_B, actorB],
      ]),
    ),
    runManager,
  };

  const postHandler = createAgentRunsPostHandler(() => deps);
  const getEventsHandler = createAgentRunEventsGetHandler(() => deps);

  return { postHandler, getEventsHandler, scheduler, runRepo };
}

function makeAuthedPostRequest(
  body: unknown,
  options?: { token?: string; origin?: string; csrf?: string | null },
): Request {
  const headers = new Headers({
    "content-type": "application/json",
    cookie: `${SESSION_COOKIE_NAME}=${options?.token ?? SESSION_TOKEN_A}`,
  });
  if (options?.origin !== "") {
    headers.set("origin", options?.origin ?? ORIGIN);
  }
  if (options?.csrf !== null) {
    headers.set("x-csrf-token", options?.csrf ?? CSRF_TOKEN);
  }
  return new Request(`${ORIGIN}/api/agent/runs`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

describe("CORE-07 Agent API security, boundaries, and Zero-Gemini invariants", () => {
  it("enforces authentication (401) and CSRF/Origin (403) on POST /api/agent/runs", async () => {
    const { postHandler, getEventsHandler } = makeHarness();

    const unauthPost = await postHandler(
      new Request(`${ORIGIN}/api/agent/runs`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN },
        body: JSON.stringify({ message: "Halo", mode: "FIXED" }),
      }),
    );
    expect(unauthPost.status).toBe(401);

    const unauthGet = await getEventsHandler(
      new Request(`${ORIGIN}/api/agent/runs/70000000-0000-4000-8000-000000000001/events`),
      { params: Promise.resolve({ id: "70000000-0000-4000-8000-000000000001" }) },
    );
    expect(unauthGet.status).toBe(401);

    const badOrigin = await postHandler(
      makeAuthedPostRequest({ message: "Halo", mode: "FIXED" }, { origin: "https://evil.example" }),
    );
    expect(badOrigin.status).toBe(403);

    const missingCsrf = await postHandler(
      makeAuthedPostRequest({ message: "Halo", mode: "FIXED" }, { csrf: null }),
    );
    expect(missingCsrf.status).toBe(403);
  });

  it("rejects forged workspaceId/extra fields and invalid polling query bounds with 400 VALIDATION_ERROR", async () => {
    const { postHandler, getEventsHandler } = makeHarness();

    const forgedBody = await postHandler(
      makeAuthedPostRequest({
        message: "Cek margin",
        mode: "FIXED",
        workspaceId: WS_B,
      }),
    );
    expect(forgedBody.status).toBe(400);

    const invalidLimit = await getEventsHandler(
      new Request(
        `${ORIGIN}/api/agent/runs/70000000-0000-4000-8000-000000000001/events?limit=101`,
        {
          headers: { cookie: `${SESSION_COOKIE_NAME}=${SESSION_TOKEN_A}` },
        },
      ),
      { params: Promise.resolve({ id: "70000000-0000-4000-8000-000000000001" }) },
    );
    expect(invalidLimit.status).toBe(400);

    const forgedQuery = await getEventsHandler(
      new Request(
        `${ORIGIN}/api/agent/runs/70000000-0000-4000-8000-000000000001/events?workspaceId=${WS_B}`,
        { headers: { cookie: `${SESSION_COOKIE_NAME}=${SESSION_TOKEN_A}` } },
      ),
      { params: Promise.resolve({ id: "70000000-0000-4000-8000-000000000001" }) },
    );
    expect(forgedQuery.status).toBe(400);
  });

  it("enforces Gate D (403 CONSENT_REQUIRED & 503 MODEL_UNAVAILABLE) and Retry-After on 429 RATE_LIMITED", async () => {
    const noConsent = makeHarness({ actorA: makeActor({ geminiConsentAt: null }) });
    const res403 = await noConsent.postHandler(
      makeAuthedPostRequest({ message: "Cek margin", mode: "AGENT" }),
    );
    expect(res403.status).toBe(403);
    expect((await res403.json()).code).toBe("CONSENT_REQUIRED");

    const revokedConsent = makeHarness({
      actorA: makeActor({
        geminiConsentAt: new Date("2026-12-19T00:00:00.000Z"),
        geminiConsentRevokedAt: new Date("2026-12-20T00:00:00.000Z"),
      }),
    });
    const resRevoked = await revokedConsent.postHandler(
      makeAuthedPostRequest({ message: "Cek margin", mode: "AGENT" }),
    );
    expect(resRevoked.status).toBe(403);

    const activeConsent = makeHarness({
      actorA: makeActor({ geminiConsentAt: new Date("2026-12-20T00:00:00.000Z") }),
    });
    const res503 = await activeConsent.postHandler(
      makeAuthedPostRequest({ message: "Cek margin", mode: "AGENT" }),
    );
    expect(res503.status).toBe(503);
    expect((await res503.json()).code).toBe("MODEL_UNAVAILABLE");

    const limited = makeHarness({ rateAllowed: false });
    const res429 = await limited.postHandler(
      makeAuthedPostRequest({ message: "Halo", mode: "FIXED" }),
    );
    expect(res429.status).toBe(429);
    expect(res429.headers.get("retry-after")).toBe("37");
  });

  it("returns 202 Accepted non-blocking, serves polling events with schemaVersion 1, and blocks cross-workspace polling with 404", async () => {
    const { postHandler, getEventsHandler, scheduler } = makeHarness();

    const postRes = await postHandler(makeAuthedPostRequest({ message: "Halo", mode: "FIXED" }));
    expect(postRes.status).toBe(202);
    expect(postRes.headers.get("cache-control")).toBe("no-store");
    expect(postRes.headers.get("x-request-id")).toBeTruthy();

    const postJson = createAgentRunResponseDtoSchema.parse(await postRes.json());
    expect(postJson.status).toBe("QUEUED");
    expect(scheduler.pendingCount).toBe(1);

    await scheduler.drain();

    const pollA = await getEventsHandler(
      new Request(`${ORIGIN}/api/agent/runs/${postJson.runId}/events?after=0&limit=50`, {
        headers: { cookie: `${SESSION_COOKIE_NAME}=${SESSION_TOKEN_A}` },
      }),
      { params: Promise.resolve({ id: postJson.runId }) },
    );
    expect(pollA.status).toBe(200);
    const pollJson = listAgentRunEventsResponseDtoSchema.parse(await pollA.json());
    expect(pollJson.status).toBe("COMPLETED");
    expect(pollJson.events.length).toBeGreaterThanOrEqual(3);
    expect(pollJson.events.every((e) => e.schemaVersion === 1)).toBe(true);

    // Cross-workspace anti-enumeration: Workspace B gets 404 NOT_FOUND
    const pollB = await getEventsHandler(
      new Request(`${ORIGIN}/api/agent/runs/${postJson.runId}/events`, {
        headers: { cookie: `${SESSION_COOKIE_NAME}=${SESSION_TOKEN_B}` },
      }),
      { params: Promise.resolve({ id: postJson.runId }) },
    );
    expect(pollB.status).toBe(404);
    expect((await pollB.json()).code).toBe("NOT_FOUND");
  });

  it("enforces package boundary: zero Gemini SDK and zero DB/Next/Redis dependencies in @carilaba/agent", () => {
    const rootDir = resolve(__dirname, "../..");
    const agentPkg = JSON.parse(
      readFileSync(resolve(rootDir, "packages/agent/package.json"), "utf8"),
    ) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    const webPkg = JSON.parse(readFileSync(resolve(rootDir, "apps/web/package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
    };

    const agentDeps = Object.keys(agentPkg.dependencies ?? {});
    expect(agentDeps.sort()).toEqual(["@carilaba/domain", "zod"]);
    expect(agentDeps).not.toContain("@google/genai");
    expect(agentDeps).not.toContain("@prisma/client");
    expect(agentDeps).not.toContain("@carilaba/db");
    expect(agentDeps).not.toContain("@carilaba/integrations");
    expect(agentDeps).not.toContain("next");
    expect(agentDeps).not.toContain("bullmq");
    expect(agentDeps).not.toContain("ioredis");

    expect(Object.keys(webPkg.dependencies ?? {})).not.toContain("@google/genai");
  });
});
