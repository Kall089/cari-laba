import { describe, expect, it, vi } from "vitest";
import type {
  ActorContext,
  AgentCatalogReadPort,
  AgentEventDetailsRecord,
  AgentEventPayload,
  AgentRateLimiterPort,
  AgentRecommendationPort,
  AgentRunDetailsRecord,
  AgentRunPersistencePort,
  AgentRunScheduler,
  AuditLogRepository,
} from "@carilaba/domain";

import { AgentRunManager } from "./run-manager";

const WS_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "22222222-2222-4222-8222-222222222222";
const RUN_ID = "33333333-3333-4333-8333-333333333333";

function makeActor(overrides: Partial<ActorContext> = {}): ActorContext {
  return {
    userId: USER_ID,
    userEmail: "owner@example.test",
    workspaceId: WS_ID,
    workspaceName: "Toko Demo",
    isDemoWorkspace: true,
    resetEpoch: 1n,
    resetState: "ACTIVE",
    sessionId: "44444444-4444-4444-8444-444444444444",
    role: "OWNER",
    geminiConsentAt: null,
    geminiConsentRevokedAt: null,
    geminiConsentPolicyVersion: null,
    ...overrides,
  };
}

function makeInMemoryHarness(options?: {
  rateAllowed?: boolean;
  activeCount?: number;
  catalogError?: Error;
}) {
  const events: AgentEventDetailsRecord[] = [];
  let storedRun: AgentRunDetailsRecord | null = null;
  const tasks: Array<() => Promise<void>> = [];

  const runRepo: AgentRunPersistencePort = {
    createRunWithInitialEvent: vi.fn(async (input) => {
      storedRun = {
        id: RUN_ID,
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
      const initialEvent: AgentEventDetailsRecord = {
        eventId: "55555555-5555-4555-8555-555555555555",
        workspaceId: input.workspaceId,
        runId: RUN_ID,
        seq: 1,
        type: "progress",
        schemaVersion: 1,
        payload: input.initialProgressEvent,
        createdAt: input.now,
      };
      events.push(initialEvent);
      return { run: storedRun, initialEvent, supersededRunId: input.replyToRunId ?? null };
    }),
    findRunById: vi.fn(async (wsId, id) =>
      storedRun && storedRun.workspaceId === wsId && storedRun.id === id ? storedRun : null,
    ),
    claimQueuedRun: vi.fn(async (wsId, id, startedAt) => {
      if (!storedRun || storedRun.workspaceId !== wsId || storedRun.id !== id) {
        return false;
      }
      if (storedRun.status !== "QUEUED") {
        return false;
      }
      storedRun = { ...storedRun, status: "RUNNING", startedAt };
      return true;
    }),
    transitionRunStatus: vi.fn(async (input) => {
      if (!storedRun || storedRun.id !== input.runId) {
        return false;
      }
      if (!input.fromStatuses.includes(storedRun.status)) {
        return false;
      }
      storedRun = {
        ...storedRun,
        status: input.toStatus,
        endedAt: input.endedAt !== undefined ? input.endedAt : storedRun.endedAt,
        errorCode: input.errorCode !== undefined ? input.errorCode : storedRun.errorCode,
      };
      return true;
    }),
    appendEvent: vi.fn(async (wsId, runId, payload: AgentEventPayload) => {
      const nextSeq = events.length + 1;
      const evt: AgentEventDetailsRecord = {
        eventId: `66666666-6666-4666-8666-${String(nextSeq).padStart(12, "0")}`,
        workspaceId: wsId,
        runId,
        seq: nextSeq,
        type: payload.type,
        schemaVersion: 1,
        payload,
        createdAt: new Date("2026-12-21T08:00:01.000Z"),
      };
      events.push(evt);
      return evt;
    }),
    listEventsPageAfterSeq: vi.fn(async (_wsId, _runId, afterSeq, limit) => {
      const filtered = events.filter((e) => e.seq > afterSeq);
      const sliced = filtered.slice(0, limit);
      return {
        events: sliced,
        nextSeq: sliced.length > 0 ? sliced[sliced.length - 1]!.seq : afterSeq,
        hasMore: filtered.length > limit,
      };
    }),
    reapStaleActiveRunsAndCount: vi.fn(async () => ({
      reapedRunIds: [],
      activeCount: options?.activeCount ?? 0,
    })),
  };

  const rateLimiter: AgentRateLimiterPort = {
    consumeFixedWindow: vi.fn(async () => ({
      allowed: options?.rateAllowed ?? true,
      count: options?.rateAllowed === false ? 16 : 1,
      limit: 15,
      retryAfterSeconds: options?.rateAllowed === false ? 42 : 0,
      expiresAt: new Date("2026-12-21T08:01:00.000Z"),
    })),
  };

  const auditLogRepo: AuditLogRepository = {
    append: vi.fn(async (entry) => ({
      ...entry,
      id: "77777777-7777-4777-8777-777777777777",
      createdAt: new Date("2026-12-21T08:00:00.000Z"),
    })),
    listByWorkspace: vi.fn(),
  };

  const catalogPort: AgentCatalogReadPort = {
    listConnections: vi.fn(async () => {
      if (options?.catalogError) {
        throw options.catalogError;
      }
      return [];
    }),
    listCatalogProducts: vi.fn(async () => []),
    loadListingContexts: vi.fn(async () => new Map()),
  };

  const recommendationPort: AgentRecommendationPort = {
    generateRecommendations: vi.fn(),
  };

  const scheduler: AgentRunScheduler = {
    schedule: (task) => {
      tasks.push(task);
    },
  };

  const manager = new AgentRunManager({
    runRepo,
    rateLimiter,
    auditLogRepo,
    catalogPort,
    recommendationPort,
    proposalCreationPort: null,
    geminiGateway: null,
    scheduler,
    now: () => new Date("2026-12-21T08:00:00.000Z"),
  });

  return {
    manager,
    runRepo,
    rateLimiter,
    events,
    getRun: () => storedRun,
    drain: async () => {
      while (tasks.length > 0) {
        await tasks.shift()!();
      }
    },
  };
}

describe("CP-04 AgentRunManager lifecycle and Gate D/E enforcement", () => {
  it("rejects AGENT mode without consent with 403 CONSENT_REQUIRED and creates 0 runs", async () => {
    const h = makeInMemoryHarness();
    await expect(
      h.manager.startRun(
        makeActor({ geminiConsentAt: null }),
        { message: "Cek margin", mode: "AGENT" },
        { correlationId: "corr-1" },
      ),
    ).rejects.toMatchObject({ code: "CONSENT_REQUIRED", statusCode: 403 });
    expect(h.runRepo.createRunWithInitialEvent).not.toHaveBeenCalled();
  });

  it("rejects AGENT mode with active consent when geminiGateway is null with 503 MODEL_UNAVAILABLE", async () => {
    const h = makeInMemoryHarness();
    await expect(
      h.manager.startRun(
        makeActor({ geminiConsentAt: new Date("2026-12-20T00:00:00.000Z") }),
        { message: "Cek margin", mode: "AGENT" },
        { correlationId: "corr-2" },
      ),
    ).rejects.toMatchObject({ code: "MODEL_UNAVAILABLE", statusCode: 503 });
    expect(h.runRepo.createRunWithInitialEvent).not.toHaveBeenCalled();
  });

  it("enforces 429 RATE_LIMITED with Retry-After on rate limit or 2-concurrent active cap", async () => {
    const rateLimited = makeInMemoryHarness({ rateAllowed: false });
    await expect(
      rateLimited.manager.startRun(
        makeActor(),
        { message: "Halo", mode: "FIXED" },
        { correlationId: "corr-3" },
      ),
    ).rejects.toMatchObject({ code: "RATE_LIMITED", statusCode: 429, retryAfter: 42 });

    const concurrentCap = makeInMemoryHarness({ activeCount: 2 });
    await expect(
      concurrentCap.manager.startRun(
        makeActor(),
        { message: "Halo", mode: "FIXED" },
        { correlationId: "corr-4" },
      ),
    ).rejects.toMatchObject({ code: "RATE_LIMITED", statusCode: 429, retryAfter: 5 });
  });

  it("returns QUEUED immediately, completes async via scheduler, and guarantees FAILED on workflow error", async () => {
    const h = makeInMemoryHarness();
    const created = await h.manager.startRun(
      makeActor(),
      { message: "Halo", mode: "FIXED" },
      { correlationId: "corr-5" },
    );
    expect(created).toEqual({ runId: RUN_ID, status: "QUEUED" });
    expect(h.getRun()?.status).toBe("QUEUED");

    await h.drain();
    expect(h.getRun()?.status).toBe("COMPLETED");

    const polled = await h.manager.pollRunEvents(makeActor(), RUN_ID, { after: 0, limit: 50 });
    expect(polled.status).toBe("COMPLETED");
    expect(polled.events.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(polled.events.every((e) => e.schemaVersion === 1)).toBe(true);

    // Error path guarantees terminal FAILED status + canonical error event (never stuck RUNNING)
    const errHarness = makeInMemoryHarness({ catalogError: new Error("simulated DB outage") });
    await errHarness.manager.startRun(
      makeActor(),
      { message: "Cek margin produk", mode: "FIXED" },
      { correlationId: "corr-6" },
    );
    await errHarness.drain();
    expect(errHarness.getRun()?.status).toBe("FAILED");
    expect(errHarness.events.some((e) => e.type === "error")).toBe(true);
  });

  it("blocks run creation during RESETTING (409 RESET_BUSY) and RESET_FAILED (503 RESET_FAILED)", async () => {
    const h = makeInMemoryHarness();
    await expect(
      h.manager.startRun(
        makeActor({ resetState: "RESETTING" }),
        { message: "Halo", mode: "FIXED" },
        { correlationId: "corr-7" },
      ),
    ).rejects.toMatchObject({ code: "RESET_BUSY", statusCode: 409 });

    await expect(
      h.manager.startRun(
        makeActor({ resetState: "RESET_FAILED" }),
        { message: "Halo", mode: "FIXED" },
        { correlationId: "corr-8" },
      ),
    ).rejects.toMatchObject({ code: "RESET_FAILED", statusCode: 503 });
  });
});
