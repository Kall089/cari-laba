import {
  AGENT_EVENT_SCHEMA_VERSION,
  AGENT_MODE_PROMPT_VERSION,
  AGENT_RUN_EXECUTION_BUDGET_MS,
  AGENT_RUN_MAX_CONCURRENT_ACTIVE,
  AGENT_RUN_RATE_LIMIT_MAX_REQUESTS,
  AGENT_RUN_RATE_LIMIT_WINDOW_MS,
  AGENT_RUN_STALE_ACTIVE_THRESHOLD_MS,
  agentConversationIdParamSchema,
  agentConversationStateSchema,
  agentRunIdParamSchema,
  AppError,
  assertOwnerRole,
  assertWorkspaceActiveForMutation,
  createAgentRunRequestSchema,
  DEFAULT_AGENT_CONVERSATIONS_LIMIT,
  DEFAULT_AGENT_EVENTS_PAGE_LIMIT,
  DEFAULT_GEMINI_BILLING_PROJECT,
  FIXED_WORKFLOW_PROMPT_VERSION,
  fromZodError,
  GEMINI_DAILY_PAID_RUN_CAP,
  GEMINI_MONTHLY_EARLY_WARNING_MICROUSD,
  GEMINI_MONTHLY_HARD_STOP_MICROUSD,
  isGeminiConsentActive,
  MAX_AGENT_CONVERSATIONS_LIMIT,
  MAX_AGENT_EVENTS_PAGE_LIMIT,
  PINNED_GEMINI_MODEL_ID,
  toAppError,
  type ActorContext,
  type AgentActivityReadPort,
  type AgentBudgetLedgerPort,
  type AgentCatalogReadPort,
  type AgentCompactedMemory,
  type AgentConversationDetailDto,
  type AgentConversationTurnRecord,
  type AgentCostConfigReadPort,
  type AgentGeminiGatewayPort,
  type AgentProposalReadPort,
  type AgentRateLimiterPort,
  type AgentRecommendationPort,
  type AgentRunPersistencePort,
  type AgentRunScheduler,
  type AgentSalesReadPort,
  type AuditLogRepository,
  type CreateAgentRunRequest,
  type CreateAgentRunResponseDto,
  type GeminiConsentPersistencePort,
  type ListAgentConversationsQuery,
  type ListAgentConversationsResponseDto,
  type ListAgentRunEventsQuery,
  type ListAgentRunEventsResponseDto,
  type MvpToolName,
  type ProposalCreationPort,
  type UnitOfWork,
} from "@carilaba/domain";

import { updateCompactedConversationMemory } from "./gemini/context-budget";
import { requiresOutboundGeminiCall } from "./gemini/context-builder";
import { sanitizeUserMessageForStorage } from "./validator/templates-and-grounding";
import {
  executeAgentWorkflow,
  type AgentWorkflowUsageTelemetry,
} from "./workflows/agent-orchestrator";
import { executeFixedWorkflow } from "./workflows/margin-review";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ERROR_EVENT_MESSAGE_LENGTH = 500;

function toNullableUuid(value: string): string | null {
  return UUID_PATTERN.test(value) ? value : null;
}

function clampErrorEventMessage(raw: string): string {
  const normalized = raw.replace(/[\r\n\t]+/g, " ").trim();
  if (normalized.length === 0) {
    return "Terjadi kesalahan saat memproses permintaan Agent.";
  }
  if (normalized.length <= MAX_ERROR_EVENT_MESSAGE_LENGTH) {
    return normalized;
  }
  return `${normalized.slice(0, MAX_ERROR_EVENT_MESSAGE_LENGTH - 3).trimEnd()}...`;
}

export interface AgentRunManagerDependencies {
  readonly runRepo: AgentRunPersistencePort;
  readonly rateLimiter: AgentRateLimiterPort;
  readonly auditLogRepo: AuditLogRepository;
  readonly unitOfWork: UnitOfWork;
  readonly catalogPort: AgentCatalogReadPort;
  readonly recommendationPort: AgentRecommendationPort;
  /**
   * Optional CORE-09 Proposal creation port (`DG-CORE-07-C` / `DG-CORE-08-C`).
   * Bound to `null` before CORE-09 implements `ProposalService`.
   */
  readonly proposalCreationPort: ProposalCreationPort | null;
  /**
   * CORE-08 Gemini gateway (`ADR-009` `DG-CORE-08-D`).
   * Bound to `null` when `GEMINI_API_KEY` is unconfigured (fails closed `503 MODEL_UNAVAILABLE`).
   */
  readonly geminiGateway: AgentGeminiGatewayPort | null;
  readonly scheduler: AgentRunScheduler;
  /** Optional CORE-08 live DB membership consent port (`CF07`); falls back to `ActorContext` when omitted. */
  readonly consentPort?: GeminiConsentPersistencePort | null;
  /** Required for `AGENT` mode outbound Gemini calls (`ADR-009` `DG-CORE-08-A`, fail-closed when null). */
  readonly budgetLedgerPort?: AgentBudgetLedgerPort | null;
  readonly salesPort?: AgentSalesReadPort | null;
  readonly costConfigPort?: AgentCostConfigReadPort | null;
  readonly proposalReadPort?: AgentProposalReadPort | null;
  readonly activityPort?: AgentActivityReadPort | null;
  readonly billingProject?: string;
  readonly dailyPaidRunCap?: number;
  readonly monthlyBudgetLimitMicroUsd?: bigint;
  readonly monthlyEarlyWarningMicroUsd?: bigint;
  readonly now?: () => Date;
  readonly executionBudgetMs?: number;
  readonly staleActiveThresholdMs?: number;
}

/**
 * CORE-07 Agent Run Lifecycle Manager (`T-CORE-07-AI`, `ADR-008`, hardened in `CP-06`).
 *
 * Guarantees:
 * - Zero Next.js, Prisma, Redis, or Gemini SDK dependencies.
 * - Workspace/Owner identity derived strictly from server `ActorContext`.
 * - Mode Resolution Gate D: `AGENT` without consent -> `403 CONSENT_REQUIRED`;
 *   `AGENT` with consent when `geminiGateway === null` -> `503 MODEL_UNAVAILABLE` (0 runs created).
 * - Atomic PostgreSQL rate limiter (`15 req/min/user`, fail-closed) -> `429 RATE_LIMITED` + `Retry-After`.
 * - Atomic per-user concurrency guard (max 2 active `QUEUED|RUNNING` runs across workspaces,
 *   excluding `WAITING_CLARIFICATION`) + race-safe stale-run recovery (`>60s`) inside ONE transaction.
 * - Live workspace `resetState` / `resetEpoch` revalidation before business execution (`CP06-F06`).
 * - Cooperative `AbortController` + PostgreSQL `agent_runs` `FOR UPDATE` transactional fencing
 *   so timed-out/failed runs cannot commit late recommendations (`CP06-F05`).
 * - Atomic `failRunWithErrorEvent` + strict CAS return checking so terminal runs never receive
 *   duplicate error events or misleading audit logs (`CP06-F02`, `CP06-F03`).
 */
export class AgentRunManager {
  private readonly runRepo: AgentRunPersistencePort;
  private readonly rateLimiter: AgentRateLimiterPort;
  private readonly auditLogRepo: AuditLogRepository;
  private readonly unitOfWork: UnitOfWork;
  private readonly catalogPort: AgentCatalogReadPort;
  private readonly recommendationPort: AgentRecommendationPort;
  private readonly proposalCreationPort: ProposalCreationPort | null;
  private readonly geminiGateway: AgentGeminiGatewayPort | null;
  private readonly scheduler: AgentRunScheduler;
  private readonly consentPort: GeminiConsentPersistencePort | null;
  private readonly budgetLedgerPort: AgentBudgetLedgerPort | null;
  private readonly salesPort: AgentSalesReadPort | null;
  private readonly costConfigPort: AgentCostConfigReadPort | null;
  private readonly proposalReadPort: AgentProposalReadPort | null;
  private readonly activityPort: AgentActivityReadPort | null;
  private readonly billingProject: string;
  private readonly dailyPaidRunCap: number;
  private readonly monthlyBudgetLimitMicroUsd: bigint;
  private readonly monthlyEarlyWarningMicroUsd: bigint;
  private readonly now: () => Date;
  private readonly executionBudgetMs: number;
  private readonly staleActiveThresholdMs: number;

  constructor(deps: AgentRunManagerDependencies) {
    this.runRepo = deps.runRepo;
    this.rateLimiter = deps.rateLimiter;
    this.auditLogRepo = deps.auditLogRepo;
    this.unitOfWork = deps.unitOfWork;
    this.catalogPort = deps.catalogPort;
    this.recommendationPort = deps.recommendationPort;
    this.proposalCreationPort = deps.proposalCreationPort;
    this.geminiGateway = deps.geminiGateway;
    this.scheduler = deps.scheduler;
    this.consentPort = deps.consentPort ?? null;
    this.budgetLedgerPort = deps.budgetLedgerPort ?? null;
    this.salesPort = deps.salesPort ?? null;
    this.costConfigPort = deps.costConfigPort ?? null;
    this.proposalReadPort = deps.proposalReadPort ?? null;
    this.activityPort = deps.activityPort ?? null;
    this.billingProject = deps.billingProject ?? DEFAULT_GEMINI_BILLING_PROJECT;
    this.dailyPaidRunCap = deps.dailyPaidRunCap ?? GEMINI_DAILY_PAID_RUN_CAP;
    this.monthlyBudgetLimitMicroUsd =
      deps.monthlyBudgetLimitMicroUsd ?? GEMINI_MONTHLY_HARD_STOP_MICROUSD;
    this.monthlyEarlyWarningMicroUsd =
      deps.monthlyEarlyWarningMicroUsd ?? GEMINI_MONTHLY_EARLY_WARNING_MICROUSD;
    this.now = deps.now ?? (() => new Date());
    this.executionBudgetMs = deps.executionBudgetMs ?? AGENT_RUN_EXECUTION_BUDGET_MS;
    this.staleActiveThresholdMs =
      deps.staleActiveThresholdMs ?? AGENT_RUN_STALE_ACTIVE_THRESHOLD_MS;
  }

  private async verifyLiveWorkspaceForExecution(actor: ActorContext): Promise<void> {
    let liveState;
    try {
      liveState = await this.runRepo.readLiveWorkspaceResetState(actor.workspaceId);
    } catch {
      throw new AppError({
        code: "INTERNAL_ERROR",
        message: "Gagal memverifikasi status workspace sebelum eksekusi Agent.",
      });
    }

    if (!liveState) {
      throw new AppError({
        code: "NOT_FOUND",
        message: "Workspace tidak ditemukan atau tidak lagi tersedia.",
      });
    }

    if (liveState.resetState === "RESETTING") {
      throw new AppError({
        code: "RESET_BUSY",
        message: "Workspace sedang dalam proses reset. Eksekusi Agent dihentikan.",
      });
    }

    if (liveState.resetState === "RESET_FAILED") {
      throw new AppError({
        code: "RESET_FAILED",
        message: "Workspace diblokir karena reset sebelumnya belum selesai.",
      });
    }

    if (liveState.resetEpoch !== actor.resetEpoch) {
      throw new AppError({
        code: "RESET_EPOCH_MISMATCH",
        message: "Data workspace telah di-reset sejak permintaan dikirim. Mulai permintaan baru.",
      });
    }
  }

  public async startRun(
    actor: ActorContext,
    rawRequest: unknown,
    options: { readonly correlationId: string },
  ): Promise<CreateAgentRunResponseDto> {
    assertOwnerRole(actor);
    assertWorkspaceActiveForMutation(actor);

    const parsedBody = createAgentRunRequestSchema.safeParse(rawRequest);
    if (!parsedBody.success) {
      throw fromZodError(parsedBody.error, "Permintaan Agent tidak valid.");
    }
    const request = parsedBody.data;

    const now = this.now();
    let agentRequiresLlm = false;

    // Mode Resolution Gate (`ADR-008` Gate D & `ADR-009` CORE-08): fail closed BEFORE creating any run.
    if (request.mode === "AGENT") {
      if (this.consentPort) {
        const liveConsent = await this.consentPort.getLiveMembershipConsent(
          actor.workspaceId,
          actor.userId,
        );
        if (!liveConsent || !liveConsent.granted) {
          throw new AppError({
            code: "CONSENT_REQUIRED",
            message:
              "Persetujuan penggunaan AI (Gemini) belum diberikan atau telah dicabut. Aktifkan persetujuan terlebih dahulu atau gunakan mode Terpandu (FIXED).",
          });
        }
      } else if (!isGeminiConsentActive(actor)) {
        throw new AppError({
          code: "CONSENT_REQUIRED",
          message:
            "Persetujuan penggunaan AI (Gemini) belum diberikan atau telah dicabut. Aktifkan persetujuan terlebih dahulu atau gunakan mode Terpandu (FIXED).",
        });
      }

      if (this.geminiGateway === null) {
        throw new AppError({
          code: "MODEL_UNAVAILABLE",
          message:
            "Mode AI (Gemini) belum dikonfigurasi pada environment ini. Gunakan mode Terpandu (FIXED) untuk menjalankan analisis deterministik.",
        });
      }

      if (this.budgetLedgerPort === null) {
        throw new AppError({
          code: "MODEL_UNAVAILABLE",
          message:
            "Layanan pencatatan anggaran AI belum tersedia (fail-closed). Gunakan mode Terpandu (FIXED).",
        });
      }

      if (
        this.geminiGateway.modelId !== PINNED_GEMINI_MODEL_ID ||
        this.geminiGateway.pricing.modelId !== PINNED_GEMINI_MODEL_ID ||
        this.geminiGateway.pricing.status !== "APPROVED"
      ) {
        throw new AppError({
          code: "MODEL_UNAVAILABLE",
          message:
            "Konfigurasi model atau tarif Gemini tidak sesuai kebijakan pin. Gunakan mode Terpandu (FIXED).",
        });
      }

      if (this.geminiGateway.isCircuitOpen?.()) {
        throw new AppError({
          code: "MODEL_UNAVAILABLE",
          message:
            "Layanan AI (Gemini) sedang dalam masa pemulihan gangguan (circuit breaker terbuka). Gunakan mode Terpandu (FIXED).",
        });
      }

      agentRequiresLlm = requiresOutboundGeminiCall(request).requiresLlm;
    }

    // Atomic PostgreSQL fixed-window rate limiter (15 req/min/user, fail-closed).
    const rateLimitResult = await this.rateLimiter.consumeFixedWindow({
      key: `agent:runs:user:${actor.userId}`,
      limit: AGENT_RUN_RATE_LIMIT_MAX_REQUESTS,
      windowMs: AGENT_RUN_RATE_LIMIT_WINDOW_MS,
      now,
    });
    if (!rateLimitResult.allowed) {
      throw new AppError({
        code: "RATE_LIMITED",
        message: "Batas permintaan Agent (15 per menit) telah tercapai. Silakan coba lagi nanti.",
        retryAfter: rateLimitResult.retryAfterSeconds,
      });
    }

    const sanitizedContext: Record<string, unknown> = {
      resetEpoch: actor.resetEpoch.toString(10),
      workflowType:
        request.mode === "AGENT"
          ? agentRequiresLlm
            ? "agent_gemini"
            : "agent_local_fastpath"
          : (request.workflow?.type ?? "local_router"),
      correlationId: options.correlationId,
      ...(request.conversationId ? { conversationId: request.conversationId } : {}),
      ...(request.workflow?.replyToRunId ? { replyToRunId: request.workflow.replyToRunId } : {}),
      ...(request.previousRunId ? { previousRunId: request.previousRunId } : {}),
    };

    const sanitizedUserMessage = sanitizeUserMessageForStorage(request.message);

    // CP06-F01 & PHD-09: Stale reaping, global per-user active cap (max 2), live workspace check,
    // replyToRunId supersede, QUEUED run + seq=1 event, AND daily paid-run slot consumption execute
    // inside ONE atomic transaction so rejected pre-run requests NEVER burn a daily Gemini slot.
    const created = await this.unitOfWork.runInTransaction(async (tx) => {
      const run = await this.runRepo.createRunWithInitialEvent(
        {
          workspaceId: actor.workspaceId,
          userId: actor.userId,
          mode: request.mode,
          modelId:
            request.mode === "AGENT" && agentRequiresLlm && this.geminiGateway
              ? this.geminiGateway.modelId
              : null,
          userMessage: sanitizedUserMessage,
          conversationId: request.conversationId,
          conversationTitle: sanitizedUserMessage,
          promptVersion:
            request.mode === "AGENT" ? AGENT_MODE_PROMPT_VERSION : FIXED_WORKFLOW_PROMPT_VERSION,
          sanitizedContext,
          initialProgressEvent: {
            type: "progress",
            schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
            stage: "plan",
            status: "running",
            message:
              request.mode === "AGENT"
                ? "Permintaan diterima dan masuk antrean Agent AI."
                : "Permintaan diterima dan masuk antrean alur terpandu.",
          },
          replyToRunId: request.workflow?.replyToRunId,
          previousRunId: request.previousRunId,
          expectedResetEpoch: actor.resetEpoch,
          maxActiveRunsPerUser: AGENT_RUN_MAX_CONCURRENT_ACTIVE,
          staleActiveThresholdMs: this.staleActiveThresholdMs,
          now,
        },
        tx,
      );

      // Consume daily paid-run slot (40/UTC day) ONLY after concurrency/reset/replyToRunId pass (`PHD-09`, `GEMINI_BUDGET.md §1.2`).
      if (request.mode === "AGENT" && agentRequiresLlm && this.budgetLedgerPort !== null) {
        const dailySlot = await this.budgetLedgerPort.consumeDailyPaidRunSlot(
          {
            billingProject: this.billingProject,
            dailyCap: this.dailyPaidRunCap,
            now,
          },
          tx,
        );
        if (!dailySlot.allowed) {
          throw new AppError({
            code: "BUDGET_LIMIT",
            message:
              "Kuota harian penggunaan AI telah tercapai. Kamu tetap bisa menggunakan analisis terpandu (Tanpa AI).",
            retryAfter: dailySlot.retryAfterSeconds,
          });
        }
      }

      await this.auditLogRepo.append(
        {
          workspaceId: actor.workspaceId,
          actorType: "USER",
          actorId: actor.userId,
          event: "AGENT_RUN_STARTED",
          entityType: "agent_run",
          entityId: run.run.id,
          proposalId: null,
          executionId: null,
          version: null,
          payloadRedacted: {
            mode: request.mode,
            modelId: run.run.modelId,
            workflowType: sanitizedContext.workflowType,
            action: request.workflow?.action ?? null,
            supersededRunId: run.supersededRunId,
            reapedStaleRunCount: run.reapedRunIds.length,
          },
          correlationId: toNullableUuid(options.correlationId),
          resetEpoch: actor.resetEpoch,
        },
        tx,
      );

      return run;
    });

    const resolvedConversationId = created.conversationId ?? created.run.conversationId ?? null;
    const effectiveSanitizedContext: Record<string, unknown> = {
      ...sanitizedContext,
      ...(resolvedConversationId ? { conversationId: resolvedConversationId } : {}),
    };

    // Post-commit best-effort async dispatch (`DG-CORE-07-E`).
    let responseStatus = created.run.status;
    try {
      this.scheduler.schedule(async () => {
        await this.executeQueuedRun(
          actor,
          created.run.id,
          request,
          options.correlationId,
          effectiveSanitizedContext,
          created.parentClarificationContext ?? null,
          created.priorConversationTurns ?? [],
          resolvedConversationId,
          created.compactedMemory ?? null,
        );
      });
    } catch {
      const failTime = this.now();
      const safeEnd =
        failTime.getTime() < created.run.startedAt.getTime() ? created.run.startedAt : failTime;
      const failResult = await this.runRepo
        .failRunWithErrorEvent({
          workspaceId: actor.workspaceId,
          runId: created.run.id,
          fromStatuses: ["QUEUED", "RUNNING"],
          errorEvent: {
            type: "error",
            schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
            code: "INTERNAL_ERROR",
            message: "Gagal menjadwalkan eksekusi Agent. Silakan coba lagi.",
            retryable: true,
            fallbackAvailable: true,
          },
          endedAt: safeEnd,
          errorCode: "INTERNAL_ERROR",
        })
        .catch(() => ({ transitioned: false }));

      if (failResult.transitioned) {
        responseStatus = "FAILED";
        await this.auditLogRepo
          .append({
            workspaceId: actor.workspaceId,
            actorType: "SYSTEM",
            actorId: actor.userId,
            event: "AGENT_RUN_FAILED",
            entityType: "agent_run",
            entityId: created.run.id,
            proposalId: null,
            executionId: null,
            version: null,
            payloadRedacted: {
              mode: request.mode,
              errorCode: "INTERNAL_ERROR",
              toolCallCount: 0,
              failurePhase: "SCHEDULER_DISPATCH",
            },
            correlationId: toNullableUuid(options.correlationId),
            resetEpoch: actor.resetEpoch,
          })
          .catch(() => undefined);
      } else {
        const currentRun = await this.runRepo
          .findRunById(actor.workspaceId, created.run.id)
          .catch(() => null);
        if (currentRun) {
          responseStatus = currentRun.status;
        }
      }
    }

    return {
      runId: created.run.id,
      ...(resolvedConversationId ? { conversationId: resolvedConversationId } : {}),
      status: responseStatus,
    };
  }

  public async executeQueuedRun(
    actor: ActorContext,
    runId: string,
    request: CreateAgentRunRequest,
    correlationId: string,
    initialSanitizedContext: Readonly<Record<string, unknown>> = {
      resetEpoch: actor.resetEpoch.toString(10),
      workflowType: request.workflow?.type ?? "local_router",
      correlationId,
      ...(request.conversationId ? { conversationId: request.conversationId } : {}),
      ...(request.workflow?.replyToRunId ? { replyToRunId: request.workflow.replyToRunId } : {}),
      ...(request.previousRunId ? { previousRunId: request.previousRunId } : {}),
    },
    priorClarificationContext: Readonly<Record<string, unknown>> | null = null,
    priorConversationTurns: readonly AgentConversationTurnRecord[] = [],
    conversationId: string | null = null,
    persistedCompactedMemory: AgentCompactedMemory | null = null,
  ): Promise<void> {
    const startedAt = this.now();
    const claimed = await this.runRepo.claimQueuedRun(actor.workspaceId, runId, startedAt);
    if (!claimed) {
      return;
    }

    const toolCallRecords: Array<{
      readonly toolName: MvpToolName;
      readonly status: "done" | "failed";
      readonly at: string;
    }> = [];
    let latestAgentTelemetry: AgentWorkflowUsageTelemetry | null = null;
    let latestAssistantPreview: string | null = null;
    const capturePreviewFromEvent = (
      payload: Parameters<AgentRunPersistencePort["appendEvent"]>[2],
    ) => {
      if (payload.type === "response_summary") {
        latestAssistantPreview = payload.body || payload.title;
      } else if (payload.type === "clarification") {
        latestAssistantPreview = payload.question;
      } else if (payload.type === "proposal_ref") {
        latestAssistantPreview = `Draf proposal untuk ${payload.itemCount} listing siap ditinjau`;
      }
    };
    const buildPersistedRunUsage = (
      endedAt: Date,
      finalStatus: string,
      errorCode: string | null = null,
    ): {
      readonly inputTokens: number | null;
      readonly outputTokens: number | null;
      readonly usage: Readonly<Record<string, unknown>>;
    } => {
      const latencyMs = Math.max(0, endedAt.getTime() - startedAt.getTime());
      return {
        inputTokens: latestAgentTelemetry ? latestAgentTelemetry.inputTokens : null,
        outputTokens: latestAgentTelemetry ? latestAgentTelemetry.outputTokens : null,
        usage: {
          mode: request.mode,
          finalStatus,
          latencyMs,
          toolCallCount: toolCallRecords.length,
          modelCallsUsed: latestAgentTelemetry?.modelCallsUsed ?? 0,
          reservedMicroUsd: latestAgentTelemetry?.reservedMicroUsd ?? "0",
          settledMicroUsd: latestAgentTelemetry?.settledMicroUsd ?? "0",
          heldMicroUsd: latestAgentTelemetry?.heldMicroUsd ?? "0",
          earlyWarningTriggered: latestAgentTelemetry?.earlyWarningTriggered ?? false,
          validationOutcome:
            latestAgentTelemetry?.validationOutcome ??
            (errorCode
              ? "failed"
              : request.mode === "FIXED"
                ? "deterministic_fixed"
                : "local_short_circuit"),
          ...(errorCode ? { errorCode } : {}),
        },
      };
    };

    const deadlineMs = startedAt.getTime() + this.executionBudgetMs;
    const abortController = new AbortController();
    let timerHandle: ReturnType<typeof setTimeout> | null = null;
    let finalized = false;
    let executionTimedOut = false;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timerHandle = setTimeout(() => {
        executionTimedOut = true;
        abortController.abort();
        reject(
          new AppError({
            code: "INTERNAL_ERROR",
            message: "Batas waktu eksekusi Agent (30 detik) terlampaui.",
          }),
        );
      }, this.executionBudgetMs);
    });

    const checkDeadline = (): void => {
      if (abortController.signal.aborted || this.now().getTime() > deadlineMs) {
        if (!abortController.signal.aborted) {
          abortController.abort();
        }
        throw new AppError({
          code: "INTERNAL_ERROR",
          message: "Batas waktu eksekusi Agent (30 detik) terlampaui.",
        });
      }
    };

    try {
      // CP06-F06: Revalidate authoritative workspace reset state & epoch before any business work.
      await Promise.race([this.verifyLiveWorkspaceForExecution(actor), timeoutPromise]);
      checkDeadline();

      const runWorkflowPromise =
        request.mode === "AGENT"
          ? (() => {
              if (!this.geminiGateway || !this.budgetLedgerPort) {
                return Promise.reject(
                  new AppError({
                    code: "MODEL_UNAVAILABLE",
                    message:
                      "Layanan AI atau ledger anggaran tidak tersedia saat eksekusi dimulai. Gunakan mode Terpandu (FIXED).",
                  }),
                );
              }
              return executeAgentWorkflow({
                actor,
                runId,
                request,
                priorClarificationContext,
                priorConversationTurns,
                persistedCompactedMemory,
                correlationId,
                gateway: this.geminiGateway,
                budgetLedger: this.budgetLedgerPort,
                consentPort: this.consentPort,
                catalogPort: this.catalogPort,
                salesPort: this.salesPort,
                costConfigPort: this.costConfigPort,
                recommendationPort: this.recommendationPort,
                proposalReadPort: this.proposalReadPort,
                proposalCreationPort: this.proposalCreationPort,
                activityPort: this.activityPort,
                billingProject: this.billingProject,
                monthlyLimitMicroUsd: this.monthlyBudgetLimitMicroUsd,
                earlyWarningMicroUsd: this.monthlyEarlyWarningMicroUsd,
                emitEvent: async (payload) => {
                  checkDeadline();
                  capturePreviewFromEvent(payload);
                  await this.runRepo.appendEvent(actor.workspaceId, runId, payload);
                },
                recordToolCall: (toolName, status) => {
                  toolCallRecords.push({
                    toolName,
                    status,
                    at: this.now().toISOString(),
                  });
                },
                checkDeadline,
                signal: abortController.signal,
                verifyWorkspaceActive: () => this.verifyLiveWorkspaceForExecution(actor),
                onTelemetrySnapshot: (snapshot) => {
                  latestAgentTelemetry = snapshot;
                },
                now: this.now,
              });
            })()
          : executeFixedWorkflow({
              actor,
              runId,
              request,
              correlationId,
              catalogPort: this.catalogPort,
              recommendationPort: this.recommendationPort,
              proposalCreationPort: this.proposalCreationPort,
              emitEvent: async (payload) => {
                checkDeadline();
                capturePreviewFromEvent(payload);
                await this.runRepo.appendEvent(actor.workspaceId, runId, payload);
              },
              recordToolCall: (toolName, status) => {
                toolCallRecords.push({
                  toolName,
                  status,
                  at: this.now().toISOString(),
                });
              },
              checkDeadline,
              signal: abortController.signal,
              verifyWorkspaceActive: () => this.verifyLiveWorkspaceForExecution(actor),
            });

      const outcome = await Promise.race([runWorkflowPromise, timeoutPromise]);

      const finishedAt = this.now();
      const safeEndedAt = finishedAt.getTime() < startedAt.getTime() ? startedAt : finishedAt;
      const persistedUsage = buildPersistedRunUsage(safeEndedAt, outcome.finalStatus);

      let transitioned: boolean;
      const conversationStatePatch =
        "conversationState" in outcome && outcome.conversationState
          ? { conversationState: outcome.conversationState }
          : {};
      if (outcome.finalStatus === "WAITING_CLARIFICATION") {
        // CP06-F07: Preserve prior sanitizedContext and pin trusted resetEpoch separately.
        const mergedContext: Record<string, unknown> = {
          ...initialSanitizedContext,
          ...(outcome.clarificationContext ?? {}),
          ...conversationStatePatch,
          resetEpoch: actor.resetEpoch.toString(10),
        };
        transitioned = await this.runRepo.transitionRunStatus({
          workspaceId: actor.workspaceId,
          runId,
          fromStatuses: ["RUNNING"],
          toStatus: "WAITING_CLARIFICATION",
          endedAt: null,
          toolCallRecords,
          sanitizedContext: mergedContext,
          inputTokens: persistedUsage.inputTokens,
          outputTokens: persistedUsage.outputTokens,
          usage: persistedUsage.usage,
        });
      } else {
        const mergedContext: Record<string, unknown> | undefined =
          "conversationState" in outcome && outcome.conversationState
            ? {
                ...initialSanitizedContext,
                ...conversationStatePatch,
                resetEpoch: actor.resetEpoch.toString(10),
              }
            : undefined;
        transitioned = await this.runRepo.transitionRunStatus({
          workspaceId: actor.workspaceId,
          runId,
          fromStatuses: ["RUNNING"],
          toStatus: "COMPLETED",
          endedAt: safeEndedAt,
          toolCallRecords,
          ...(mergedContext ? { sanitizedContext: mergedContext } : {}),
          inputTokens: persistedUsage.inputTokens,
          outputTokens: persistedUsage.outputTokens,
          usage: persistedUsage.usage,
        });
      }

      finalized = true;

      // CP06-F03: Emit completion audit log ONLY when CAS actually won the lifecycle transition.
      if (transitioned) {
        if (conversationId && this.runRepo.updateConversationAfterRun) {
          const parsedOutcomeState =
            "conversationState" in outcome
              ? agentConversationStateSchema.safeParse(outcome.conversationState)
              : null;
          const outcomeState = parsedOutcomeState?.success ? parsedOutcomeState.data : null;
          const previewText =
            outcomeState?.lastSummaryExcerpt ??
            latestAssistantPreview ??
            (outcome.finalStatus === "WAITING_CLARIFICATION"
              ? "Menunggu klarifikasi Anda"
              : "Analisis selesai");
          const updatedMemory = updateCompactedConversationMemory({
            existing: persistedCompactedMemory,
            userMessage: sanitizeUserMessageForStorage(request.message),
            assistantTitle: null,
            assistantSummary: previewText,
            conversationState: outcomeState,
            executedTools: toolCallRecords.map((t) => t.toolName),
            now: safeEndedAt,
          });
          await this.runRepo
            .updateConversationAfterRun({
              workspaceId: actor.workspaceId,
              conversationId,
              lastPreview: previewText,
              lastMode: request.mode,
              compactedSummary: updatedMemory,
              lastActivityAt: safeEndedAt,
            })
            .catch(() => undefined);
        }

        await this.auditLogRepo
          .append({
            workspaceId: actor.workspaceId,
            actorType: "SYSTEM",
            actorId: actor.userId,
            event:
              outcome.finalStatus === "WAITING_CLARIFICATION"
                ? "AGENT_RUN_WAITING_CLARIFICATION"
                : "AGENT_RUN_COMPLETED",
            entityType: "agent_run",
            entityId: runId,
            proposalId: null,
            executionId: null,
            version: null,
            payloadRedacted: {
              mode: request.mode,
              finalStatus: outcome.finalStatus,
              toolCallCount: toolCallRecords.length,
            },
            correlationId: toNullableUuid(correlationId),
            resetEpoch: actor.resetEpoch,
          })
          .catch(() => undefined);
      }
    } catch (error) {
      if (!abortController.signal.aborted) {
        abortController.abort();
      }
      const appError = toAppError(error);
      const finishedAt = this.now();
      const safeEndedAt = finishedAt.getTime() < startedAt.getTime() ? startedAt : finishedAt;

      const persistedFailureUsage = buildPersistedRunUsage(
        safeEndedAt,
        executionTimedOut ? "TIMED_OUT" : "FAILED",
        appError.code,
      );

      if (executionTimedOut) {
        const completedWithPersistedRecommendations = await this.runRepo
          .completeTimedOutRunWithPersistedRecommendations({
            workspaceId: actor.workspaceId,
            runId,
            fromStatuses: ["RUNNING"],
            endedAt: safeEndedAt,
            toolCallRecords,
            inputTokens: persistedFailureUsage.inputTokens,
            outputTokens: persistedFailureUsage.outputTokens,
            usage: persistedFailureUsage.usage,
          })
          .catch(() => false);

        if (completedWithPersistedRecommendations) {
          finalized = true;
          await this.auditLogRepo
            .append({
              workspaceId: actor.workspaceId,
              actorType: "SYSTEM",
              actorId: actor.userId,
              event: "AGENT_RUN_COMPLETED",
              entityType: "agent_run",
              entityId: runId,
              proposalId: null,
              executionId: null,
              version: null,
              payloadRedacted: {
                mode: request.mode,
                finalStatus: "COMPLETED",
                completionReason: "PERSISTED_RECOMMENDATIONS_AFTER_TIMEOUT",
                toolCallCount: toolCallRecords.length,
              },
              correlationId: toNullableUuid(correlationId),
              resetEpoch: actor.resetEpoch,
            })
            .catch(() => undefined);
          return;
        }
      }

      // CP06-F02 + CP06-F03: Atomic check-non-terminal + append clamped error + FAILED transition.
      // Never emits duplicate error events or misleading audit logs if run was already terminal.
      const failResult = await this.runRepo
        .failRunWithErrorEvent({
          workspaceId: actor.workspaceId,
          runId,
          fromStatuses: ["QUEUED", "RUNNING"],
          errorEvent: {
            type: "error",
            schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
            code: appError.code,
            message: clampErrorEventMessage(appError.message),
            retryable: appError.statusCode >= 500 || appError.code === "RATE_LIMITED",
            fallbackAvailable: true,
          },
          endedAt: safeEndedAt,
          errorCode: appError.code,
          toolCallRecords,
          inputTokens: persistedFailureUsage.inputTokens,
          outputTokens: persistedFailureUsage.outputTokens,
          usage: persistedFailureUsage.usage,
        })
        .catch(() => ({ transitioned: false }));

      finalized = true;

      if (failResult.transitioned) {
        if (conversationId && this.runRepo.updateConversationAfterRun) {
          await this.runRepo
            .updateConversationAfterRun({
              workspaceId: actor.workspaceId,
              conversationId,
              lastPreview: clampErrorEventMessage(appError.message),
              lastMode: request.mode,
              lastActivityAt: safeEndedAt,
            })
            .catch(() => undefined);
        }

        await this.auditLogRepo
          .append({
            workspaceId: actor.workspaceId,
            actorType: "SYSTEM",
            actorId: actor.userId,
            event: "AGENT_RUN_FAILED",
            entityType: "agent_run",
            entityId: runId,
            proposalId: null,
            executionId: null,
            version: null,
            payloadRedacted: {
              mode: request.mode,
              errorCode: appError.code,
              toolCallCount: toolCallRecords.length,
            },
            correlationId: toNullableUuid(correlationId),
            resetEpoch: actor.resetEpoch,
          })
          .catch(() => undefined);
      }
    } finally {
      if (timerHandle !== null) {
        clearTimeout(timerHandle);
      }
      if (!finalized) {
        const fallbackEnd = this.now();
        const safeEndedAt = fallbackEnd.getTime() < startedAt.getTime() ? startedAt : fallbackEnd;
        await this.runRepo
          .failRunWithErrorEvent({
            workspaceId: actor.workspaceId,
            runId,
            fromStatuses: ["QUEUED", "RUNNING"],
            errorEvent: {
              type: "error",
              schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
              code: "INTERNAL_ERROR",
              message: "Eksekusi Agent dihentikan secara tidak terduga.",
              retryable: true,
              fallbackAvailable: true,
            },
            endedAt: safeEndedAt,
            errorCode: "INTERNAL_ERROR",
            toolCallRecords,
          })
          .catch(() => undefined);
      }
    }
  }

  public async pollRunEvents(
    actor: ActorContext,
    rawRunId: string,
    query: ListAgentRunEventsQuery,
  ): Promise<ListAgentRunEventsResponseDto> {
    assertOwnerRole(actor);

    const parsedRunId = agentRunIdParamSchema.safeParse(rawRunId);
    if (!parsedRunId.success) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "ID Agent run tidak valid.",
        details: [{ field: "id", issue: "invalid_uuid" }],
      });
    }

    const run = await this.runRepo.findRunById(actor.workspaceId, parsedRunId.data);
    if (!run || (run.userId !== null && run.userId !== actor.userId)) {
      throw new AppError({
        code: "NOT_FOUND",
        message: "Agent run tidak ditemukan.",
      });
    }

    const safeAfter = Number.isSafeInteger(query.after) && query.after >= 0 ? query.after : 0;
    const safeLimit =
      Number.isSafeInteger(query.limit) && query.limit >= 1
        ? Math.min(query.limit, MAX_AGENT_EVENTS_PAGE_LIMIT)
        : DEFAULT_AGENT_EVENTS_PAGE_LIMIT;

    const slice = await this.runRepo.listEventsPageAfterSeq(
      actor.workspaceId,
      run.id,
      safeAfter,
      safeLimit,
    );

    return {
      runId: run.id,
      ...(run.conversationId !== undefined ? { conversationId: run.conversationId } : {}),
      ...(run.userMessage !== undefined ? { userMessage: run.userMessage } : {}),
      mode: run.mode,
      status: run.status,
      events: slice.events.map((evt) => ({
        eventId: evt.eventId,
        runId: evt.runId,
        seq: evt.seq,
        type: evt.type,
        schemaVersion: evt.schemaVersion,
        payload: evt.payload,
        createdAt: evt.createdAt.toISOString(),
      })),
      nextSeq: slice.nextSeq,
      hasMore: slice.hasMore,
    };
  }

  public async listConversations(
    actor: ActorContext,
    query: ListAgentConversationsQuery,
  ): Promise<ListAgentConversationsResponseDto> {
    assertOwnerRole(actor);

    if (!this.runRepo.listConversations) {
      return { items: [], nextCursor: null, hasMore: false };
    }

    const safeLimit =
      Number.isSafeInteger(query.limit) && query.limit >= 1
        ? Math.min(query.limit, MAX_AGENT_CONVERSATIONS_LIMIT)
        : DEFAULT_AGENT_CONVERSATIONS_LIMIT;

    const page = await this.runRepo.listConversations(
      actor.workspaceId,
      actor.userId,
      actor.resetEpoch,
      safeLimit,
      query.cursor,
    );

    return {
      items: page.items.map((item) => ({
        conversationId: item.id,
        title: item.title,
        lastPreview: item.lastPreview,
        lastMode: item.lastMode,
        turnCount: item.turnCount,
        lastActivityAt: item.lastActivityAt.toISOString(),
        createdAt: item.createdAt.toISOString(),
      })),
      nextCursor: page.nextCursor,
      hasMore: page.hasMore,
    };
  }

  public async getConversationDetail(
    actor: ActorContext,
    rawConversationId: string,
  ): Promise<AgentConversationDetailDto> {
    assertOwnerRole(actor);

    const parsedId = agentConversationIdParamSchema.safeParse(rawConversationId);
    if (!parsedId.success) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "ID percakapan tidak valid.",
        details: [{ field: "id", issue: "invalid_uuid" }],
      });
    }

    if (!this.runRepo.getConversationWithTurns) {
      throw new AppError({
        code: "NOT_FOUND",
        message: "Percakapan tidak ditemukan.",
      });
    }

    const detail = await this.runRepo.getConversationWithTurns(
      actor.workspaceId,
      actor.userId,
      parsedId.data,
      actor.resetEpoch,
    );

    if (!detail) {
      throw new AppError({
        code: "NOT_FOUND",
        message: "Percakapan tidak ditemukan.",
      });
    }

    return {
      conversationId: detail.id,
      title: detail.title,
      lastPreview: detail.lastPreview,
      lastMode: detail.lastMode,
      turnCount: detail.turnCount,
      lastActivityAt: detail.lastActivityAt.toISOString(),
      createdAt: detail.createdAt.toISOString(),
      turns: detail.turns.map((turn) => ({
        runId: turn.runId,
        mode: turn.mode,
        status: turn.status,
        userMessage: turn.userMessage,
        startedAt: turn.startedAt.toISOString(),
        endedAt: turn.endedAt ? turn.endedAt.toISOString() : null,
        events: turn.events.map((evt) => ({
          eventId: evt.eventId,
          runId: evt.runId,
          seq: evt.seq,
          type: evt.type,
          schemaVersion: evt.schemaVersion,
          payload: evt.payload,
          createdAt: evt.createdAt.toISOString(),
        })),
      })),
    };
  }
}
