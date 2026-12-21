import {
  AGENT_EVENT_SCHEMA_VERSION,
  AGENT_RUN_EXECUTION_BUDGET_MS,
  AGENT_RUN_MAX_CONCURRENT_ACTIVE,
  AGENT_RUN_RATE_LIMIT_MAX_REQUESTS,
  AGENT_RUN_RATE_LIMIT_WINDOW_MS,
  AGENT_RUN_STALE_ACTIVE_THRESHOLD_MS,
  agentRunIdParamSchema,
  AppError,
  assertOwnerRole,
  assertWorkspaceActiveForMutation,
  createAgentRunRequestSchema,
  DEFAULT_AGENT_EVENTS_PAGE_LIMIT,
  FIXED_WORKFLOW_PROMPT_VERSION,
  fromZodError,
  isGeminiConsentActive,
  MAX_AGENT_EVENTS_PAGE_LIMIT,
  toAppError,
  type ActorContext,
  type AgentCatalogReadPort,
  type AgentGeminiGatewayPort,
  type AgentRateLimiterPort,
  type AgentRecommendationPort,
  type AgentRunPersistencePort,
  type AgentRunScheduler,
  type AuditLogRepository,
  type CreateAgentRunRequest,
  type CreateAgentRunResponseDto,
  type ListAgentRunEventsQuery,
  type ListAgentRunEventsResponseDto,
  type MvpToolName,
  type ProposalCreationPort,
} from "@carilaba/domain";

import { executeFixedWorkflow } from "./workflows/margin-review";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toNullableUuid(value: string): string | null {
  return UUID_PATTERN.test(value) ? value : null;
}

export interface AgentRunManagerDependencies {
  readonly runRepo: AgentRunPersistencePort;
  readonly rateLimiter: AgentRateLimiterPort;
  readonly auditLogRepo: AuditLogRepository;
  readonly catalogPort: AgentCatalogReadPort;
  readonly recommendationPort: AgentRecommendationPort;
  /**
   * Optional CORE-09 Proposal creation port (`DG-CORE-07-C`).
   * MUST be `null` in CORE-07 before CORE-09 implements `ProposalService`.
   */
  readonly proposalCreationPort: ProposalCreationPort | null;
  /**
   * Placeholder CORE-08 Gemini gateway (`DG-CORE-07-D`).
   * MUST be `null` in CORE-07; zero Gemini calls are made in CORE-07.
   */
  readonly geminiGateway: AgentGeminiGatewayPort | null;
  readonly scheduler: AgentRunScheduler;
  readonly now?: () => Date;
  readonly executionBudgetMs?: number;
  readonly staleActiveThresholdMs?: number;
}

/**
 * CORE-07 Agent Run Lifecycle Manager (`T-CORE-07-AI`, `ADR-008`).
 *
 * Guarantees:
 * - Zero Next.js, Prisma, Redis, or Gemini SDK dependencies.
 * - Workspace/Owner identity derived strictly from server `ActorContext`.
 * - Mode Resolution Gate D: `AGENT` without consent -> `403 CONSENT_REQUIRED`;
 *   `AGENT` with consent when `geminiGateway === null` -> `503 MODEL_UNAVAILABLE` (0 runs created).
 * - Atomic PostgreSQL rate limiter (`15 req/min/user`, fail-closed) -> `429 RATE_LIMITED` + `Retry-After`.
 * - Stale active run recovery (>60s) + max 2 concurrent `QUEUED|RUNNING` runs (excluding `WAITING_CLARIFICATION`).
 * - Post-commit async dispatch via `AgentRunScheduler` (`202 Accepted` non-blocking).
 * - Guaranteed terminal/waiting state under `try/catch/finally` with 30-second execution budget.
 */
export class AgentRunManager {
  private readonly runRepo: AgentRunPersistencePort;
  private readonly rateLimiter: AgentRateLimiterPort;
  private readonly auditLogRepo: AuditLogRepository;
  private readonly catalogPort: AgentCatalogReadPort;
  private readonly recommendationPort: AgentRecommendationPort;
  private readonly proposalCreationPort: ProposalCreationPort | null;
  private readonly geminiGateway: AgentGeminiGatewayPort | null;
  private readonly scheduler: AgentRunScheduler;
  private readonly now: () => Date;
  private readonly executionBudgetMs: number;
  private readonly staleActiveThresholdMs: number;

  constructor(deps: AgentRunManagerDependencies) {
    this.runRepo = deps.runRepo;
    this.rateLimiter = deps.rateLimiter;
    this.auditLogRepo = deps.auditLogRepo;
    this.catalogPort = deps.catalogPort;
    this.recommendationPort = deps.recommendationPort;
    this.proposalCreationPort = deps.proposalCreationPort;
    this.geminiGateway = deps.geminiGateway;
    this.scheduler = deps.scheduler;
    this.now = deps.now ?? (() => new Date());
    this.executionBudgetMs = deps.executionBudgetMs ?? AGENT_RUN_EXECUTION_BUDGET_MS;
    this.staleActiveThresholdMs =
      deps.staleActiveThresholdMs ?? AGENT_RUN_STALE_ACTIVE_THRESHOLD_MS;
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

    // Mode Resolution Gate D (`ADR-008`): reject AGENT fail-closed BEFORE creating any run.
    if (request.mode === "AGENT") {
      if (!isGeminiConsentActive(actor)) {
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
            "Mode AI (Gemini) belum tersedia pada fase ini. Gunakan mode Terpandu (FIXED) untuk menjalankan analisis deterministik.",
        });
      }
      throw new AppError({
        code: "MODEL_UNAVAILABLE",
        message: "Mode AI (Gemini) belum diaktifkan pada fase CORE-07.",
      });
    }

    const now = this.now();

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

    // Reap stale active runs (>60s) and enforce max 2 active QUEUED|RUNNING runs (WAITING_CLARIFICATION excluded).
    const concurrency = await this.runRepo.reapStaleActiveRunsAndCount(
      actor.workspaceId,
      actor.userId,
      now,
      this.staleActiveThresholdMs,
    );
    if (concurrency.activeCount >= AGENT_RUN_MAX_CONCURRENT_ACTIVE) {
      throw new AppError({
        code: "RATE_LIMITED",
        message:
          "Maksimal 2 proses Agent aktif bersamaan sedang berjalan. Tunggu proses sebelumnya selesai.",
        retryAfter: 5,
      });
    }

    const sanitizedContext: Record<string, unknown> = {
      resetEpoch: actor.resetEpoch.toString(10),
      workflowType: request.workflow?.type ?? "local_router",
      correlationId: options.correlationId,
      ...(request.workflow?.replyToRunId ? { replyToRunId: request.workflow.replyToRunId } : {}),
    };

    const created = await this.runRepo.createRunWithInitialEvent({
      workspaceId: actor.workspaceId,
      userId: actor.userId,
      mode: "FIXED",
      userMessage: request.message,
      promptVersion: FIXED_WORKFLOW_PROMPT_VERSION,
      sanitizedContext,
      initialProgressEvent: {
        type: "progress",
        schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
        stage: "plan",
        status: "running",
        message: "Permintaan diterima dan masuk antrean alur terpandu.",
      },
      replyToRunId: request.workflow?.replyToRunId,
      expectedResetEpoch: actor.resetEpoch,
      now,
    });

    await this.auditLogRepo.append({
      workspaceId: actor.workspaceId,
      actorType: "USER",
      actorId: actor.userId,
      event: "AGENT_RUN_STARTED",
      entityType: "agent_run",
      entityId: created.run.id,
      proposalId: null,
      executionId: null,
      version: null,
      payloadRedacted: {
        mode: "FIXED",
        workflowType: request.workflow?.type ?? "local_router",
        action: request.workflow?.action ?? null,
        supersededRunId: created.supersededRunId,
        reapedStaleRunCount: concurrency.reapedRunIds.length,
      },
      correlationId: toNullableUuid(options.correlationId),
      resetEpoch: actor.resetEpoch,
    });

    // Post-commit best-effort async dispatch (`DG-CORE-07-E`).
    try {
      this.scheduler.schedule(async () => {
        await this.executeQueuedRun(actor, created.run.id, request, options.correlationId);
      });
    } catch {
      const failTime = this.now();
      const safeEnd =
        failTime.getTime() < created.run.startedAt.getTime() ? created.run.startedAt : failTime;
      await this.runRepo
        .appendEvent(actor.workspaceId, created.run.id, {
          type: "error",
          schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
          code: "INTERNAL_ERROR",
          message: "Gagal menjadwalkan eksekusi Agent. Silakan coba lagi.",
          retryable: true,
          fallbackAvailable: true,
        })
        .catch(() => undefined);
      await this.runRepo
        .transitionRunStatus({
          workspaceId: actor.workspaceId,
          runId: created.run.id,
          fromStatuses: ["QUEUED", "RUNNING"],
          toStatus: "FAILED",
          endedAt: safeEnd,
          errorCode: "INTERNAL_ERROR",
        })
        .catch(() => undefined);
    }

    return {
      runId: created.run.id,
      status: created.run.status,
    };
  }

  public async executeQueuedRun(
    actor: ActorContext,
    runId: string,
    request: CreateAgentRunRequest,
    correlationId: string,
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

    const deadlineMs = startedAt.getTime() + this.executionBudgetMs;
    let deadlineReached = false;
    let timerHandle: ReturnType<typeof setTimeout> | null = null;
    let finalized = false;

    const checkDeadline = (): void => {
      if (deadlineReached || this.now().getTime() > deadlineMs) {
        deadlineReached = true;
        throw new AppError({
          code: "INTERNAL_ERROR",
          message: "Batas waktu eksekusi Agent (30 detik) terlampaui.",
        });
      }
    };

    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timerHandle = setTimeout(() => {
          deadlineReached = true;
          reject(
            new AppError({
              code: "INTERNAL_ERROR",
              message: "Batas waktu eksekusi Agent (30 detik) terlampaui.",
            }),
          );
        }, this.executionBudgetMs);
      });

      const outcome = await Promise.race([
        executeFixedWorkflow({
          actor,
          runId,
          request,
          correlationId,
          catalogPort: this.catalogPort,
          recommendationPort: this.recommendationPort,
          proposalCreationPort: this.proposalCreationPort,
          emitEvent: async (payload) => {
            checkDeadline();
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
        }),
        timeoutPromise,
      ]);

      const finishedAt = this.now();
      const safeEndedAt = finishedAt.getTime() < startedAt.getTime() ? startedAt : finishedAt;

      if (outcome.finalStatus === "WAITING_CLARIFICATION") {
        await this.runRepo.transitionRunStatus({
          workspaceId: actor.workspaceId,
          runId,
          fromStatuses: ["RUNNING"],
          toStatus: "WAITING_CLARIFICATION",
          endedAt: null,
          toolCallRecords,
          sanitizedContext: {
            resetEpoch: actor.resetEpoch.toString(10),
            ...(outcome.clarificationContext ?? {}),
          },
        });
      } else {
        await this.runRepo.transitionRunStatus({
          workspaceId: actor.workspaceId,
          runId,
          fromStatuses: ["RUNNING"],
          toStatus: "COMPLETED",
          endedAt: safeEndedAt,
          toolCallRecords,
        });
      }

      finalized = true;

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
            mode: "FIXED",
            finalStatus: outcome.finalStatus,
            toolCallCount: toolCallRecords.length,
          },
          correlationId: toNullableUuid(correlationId),
          resetEpoch: actor.resetEpoch,
        })
        .catch(() => undefined);
    } catch (error) {
      const appError = toAppError(error);
      const finishedAt = this.now();
      const safeEndedAt = finishedAt.getTime() < startedAt.getTime() ? startedAt : finishedAt;

      await this.runRepo
        .appendEvent(actor.workspaceId, runId, {
          type: "error",
          schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
          code: appError.code,
          message: appError.message,
          retryable: appError.statusCode >= 500 || appError.code === "RATE_LIMITED",
          fallbackAvailable: true,
        })
        .catch(() => undefined);

      await this.runRepo
        .transitionRunStatus({
          workspaceId: actor.workspaceId,
          runId,
          fromStatuses: ["QUEUED", "RUNNING"],
          toStatus: "FAILED",
          endedAt: safeEndedAt,
          errorCode: appError.code,
          toolCallRecords,
        })
        .catch(() => undefined);

      finalized = true;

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
            mode: "FIXED",
            errorCode: appError.code,
            toolCallCount: toolCallRecords.length,
          },
          correlationId: toNullableUuid(correlationId),
          resetEpoch: actor.resetEpoch,
        })
        .catch(() => undefined);
    } finally {
      if (timerHandle !== null) {
        clearTimeout(timerHandle);
      }
      if (!finalized) {
        const fallbackEnd = this.now();
        const safeEndedAt = fallbackEnd.getTime() < startedAt.getTime() ? startedAt : fallbackEnd;
        await this.runRepo
          .transitionRunStatus({
            workspaceId: actor.workspaceId,
            runId,
            fromStatuses: ["QUEUED", "RUNNING"],
            toStatus: "FAILED",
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
    if (!run) {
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
}
