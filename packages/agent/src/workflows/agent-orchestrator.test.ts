import {
  AppError,
  DEFAULT_GEMINI_3_1_FLASH_LITE_PRICING,
  GeminiGatewayError,
  PINNED_GEMINI_MODEL_ID,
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
  type AgentRunScheduler,
  type AuditLogRepository,
  type GeminiConsentPersistencePort,
  type GeminiModelTurnResponse,
  type SettleGeminiCallBudgetInput,
  type UnitOfWork,
} from "@carilaba/domain";
import { describe, expect, it, vi } from "vitest";

import { AgentRunManager } from "../run-manager";

const WS_A = "20000000-0000-4000-8000-000000000001";
const USER_A = "10000000-0000-4000-8000-000000000001";

function makeActor(overrides: Partial<ActorContext> = {}): ActorContext {
  return {
    userId: USER_A,
    userEmail: "owner@demo.local",
    workspaceId: WS_A,
    workspaceName: "Toko Demo",
    isDemoWorkspace: true,
    resetEpoch: 1n,
    resetState: "ACTIVE",
    sessionId: "90000000-0000-4000-8000-000000000001",
    role: "OWNER",
    geminiConsentAt: new Date("2026-12-20T00:00:00.000Z"),
    geminiConsentRevokedAt: null,
    geminiConsentPolicyVersion: "2026-12",
    ...overrides,
  };
}

function makeOrchestratorHarness(options: {
  turns: readonly (GeminiModelTurnResponse | Error)[];
  initialConsentGranted?: boolean;
  revokeConsentAfterTurn?: number;
  dailyCap?: number;
  monthlyLimitMicroUsd?: bigint;
}) {
  const fixedNow = new Date("2026-12-21T08:00:00.000Z");
  let consentGranted = options.initialConsentGranted ?? true;
  let dailyCount = 0;
  const dailyCap = options.dailyCap ?? 40;
  let reservedMicroUsd = 0n;
  let actualMicroUsd = 0n;
  const monthlyLimit = options.monthlyLimitMicroUsd ?? 9_000_000n;
  let holdCount = 0;
  let settleCount = 0;
  let releaseCount = 0;
  let turnIndex = 0;
  let runSeq = 0;

  const runs = new Map<string, AgentRunDetailsRecord>();
  const eventsByRun = new Map<string, AgentEventDetailsRecord[]>();
  const tasks: Array<() => Promise<void>> = [];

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
        eventId: `80000000-0000-4000-8000-${String(runSeq).padStart(12, "0")}`,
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
      resetState: "ACTIVE" as const,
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
    failRunWithErrorEvent: vi.fn(async (input) => {
      const r = runs.get(input.runId);
      if (!r || !input.fromStatuses.includes(r.status)) return { transitioned: false };
      const list = eventsByRun.get(input.runId) ?? [];
      list.push({
        eventId: `81000000-0000-4000-8000-${String(list.length + 1).padStart(12, "0")}`,
        workspaceId: input.workspaceId,
        runId: input.runId,
        seq: list.length + 1,
        type: "error",
        schemaVersion: 1,
        payload: input.errorEvent,
        createdAt: input.endedAt,
      });
      eventsByRun.set(input.runId, list);
      runs.set(input.runId, {
        ...r,
        status: "FAILED",
        endedAt: input.endedAt,
        errorCode: input.errorCode,
      });
      return { transitioned: true };
    }),
    completeTimedOutRunWithPersistedRecommendations: vi.fn(async () => false),
    appendEvent: vi.fn(async (wsId, runId, payload: AgentEventPayload) => {
      const list = eventsByRun.get(runId) ?? [];
      const evt: AgentEventDetailsRecord = {
        eventId: `82000000-0000-4000-8000-${String(list.length + 1).padStart(12, "0")}`,
        workspaceId: wsId,
        runId,
        seq: list.length + 1,
        type: payload.type,
        schemaVersion: 1,
        payload,
        createdAt: fixedNow,
      };
      list.push(evt);
      eventsByRun.set(runId, list);
      return evt;
    }),
    listEventsPageAfterSeq: vi.fn(async (_ws, id) => {
      const list = eventsByRun.get(id) ?? [];
      return { events: list, nextSeq: list.length, hasMore: false };
    }),
    reapStaleActiveRunsAndCount: vi.fn(async () => ({ reapedRunIds: [], activeCount: 0 })),
  };

  const consentPort: GeminiConsentPersistencePort = {
    getLiveMembershipConsent: vi.fn(async () => ({
      workspaceId: WS_A,
      userId: USER_A,
      granted: consentGranted,
      grantedAt: consentGranted ? fixedNow : null,
      revokedAt: consentGranted ? null : fixedNow,
      policyVersion: "2026-12",
    })),
    updateMembershipConsent: vi.fn(),
  };

  const budgetLedgerPort: AgentBudgetLedgerPort = {
    consumeDailyPaidRunSlot: vi.fn(async () => {
      if (dailyCount >= dailyCap) {
        return {
          allowed: false,
          count: dailyCount,
          limit: dailyCap,
          retryAfterSeconds: 3600,
          dayKey: "2026-12-21",
        };
      }
      dailyCount += 1;
      return {
        allowed: true,
        count: dailyCount,
        limit: dailyCap,
        retryAfterSeconds: 0,
        dayKey: "2026-12-21",
      };
    }),
    reserveCallBudget: vi.fn(async (input) => {
      const nextCommitted = actualMicroUsd + reservedMicroUsd + input.reserveMicroUsd;
      if (nextCommitted > monthlyLimit) {
        throw new AppError({
          code: "BUDGET_LIMIT",
          message: "Batas anggaran bulan ini tercapai.",
        });
      }
      reservedMicroUsd += input.reserveMicroUsd;
      return {
        periodId: "p-1",
        ledgerEntryId: "l-res",
        reservedMicroUsd: input.reserveMicroUsd,
        committedAfterReserveMicroUsd: nextCommitted,
        earlyWarningTriggered: nextCommitted >= input.earlyWarningMicroUsd,
      };
    }),
    settleCallBudget: vi.fn(async (input: SettleGeminiCallBudgetInput) => {
      settleCount += 1;
      reservedMicroUsd =
        reservedMicroUsd >= input.reservedMicroUsd ? reservedMicroUsd - input.reservedMicroUsd : 0n;
      actualMicroUsd += input.actualMicroUsd;
      const releasedMicroUsd =
        input.reservedMicroUsd > input.actualMicroUsd
          ? input.reservedMicroUsd - input.actualMicroUsd
          : 0n;
      return {
        ledgerEntryId: "l-settle",
        actualMicroUsd: input.actualMicroUsd,
        releasedMicroUsd,
        committedAfterSettleMicroUsd: actualMicroUsd + reservedMicroUsd,
        earlyWarningTriggered: false,
        hardStopReached: actualMicroUsd + reservedMicroUsd >= monthlyLimit,
      };
    }),
    holdCallBudgetOnUnknownUsage: vi.fn(async () => {
      // Reserve stays locked (NEVER decremented to 0!)
      holdCount += 1;
    }),
    releasePreDispatchReservation: vi.fn(async (input) => {
      releaseCount += 1;
      reservedMicroUsd =
        reservedMicroUsd >= input.reservedMicroUsd ? reservedMicroUsd - input.reservedMicroUsd : 0n;
    }),
  };

  const gateway: AgentGeminiGatewayPort = {
    providerId: "gemini",
    modelId: PINNED_GEMINI_MODEL_ID,
    pricing: DEFAULT_GEMINI_3_1_FLASH_LITE_PRICING,
    generateTurn: vi.fn(async () => {
      const idx = turnIndex;
      turnIndex += 1;
      const item = options.turns[idx];
      if (options.revokeConsentAfterTurn === idx + 1) {
        consentGranted = false;
      }
      if (!item) {
        throw new Error(`Unexpected extra Gemini call #${idx + 1}`);
      }
      if (item instanceof Error) {
        throw item;
      }
      return item;
    }),
  };

  const catalogPort: AgentCatalogReadPort = {
    listCatalogProducts: vi.fn(async () => []),
    listConnections: vi.fn(async () => []),
    loadListingContexts: vi.fn(async () => new Map()),
  };
  const recommendationPort: AgentRecommendationPort = { generateRecommendations: vi.fn() };
  const rateLimiter: AgentRateLimiterPort = {
    consumeFixedWindow: vi.fn(async () => ({
      allowed: true,
      count: 1,
      limit: 15,
      retryAfterSeconds: 0,
      expiresAt: new Date(fixedNow.getTime() + 60_000),
    })),
  };
  const auditLogRepo: AuditLogRepository = {
    append: vi.fn(async (e) => ({ ...e, id: "aud-1", createdAt: fixedNow })),
    listByWorkspace: vi.fn(),
  };
  const unitOfWork: UnitOfWork = {
    runInTransaction: vi.fn(async (w) => w({ brand: "TransactionScope" })),
  };
  const scheduler: AgentRunScheduler = {
    schedule: (t) => tasks.push(t),
  };

  const manager = new AgentRunManager({
    runRepo,
    rateLimiter,
    auditLogRepo,
    unitOfWork,
    catalogPort,
    recommendationPort,
    proposalCreationPort: null,
    geminiGateway: gateway,
    consentPort,
    budgetLedgerPort,
    monthlyBudgetLimitMicroUsd: monthlyLimit,
    dailyPaidRunCap: dailyCap,
    scheduler,
    now: () => fixedNow,
  });

  return {
    manager,
    gateway,
    budgetLedgerPort,
    runs,
    eventsByRun,
    drain: async () => {
      while (tasks.length > 0) {
        const next = tasks.shift()!;
        await next();
      }
    },
    getStats: () => ({
      dailyCount,
      reservedMicroUsd,
      actualMicroUsd,
      holdCount,
      settleCount,
      releaseCount,
    }),
  };
}

describe("AGENT Mode Orchestrator: Budget, Consent, Grounding & Retry (CF07 / CF09 / C08)", () => {
  it("halts mid-run before turn 2 with CONSENT_REQUIRED when consent is revoked after turn 1 (CF07)", async () => {
    const harness = makeOrchestratorHarness({
      revokeConsentAfterTurn: 1,
      turns: [
        {
          modelId: PINNED_GEMINI_MODEL_ID,
          finishReason: "STOP",
          parts: [{ kind: "function_call", name: "get_products", args: {} }],
          usage: {
            inputTokens: 200,
            outputTokens: 50,
            thoughtsTokens: 10,
            totalBillableOutputTokens: 60,
            providerRequestId: "r-1",
          },
        },
        {
          modelId: PINNED_GEMINI_MODEL_ID,
          finishReason: "STOP",
          parts: [{ kind: "text", text: "Seharusnya tidak pernah dipanggil." }],
          usage: {
            inputTokens: 250,
            outputTokens: 40,
            thoughtsTokens: 0,
            totalBillableOutputTokens: 40,
            providerRequestId: "r-2",
          },
        },
      ],
    });

    const started = await harness.manager.startRun(
      makeActor(),
      { message: "Cek daftar produk saya", mode: "AGENT" },
      { correlationId: "corr-cf07" },
    );
    await harness.drain();

    // Only 1 outbound Gemini call happened; turn 2 was blocked by live DB consent check!
    expect(harness.gateway.generateTurn).toHaveBeenCalledTimes(1);
    const run = harness.runs.get(started.runId);
    expect(run?.status).toBe("FAILED");
    expect(run?.errorCode).toBe("CONSENT_REQUIRED");
  });

  it("retains reserved micro-USD via HOLD on timeout/unknown usage (CF09) and enforces $9 hard stop", async () => {
    const harness = makeOrchestratorHarness({
      monthlyLimitMicroUsd: 2_500n, // Enough for 1 reserve (~1.5k micro-USD), blocks 2nd
      turns: [
        new GeminiGatewayError({
          code: "MODEL_UNAVAILABLE",
          message: "Timeout 10s",
          dispatchMayHaveOccurred: true,
        }),
      ],
    });

    const first = await harness.manager.startRun(
      makeActor(),
      { message: "Analisis margin produk saya", mode: "AGENT" },
      { correlationId: "corr-hold-1" },
    );
    await harness.drain();

    const statsAfterFirst = harness.getStats();
    expect(statsAfterFirst.holdCount).toBe(1);
    expect(statsAfterFirst.releaseCount).toBe(0);
    expect(statsAfterFirst.reservedMicroUsd).toBeGreaterThan(0n);
    expect(harness.runs.get(first.runId)?.status).toBe("FAILED");

    // Second run tries to reserve -> blocked by BUDGET_LIMIT because held reserve was NOT released as 0!
    const second = await harness.manager.startRun(
      makeActor(),
      { message: "Analisis margin produk saya lagi", mode: "AGENT" },
      { correlationId: "corr-hold-2" },
    );
    await harness.drain();

    expect(harness.gateway.generateTurn).toHaveBeenCalledTimes(1);
    expect(harness.runs.get(second.runId)?.errorCode).toBe("BUDGET_LIMIT");
  });

  it("enforces daily paid-run cap while C01 greetings consume 0 daily slots and 0 Gemini calls", async () => {
    const harness = makeOrchestratorHarness({
      dailyCap: 1,
      turns: [
        {
          modelId: PINNED_GEMINI_MODEL_ID,
          finishReason: "STOP",
          parts: [{ kind: "text", text: "Semua produk aktif sudah dicek." }],
          usage: {
            inputTokens: 150,
            outputTokens: 30,
            thoughtsTokens: 0,
            totalBillableOutputTokens: 30,
            providerRequestId: "r-ok",
          },
        },
      ],
    });

    // Greeting (C01) in AGENT mode consumes 0 daily paid slots & 0 Gemini calls
    const greetRun = await harness.manager.startRun(
      makeActor(),
      { message: "Halo", mode: "AGENT" },
      { correlationId: "corr-greet" },
    );
    await harness.drain();
    expect(harness.getStats().dailyCount).toBe(0);
    expect(harness.gateway.generateTurn).toHaveBeenCalledTimes(0);
    expect(harness.runs.get(greetRun.runId)?.status).toBe("COMPLETED");

    // 1st real paid run succeeds and consumes slot 1/1
    await harness.manager.startRun(
      makeActor(),
      { message: "Cek produk toko saya", mode: "AGENT" },
      { correlationId: "corr-paid-1" },
    );
    await harness.drain();
    expect(harness.getStats().dailyCount).toBe(1);

    // 2nd paid run is blocked synchronously with 429 BUDGET_LIMIT before creating a run
    await expect(
      harness.manager.startRun(
        makeActor(),
        { message: "Cek margin lagi", mode: "AGENT" },
        { correlationId: "corr-paid-2" },
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof AppError && err.code === "BUDGET_LIMIT" && err.statusCode === 429,
    );
  });

  it("intercepts hallucinated business numbers from model prose (C08) and emits deterministic grounded fallback", async () => {
    const harness = makeOrchestratorHarness({
      turns: [
        {
          modelId: PINNED_GEMINI_MODEL_ID,
          finishReason: "STOP",
          parts: [{ kind: "function_call", name: "get_products", args: {} }],
          usage: {
            inputTokens: 180,
            outputTokens: 40,
            thoughtsTokens: 0,
            totalBillableOutputTokens: 40,
            providerRequestId: "r-1",
          },
        },
        {
          modelId: PINNED_GEMINI_MODEL_ID,
          finishReason: "STOP",
          parts: [
            {
              kind: "text",
              // Hallucinated Rp999.000 & 88% not present in any tool result!
              text: "Keuntungan pasti Anda akan naik menjadi Rp999.000 dengan margin 88%.",
            },
          ],
          usage: {
            inputTokens: 220,
            outputTokens: 50,
            thoughtsTokens: 0,
            totalBillableOutputTokens: 50,
            providerRequestId: "r-2",
          },
        },
      ],
    });

    const started = await harness.manager.startRun(
      makeActor(),
      { message: "Cek daftar produk saya", mode: "AGENT" },
      { correlationId: "corr-c08" },
    );
    await harness.drain();

    const events = harness.eventsByRun.get(started.runId) ?? [];
    const summary = events.find((e) => e.type === "response_summary");
    expect(summary?.payload.type).toBe("response_summary");
    if (summary?.payload.type === "response_summary") {
      expect(summary.payload.body).not.toContain("999.000");
      expect(summary.payload.body).not.toContain("88%");
      expect(summary.payload.facts.fallbackGroundedRendererUsed).toBe(true);
    }
  });
});
