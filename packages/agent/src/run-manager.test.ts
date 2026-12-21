import { describe, expect, it, vi } from "vitest";
import {
  AppError,
  createPersistedRecommendationTimeoutSummaryEvent,
  type ActorContext,
  type AgentCatalogReadPort,
  type AgentEventDetailsRecord,
  type AgentEventPayload,
  type AgentRateLimiterPort,
  type AgentRecommendationPort,
  type AgentRunDetailsRecord,
  type AgentRunPersistencePort,
  type AgentRunScheduler,
  type AuditLogRepository,
  type LiveWorkspaceResetSnapshot,
  type UnitOfWork,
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
  liveWorkspaceState?: LiveWorkspaceResetSnapshot | null;
  liveWorkspaceError?: Error;
  liveWorkspaceGate?: Promise<void>;
  startAuditError?: Error;
  completeTimeoutWithPersistedRecommendations?: boolean;
  forceTransitionFalse?: boolean;
  executionBudgetMs?: number;
  catalogDelayMs?: number;
}) {
  const events: AgentEventDetailsRecord[] = [];
  const auditEvents: Array<{ event: string; payloadRedacted: Record<string, unknown> }> = [];
  let storedRun: AgentRunDetailsRecord | null = null;
  const tasks: Array<() => Promise<void>> = [];
  const unitOfWork: UnitOfWork = {
    runInTransaction: vi.fn(async (work) => {
      const previousRun = storedRun;
      const previousEventCount = events.length;
      const previousAuditCount = auditEvents.length;
      try {
        return await work({ brand: "TransactionScope" });
      } catch (error) {
        storedRun = previousRun;
        events.splice(previousEventCount);
        auditEvents.splice(previousAuditCount);
        throw error;
      }
    }),
  };

  const runRepo: AgentRunPersistencePort = {
    createRunWithInitialEvent: vi.fn(async (input) => {
      if (
        input.maxActiveRunsPerUser !== undefined &&
        (options?.activeCount ?? 0) >= input.maxActiveRunsPerUser
      ) {
        throw new AppError({
          code: "RATE_LIMITED",
          message: "Maksimal 2 proses Agent aktif bersamaan sedang berjalan.",
          retryAfter: 5,
        });
      }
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
      return {
        run: storedRun,
        initialEvent,
        supersededRunId: input.replyToRunId ?? null,
        reapedRunIds: [],
      };
    }),
    completeTimedOutRunWithPersistedRecommendations: vi.fn(async (input) => {
      if (
        !options?.completeTimeoutWithPersistedRecommendations ||
        !storedRun ||
        !input.fromStatuses.includes(storedRun.status)
      ) {
        return false;
      }
      const nextSeq = events.length + 1;
      events.push({
        eventId: `66666666-6666-4666-8666-${String(nextSeq).padStart(12, "0")}`,
        workspaceId: input.workspaceId,
        runId: input.runId,
        seq: nextSeq,
        type: "response_summary",
        schemaVersion: 1,
        payload: createPersistedRecommendationTimeoutSummaryEvent(),
        createdAt: input.endedAt,
      });
      storedRun = {
        ...storedRun,
        status: "COMPLETED",
        endedAt: input.endedAt,
        errorCode: null,
      };
      return true;
    }),
    findRunById: vi.fn(async (wsId, id) =>
      storedRun && storedRun.workspaceId === wsId && storedRun.id === id ? storedRun : null,
    ),
    readLiveWorkspaceResetState: vi.fn(async () => {
      await options?.liveWorkspaceGate;
      if (options?.liveWorkspaceError) {
        throw options.liveWorkspaceError;
      }
      if (options?.liveWorkspaceState !== undefined) {
        return options.liveWorkspaceState;
      }
      return { resetState: "ACTIVE" as const, resetEpoch: 1n };
    }),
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
      if (options?.forceTransitionFalse) {
        return false;
      }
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
        sanitizedContext:
          input.sanitizedContext !== undefined
            ? input.sanitizedContext
            : storedRun.sanitizedContext,
      };
      return true;
    }),
    failRunWithErrorEvent: vi.fn(async (input) => {
      if (options?.forceTransitionFalse) {
        return { transitioned: false };
      }
      if (!storedRun || storedRun.id !== input.runId) {
        return { transitioned: false };
      }
      if (
        !input.fromStatuses.includes(storedRun.status) ||
        storedRun.status === "COMPLETED" ||
        storedRun.status === "FAILED" ||
        storedRun.status === "CANCELLED"
      ) {
        return { transitioned: false };
      }
      const nextSeq = events.length + 1;
      events.push({
        eventId: `66666666-6666-4666-8666-${String(nextSeq).padStart(12, "0")}`,
        workspaceId: input.workspaceId,
        runId: input.runId,
        seq: nextSeq,
        type: "error",
        schemaVersion: 1,
        payload: input.errorEvent,
        createdAt: input.endedAt,
      });
      storedRun = {
        ...storedRun,
        status: "FAILED",
        endedAt: input.endedAt,
        errorCode: input.errorCode,
      };
      return { transitioned: true };
    }),
    appendEvent: vi.fn(async (wsId, runId, payload: AgentEventPayload) => {
      if (
        storedRun &&
        (storedRun.status === "COMPLETED" ||
          storedRun.status === "FAILED" ||
          storedRun.status === "CANCELLED")
      ) {
        throw new AppError({
          code: "VERSION_CONFLICT",
          message: "Tidak dapat menambahkan event pada Agent run yang telah berakhir.",
        });
      }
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
    append: vi.fn(async (entry) => {
      if (entry.event === "AGENT_RUN_STARTED" && options?.startAuditError) {
        throw options.startAuditError;
      }
      auditEvents.push({
        event: entry.event,
        payloadRedacted: entry.payloadRedacted as Record<string, unknown>,
      });
      return {
        ...entry,
        id: "77777777-7777-4777-8777-777777777777",
        createdAt: new Date("2026-12-21T08:00:00.000Z"),
      };
    }),
    listByWorkspace: vi.fn(),
  };

  const catalogPort: AgentCatalogReadPort = {
    listConnections: vi.fn(async () => {
      if (options?.catalogDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.catalogDelayMs));
      }
      if (options?.catalogError) {
        throw options.catalogError;
      }
      return [];
    }),
    listCatalogProducts: vi.fn(async () => {
      if (options?.catalogDelayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.catalogDelayMs));
      }
      return [];
    }),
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
    unitOfWork,
    catalogPort,
    recommendationPort,
    proposalCreationPort: null,
    geminiGateway: null,
    scheduler,
    now: () => new Date("2026-12-21T08:00:00.000Z"),
    executionBudgetMs: options?.executionBudgetMs,
  });

  return {
    manager,
    runRepo,
    rateLimiter,
    unitOfWork,
    catalogPort,
    events,
    auditEvents,
    getRun: () => storedRun,
    drain: async () => {
      while (tasks.length > 0) {
        await tasks.shift()!();
      }
    },
    getScheduledTaskCount: () => tasks.length,
  };
}

describe("CP-04 + CP-06 AgentRunManager lifecycle, Gate D/E, CAS & live workspace hardening", () => {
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

    const errHarness = makeInMemoryHarness({ catalogError: new Error("simulated DB outage") });
    await errHarness.manager.startRun(
      makeActor(),
      { message: "Cek margin produk", mode: "FIXED" },
      { correlationId: "corr-6" },
    );
    await errHarness.drain();
    expect(errHarness.getRun()?.status).toBe("FAILED");
    expect(errHarness.events.filter((e) => e.type === "error")).toHaveLength(1);
  });

  it("CP11-F01: rolls back run creation when the start audit fails before scheduling", async () => {
    const h = makeInMemoryHarness({ startAuditError: new Error("audit store unavailable") });

    await expect(
      h.manager.startRun(
        makeActor(),
        { message: "Halo", mode: "FIXED" },
        { correlationId: "corr-audit-failure" },
      ),
    ).rejects.toThrow("audit store unavailable");

    expect(h.getRun()).toBeNull();
    expect(h.events).toHaveLength(0);
    expect(h.getScheduledTaskCount()).toBe(0);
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

  it("CP06-F03: suppresses misleading AGENT_RUN_COMPLETED audit logs and duplicate error events when CAS loses a lifecycle race", async () => {
    const h = makeInMemoryHarness({ forceTransitionFalse: true });
    await h.manager.startRun(
      makeActor(),
      { message: "Halo", mode: "FIXED" },
      { correlationId: "corr-cas" },
    );
    await h.drain();

    expect(h.auditEvents.map((a) => a.event)).toEqual(["AGENT_RUN_STARTED"]);
    expect(h.events.filter((e) => e.type === "error")).toHaveLength(0);
  });

  it("CP06-F06: revalidates live workspace state after 202 and fails closed on RESETTING, RESET_FAILED, epoch change, missing, or unreadable workspace", async () => {
    const cases: Array<{
      name: string;
      liveWorkspaceState?: LiveWorkspaceResetSnapshot | null;
      liveWorkspaceError?: Error;
      expectedCode: string;
    }> = [
      {
        name: "RESETTING after 202",
        liveWorkspaceState: { resetState: "RESETTING", resetEpoch: 1n },
        expectedCode: "RESET_BUSY",
      },
      {
        name: "RESET_FAILED after 202",
        liveWorkspaceState: { resetState: "RESET_FAILED", resetEpoch: 1n },
        expectedCode: "RESET_FAILED",
      },
      {
        name: "resetEpoch changed after 202",
        liveWorkspaceState: { resetState: "ACTIVE", resetEpoch: 2n },
        expectedCode: "RESET_EPOCH_MISMATCH",
      },
      {
        name: "workspace unavailable (null)",
        liveWorkspaceState: null,
        expectedCode: "NOT_FOUND",
      },
      {
        name: "workspace state read error",
        liveWorkspaceError: new Error("db timeout"),
        expectedCode: "INTERNAL_ERROR",
      },
    ];

    for (const testCase of cases) {
      const h = makeInMemoryHarness({
        liveWorkspaceState: testCase.liveWorkspaceState,
        liveWorkspaceError: testCase.liveWorkspaceError,
      });
      await h.manager.startRun(
        makeActor(),
        { message: "Cek margin produk", mode: "FIXED" },
        { correlationId: `corr-${testCase.name}` },
      );
      await h.drain();

      expect(h.getRun()?.status).toBe("FAILED");
      expect(h.getRun()?.errorCode).toBe(testCase.expectedCode);
      expect(h.catalogPort.listConnections).not.toHaveBeenCalled();
    }
  });

  it("CP06-F07: preserves initial sanitizedContext fields and pins trusted resetEpoch on WAITING_CLARIFICATION", async () => {
    const h = makeInMemoryHarness();
    await h.manager.startRun(
      makeActor({ resetEpoch: 3n }),
      { message: "ubah harga jadi Rp110.000", mode: "FIXED" },
      { correlationId: "corr-clarify-ctx" },
    );
    (h.runRepo.readLiveWorkspaceResetState as ReturnType<typeof vi.fn>).mockResolvedValue({
      resetState: "ACTIVE",
      resetEpoch: 3n,
    });
    await h.drain();

    expect(h.getRun()?.status).toBe("WAITING_CLARIFICATION");
    expect(h.getRun()?.sanitizedContext).toMatchObject({
      resetEpoch: "3",
      workflowType: "local_router",
      correlationId: "corr-clarify-ctx",
      clarificationKind: "pricing_parameter",
    });
  });

  it("CP06-F05: marks timed-out run FAILED with clamped error message and aborts execution budget cleanly", async () => {
    const h = makeInMemoryHarness({ executionBudgetMs: 25, catalogDelayMs: 120 });
    await h.manager.startRun(
      makeActor(),
      { message: "Cek margin produk", mode: "FIXED" },
      { correlationId: "corr-timeout" },
    );
    await h.drain();

    expect(h.getRun()?.status).toBe("FAILED");
    expect(h.getRun()?.errorCode).toBe("INTERNAL_ERROR");
    expect(h.events.filter((e) => e.type === "error")).toHaveLength(1);
  });

  it("CP09-F01: reports a completed partial result when recommendations committed before timeout", async () => {
    const h = makeInMemoryHarness({
      executionBudgetMs: 25,
      catalogDelayMs: 120,
      completeTimeoutWithPersistedRecommendations: true,
    });
    await h.manager.startRun(
      makeActor(),
      { message: "Cek margin produk", mode: "FIXED" },
      { correlationId: "corr-persisted-timeout" },
    );

    await h.drain();

    expect(h.getRun()?.status).toBe("COMPLETED");
    expect(h.events.filter((event) => event.type === "error")).toHaveLength(0);
    const summary = h.events.find((event) => event.type === "response_summary");
    expect(summary?.payload.type).toBe("response_summary");
    if (summary?.payload.type === "response_summary") {
      expect(summary.payload.facts).toMatchObject({
        persistedRecommendations: true,
        analysisSummaryComplete: false,
      });
    }
    expect(h.auditEvents.map((event) => event.event)).toContain("AGENT_RUN_COMPLETED");
  });

  it("CP09-F02: includes a blocked live-workspace preflight in the execution budget", async () => {
    vi.useFakeTimers();
    let releasePreflight!: () => void;
    const liveWorkspaceGate = new Promise<void>((resolve) => {
      releasePreflight = resolve;
    });
    const h = makeInMemoryHarness({ executionBudgetMs: 25, liveWorkspaceGate });

    try {
      await h.manager.startRun(
        makeActor(),
        { message: "Cek margin produk", mode: "FIXED" },
        { correlationId: "corr-preflight-timeout" },
      );

      let settled = false;
      const drain = h.drain().finally(() => {
        settled = true;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(h.runRepo.readLiveWorkspaceResetState).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(26);
      expect(settled).toBe(true);
      releasePreflight();
      await drain;
      expect(h.getRun()?.status).toBe("FAILED");
      expect(h.catalogPort.listConnections).not.toHaveBeenCalled();
    } finally {
      releasePreflight();
      vi.useRealTimers();
    }
  });

  it("CP08-F08: clamps oversized error event messages to <= 500 characters safely", async () => {
    const oversizedMsg = "Kesalahan validasi panjang ".repeat(40);
    const h = makeInMemoryHarness({
      catalogError: new AppError({
        code: "VALIDATION_ERROR",
        message: oversizedMsg,
      }),
    });
    await h.manager.startRun(
      makeActor(),
      { message: "Cek margin produk", mode: "FIXED" },
      { correlationId: "corr-long-err" },
    );
    await h.drain();

    const errEvt = h.events.find((e) => e.type === "error");
    expect(errEvt?.payload.type).toBe("error");
    if (errEvt?.payload.type === "error") {
      expect(errEvt.payload.message.length).toBeLessThanOrEqual(500);
      expect(errEvt.payload.message.endsWith("...")).toBe(true);
    }
  });
});
