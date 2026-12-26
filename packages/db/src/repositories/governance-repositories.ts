import { Prisma, type PrismaClient } from "@prisma/client";
import {
  AGENT_EVENT_SCHEMA_VERSION,
  AGENT_EVENT_TYPES,
  AppError,
  createPersistedRecommendationTimeoutSummaryEvent,
  DEFAULT_AGENT_EVENTS_PAGE_LIMIT,
  isAppError,
  isTerminalAgentRunStatus,
  MAX_AGENT_EVENTS_PAGE_LIMIT,
  validateAgentEventPayload,
  type AgentEventDetailsRecord,
  type AgentEventPayload,
  type AgentEventRecord,
  type AgentEventType,
  type AgentRateLimitConsumeInput,
  type AgentRateLimitConsumeResult,
  type AgentRateLimiterPort,
  type AgentRunDetailsRecord,
  type AgentRunPersistencePort,
  type AgentRunRecord,
  type AgentRunRepository,
  type AgentRunStatus,
  type AuditLogRecord,
  type AuditLogRepository,
  type BoundedAgentEventsSlice,
  type BudgetLedgerRepository,
  type BudgetPeriodRecord,
  type CreateAgentRunPersistenceInput,
  type CreateAgentRunPersistenceResult,
  type CompleteTimedOutAgentRunInput,
  type CursorPageRequest,
  type CursorPageResult,
  type FailAgentRunWithErrorInput,
  type IdempotencyRecord,
  type IdempotencyRepository,
  type LiveWorkspaceResetSnapshot,
  type RateLimitRecord,
  type RateLimitRepository,
  type TransactionScope,
  type TransitionAgentRunStatusInput,
  type WorkspaceResetState,
} from "@carilaba/domain";

import { mapPrismaErrorToAppError } from "../errors/prisma-error-mapper";
import {
  DEFAULT_TX_OPTIONS,
  resolvePrismaClient,
  type PrismaClientOrTransaction,
} from "../unit-of-work";

const DEFAULT_PAGE_LIMIT = 50;
const MAX_PAGE_LIMIT = 200;

function normalizePageLimit(limit: number): number {
  if (!Number.isFinite(limit) || limit <= 0) {
    return DEFAULT_PAGE_LIMIT;
  }
  return Math.min(Math.trunc(limit), MAX_PAGE_LIMIT);
}

function normalizeAgentEventsPageLimit(limit: number): number {
  if (!Number.isFinite(limit) || limit <= 0) {
    return DEFAULT_AGENT_EVENTS_PAGE_LIMIT;
  }
  return Math.min(Math.trunc(limit), MAX_AGENT_EVENTS_PAGE_LIMIT);
}

function toRecordObject(value: Prisma.JsonValue): Readonly<Record<string, unknown>> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function isCanonicalAgentEventType(value: string): value is AgentEventType {
  return (AGENT_EVENT_TYPES as readonly string[]).includes(value);
}

function mapAgentRunDetailsRow(row: {
  id: string;
  workspaceId: string;
  userId: string | null;
  mode: AgentRunDetailsRecord["mode"];
  status: AgentRunDetailsRecord["status"];
  modelId: string | null;
  promptVersion: string | null;
  sanitizedContext: Prisma.JsonValue;
  toolCalls: Prisma.JsonValue;
  errorCode: string | null;
  startedAt: Date;
  endedAt: Date | null;
}): AgentRunDetailsRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    userId: row.userId,
    mode: row.mode,
    status: row.status,
    modelId: row.modelId,
    promptVersion: row.promptVersion,
    sanitizedContext: toRecordObject(row.sanitizedContext),
    toolCalls: Array.isArray(row.toolCalls) ? row.toolCalls.length : 0,
    errorCode: row.errorCode,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
  };
}

function mapAgentEventDetailsRow(row: {
  id: string;
  workspaceId: string;
  runId: string;
  seq: number;
  type: string;
  payload: Prisma.JsonValue;
  createdAt: Date;
}): AgentEventDetailsRecord {
  if (!isCanonicalAgentEventType(row.type)) {
    throw new AppError({
      code: "INTERNAL_ERROR",
      message: "Tipe AgentEvent tersimpan tidak dikenal.",
    });
  }
  const validatedPayload = validateAgentEventPayload(row.type, row.payload);
  return {
    eventId: row.id,
    workspaceId: row.workspaceId,
    runId: row.runId,
    seq: row.seq,
    type: validatedPayload.type,
    schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
    payload: validatedPayload,
    createdAt: row.createdAt,
  };
}

function mapAuditRow(row: {
  id: string;
  workspaceId: string;
  actorType: AuditLogRecord["actorType"];
  actorId: string | null;
  event: string;
  entityType: string | null;
  entityId: string | null;
  proposalId: string | null;
  executionId: string | null;
  version: number | null;
  payloadRedacted: Prisma.JsonValue;
  correlationId: string | null;
  resetEpoch: bigint | null;
  createdAt: Date;
}): AuditLogRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    actorType: row.actorType,
    actorId: row.actorId,
    event: row.event,
    entityType: row.entityType,
    entityId: row.entityId,
    proposalId: row.proposalId,
    executionId: row.executionId,
    version: row.version,
    payloadRedacted: toRecordObject(row.payloadRedacted),
    correlationId: row.correlationId,
    resetEpoch: row.resetEpoch,
    createdAt: row.createdAt,
  };
}

/**
 * Append-only audit repository aligned with DG-2.4.
 * Deliberately omits update/delete operations to preserve audit history integrity.
 */
export class PrismaAuditLogRepository implements AuditLogRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  public async append(
    entry: Omit<AuditLogRecord, "id" | "createdAt">,
    tx?: TransactionScope,
  ): Promise<AuditLogRecord> {
    const client = resolvePrismaClient(this.prisma, tx);
    try {
      const row = await client.auditLog.create({
        data: {
          workspaceId: entry.workspaceId,
          actorType: entry.actorType,
          actorId: entry.actorId,
          event: entry.event,
          entityType: entry.entityType,
          entityId: entry.entityId,
          proposalId: entry.proposalId,
          executionId: entry.executionId,
          version: entry.version,
          payloadRedacted: entry.payloadRedacted as Prisma.InputJsonValue,
          correlationId: entry.correlationId,
          resetEpoch: entry.resetEpoch,
        },
      });
      return mapAuditRow(row);
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async listByWorkspace(
    workspaceId: string,
    page: CursorPageRequest,
  ): Promise<CursorPageResult<AuditLogRecord>> {
    const limit = normalizePageLimit(page.limit);
    const rows = await this.prisma.auditLog.findMany({
      where: { workspaceId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: limit + 1,
      ...(page.cursor
        ? {
            cursor: { id: page.cursor },
            skip: 1,
          }
        : {}),
    });

    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor = hasMore ? (sliced[sliced.length - 1]?.id ?? null) : null;

    return {
      items: sliced.map(mapAuditRow),
      nextCursor,
      hasMore,
    };
  }
}

interface LockedParentRunRow {
  readonly id: string;
  readonly user_id: string | null;
  readonly status: string;
  readonly sanitized_context: Prisma.JsonValue;
  readonly started_at: Date;
}

interface LockedRunStatusRow {
  readonly id: string;
  readonly status: string;
  readonly started_at?: Date;
}

interface LockedStaleRunRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly started_at: Date;
}

interface LiveWorkspaceRow {
  readonly reset_state: string;
  readonly reset_epoch: bigint | string | number;
}

interface NextSeqRow {
  readonly next_seq: number | bigint | string;
}

function parseWorkspaceResetState(raw: string): WorkspaceResetState {
  if (raw === "ACTIVE" || raw === "RESETTING" || raw === "RESET_FAILED") {
    return raw;
  }
  throw new AppError({
    code: "INTERNAL_ERROR",
    message: "Status reset workspace tidak dikenali.",
  });
}

/**
 * Persistence adapter for `agent_runs` and `agent_events` (`CORE-02` + `CORE-07` / `ADR-008`).
 *
 * Guarantees:
 * - Explicit `status: "QUEUED"` on creation (never relies on schema `@default(RUNNING)`).
 * - Atomic CAS transitions (`claimQueuedRun`, `transitionRunStatus`).
 * - Monotonic per-run `seq` allocation serialized via `SELECT ... FOR UPDATE` on `agent_runs`.
 * - Single-transaction `replyToRunId` validation and `WAITING_CLARIFICATION -> COMPLETED` supersede.
 * - Stale active run (>threshold) recovery without counting `WAITING_CLARIFICATION` against concurrency.
 */
export class PrismaAgentRunRepository implements AgentRunRepository, AgentRunPersistencePort {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  private async runWithTx<TResult>(
    tx: TransactionScope | undefined,
    work: (client: PrismaClientOrTransaction) => Promise<TResult>,
  ): Promise<TResult> {
    if (tx) {
      return work(resolvePrismaClient(this.prisma, tx));
    }
    return this.prisma.$transaction(async (txClient) => work(txClient), DEFAULT_TX_OPTIONS);
  }

  public async findById(workspaceId: string, runId: string): Promise<AgentRunRecord | null> {
    const row = await this.prisma.agentRun.findUnique({
      where: {
        workspaceId_id: { workspaceId, id: runId },
      },
    });
    if (!row) {
      return null;
    }
    return {
      id: row.id,
      workspaceId: row.workspaceId,
      userId: row.userId,
      mode: row.mode,
      status: row.status,
      modelId: row.modelId,
      promptVersion: row.promptVersion,
      createdAt: row.createdAt,
      finishedAt: row.endedAt,
    };
  }

  public async findRunById(
    workspaceId: string,
    runId: string,
    tx?: TransactionScope,
  ): Promise<AgentRunDetailsRecord | null> {
    const client = resolvePrismaClient(this.prisma, tx);
    try {
      const row = await client.agentRun.findUnique({
        where: {
          workspaceId_id: { workspaceId, id: runId },
        },
      });
      if (!row) {
        return null;
      }
      return mapAgentRunDetailsRow(row);
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async readLiveWorkspaceResetState(
    workspaceId: string,
    tx?: TransactionScope,
  ): Promise<LiveWorkspaceResetSnapshot | null> {
    const client = resolvePrismaClient(this.prisma, tx);
    try {
      if (tx) {
        const rows = await client.$queryRaw<LiveWorkspaceRow[]>(Prisma.sql`
          SELECT reset_state::text AS reset_state, reset_epoch
          FROM workspaces
          WHERE id = ${workspaceId}::uuid
          FOR SHARE
        `);
        const ws = rows[0];
        if (!ws) {
          return null;
        }
        return {
          resetState: parseWorkspaceResetState(ws.reset_state),
          resetEpoch: BigInt(ws.reset_epoch),
        };
      }

      const row = await client.workspace.findUnique({
        where: { id: workspaceId },
        select: {
          resetState: true,
          resetEpoch: true,
        },
      });
      if (!row) {
        return null;
      }
      return {
        resetState: row.resetState,
        resetEpoch: row.resetEpoch,
      };
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  private async reapStaleRunsForUserWithClient(
    client: PrismaClientOrTransaction,
    userId: string,
    now: Date,
    staleThresholdMs: number,
  ): Promise<readonly string[]> {
    const cutoff = new Date(now.getTime() - Math.max(1_000, Math.trunc(staleThresholdMs)));
    const staleRows = await client.$queryRaw<LockedStaleRunRow[]>`
      SELECT id, workspace_id, started_at
      FROM agent_runs
      WHERE user_id = ${userId}::uuid
        AND status IN ('QUEUED', 'RUNNING')
        AND started_at <= ${cutoff}
      ORDER BY started_at ASC
      FOR UPDATE
    `;

    const reapedRunIds: string[] = [];
    for (const stale of staleRows) {
      const safeEndedAt = now.getTime() < stale.started_at.getTime() ? stale.started_at : now;

      const completedWithPersistedRecommendations =
        await this.completeTimedOutRunWithPersistedRecommendationsWithClient(client, {
          workspaceId: stale.workspace_id,
          runId: stale.id,
          fromStatuses: ["QUEUED", "RUNNING"],
          endedAt: safeEndedAt,
        });
      if (completedWithPersistedRecommendations) {
        reapedRunIds.push(stale.id);
        continue;
      }

      // Append error event FIRST while locked row is still non-terminal (`CP06-F02`),
      // then CAS transition with explicit `startedAt <= cutoff` predicate (`CP06-F04`).
      await this.appendEventWithClient(
        client,
        stale.workspace_id,
        stale.id,
        {
          type: "error",
          schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
          code: "INTERNAL_ERROR",
          message:
            "Proses analisis melebihi batas waktu pemulihan dan dihentikan otomatis. Silakan coba lagi.",
          retryable: true,
          fallbackAvailable: true,
        },
        safeEndedAt,
      );

      const transitioned = await client.agentRun.updateMany({
        where: {
          workspaceId: stale.workspace_id,
          id: stale.id,
          status: { in: ["QUEUED", "RUNNING"] },
          startedAt: { lte: cutoff },
        },
        data: {
          status: "FAILED",
          errorCode: "INTERNAL_ERROR",
          endedAt: safeEndedAt,
        },
      });

      if (transitioned.count !== 1) {
        throw new AppError({
          code: "VERSION_CONFLICT",
          message: "Status run berubah saat proses pemulihan stale run.",
        });
      }

      reapedRunIds.push(stale.id);
    }

    return reapedRunIds;
  }

  public async createRunWithInitialEvent(
    input: CreateAgentRunPersistenceInput,
    tx?: TransactionScope,
  ): Promise<CreateAgentRunPersistenceResult> {
    const validatedInitialEvent = validateAgentEventPayload("progress", input.initialProgressEvent);

    try {
      return await this.runWithTx(tx, async (client) => {
        let supersededRunId: string | null = null;
        let parentOldContext: Readonly<Record<string, unknown>> | null = null;
        let parentStartedAt: Date | null = null;
        let reapedRunIds: readonly string[] = [];

        // Enforce canonical lock hierarchy (workspaces FOR SHARE before users) and verify
        // ACTIVE + expectedResetEpoch unconditionally for all run creations (MEDIUM-4 Cycle A / LOW-6).
        const wsRows = await client.$queryRaw<LiveWorkspaceRow[]>`
          SELECT reset_state::text AS reset_state, reset_epoch
          FROM workspaces
          WHERE id = ${input.workspaceId}::uuid
          FOR SHARE
        `;
        const ws = wsRows[0];
        if (!ws) {
          throw new AppError({
            code: "NOT_FOUND",
            message: "Workspace tidak ditemukan.",
          });
        }
        const liveResetState = parseWorkspaceResetState(ws.reset_state);
        if (liveResetState === "RESETTING") {
          throw new AppError({
            code: "RESET_BUSY",
            message: "Workspace sedang dalam proses reset. Coba lagi setelah reset selesai.",
          });
        }
        if (liveResetState === "RESET_FAILED") {
          throw new AppError({
            code: "RESET_FAILED",
            message: "Workspace diblokir karena reset sebelumnya belum selesai.",
          });
        }
        if (BigInt(ws.reset_epoch) !== input.expectedResetEpoch) {
          throw new AppError({
            code: "RESET_EPOCH_MISMATCH",
            message: "Workspace telah di-reset. Muat ulang sesi dan mulai permintaan baru.",
          });
        }

        // CP06-F01: Serialize per-user across ALL workspaces via non-key user lock
        // (FOR NO KEY UPDATE does not conflict with FK FOR KEY SHARE locks on demo_resets/audit_logs).
        if (input.maxActiveRunsPerUser !== undefined) {
          const lockedUsers = await client.$queryRaw<Array<{ readonly id: string }>>`
            SELECT id
            FROM users
            WHERE id = ${input.userId}::uuid
            FOR NO KEY UPDATE
          `;
          if (lockedUsers.length === 0) {
            throw new AppError({
              code: "UNAUTHENTICATED",
              message: "Pengguna tidak ditemukan.",
            });
          }

          if (input.staleActiveThresholdMs !== undefined) {
            reapedRunIds = await this.reapStaleRunsForUserWithClient(
              client,
              input.userId,
              input.now,
              input.staleActiveThresholdMs,
            );
          }

          const activeCount = await client.agentRun.count({
            where: {
              userId: input.userId,
              status: { in: ["QUEUED", "RUNNING"] },
            },
          });
          if (activeCount >= input.maxActiveRunsPerUser) {
            throw new AppError({
              code: "RATE_LIMITED",
              message:
                "Maksimal 2 proses Agent aktif bersamaan sedang berjalan. Tunggu proses sebelumnya selesai.",
              retryAfter: 5,
            });
          }
        }

        if (input.replyToRunId) {
          const lockedRows = await client.$queryRaw<LockedParentRunRow[]>`
            SELECT id, user_id, status::text AS status, sanitized_context, started_at
            FROM agent_runs
            WHERE workspace_id = ${input.workspaceId}::uuid
              AND id = ${input.replyToRunId}::uuid
            FOR UPDATE
          `;
          const parent = lockedRows[0];
          if (!parent || parent.user_id !== input.userId) {
            throw new AppError({
              code: "NOT_FOUND",
              message: "Run klarifikasi sebelumnya tidak ditemukan pada workspace ini.",
            });
          }
          if (parent.status !== "WAITING_CLARIFICATION") {
            throw new AppError({
              code: "VERSION_CONFLICT",
              message: "Run sebelumnya tidak lagi menunggu klarifikasi.",
            });
          }

          parentOldContext = toRecordObject(parent.sanitized_context);
          parentStartedAt = parent.started_at;
          const recordedResetEpoch = parentOldContext.resetEpoch;
          // CP06-F07: Fail closed when recordedResetEpoch is missing, malformed, or mismatched.
          if (
            typeof recordedResetEpoch !== "string" ||
            !/^\d+$/.test(recordedResetEpoch) ||
            BigInt(recordedResetEpoch) !== input.expectedResetEpoch
          ) {
            throw new AppError({
              code: "RESET_EPOCH_MISMATCH",
              message:
                "Workspace telah di-reset atau konteks epoch klarifikasi tidak valid. Mulai permintaan baru.",
            });
          }
        }

        const createdRun = await client.agentRun.create({
          data: {
            workspaceId: input.workspaceId,
            userId: input.userId,
            mode: input.mode,
            userMessage: input.userMessage ?? null,
            modelId: input.modelId ?? null,
            promptVersion: input.promptVersion,
            sanitizedContext: input.sanitizedContext as Prisma.InputJsonValue,
            toolCalls: [],
            status: "QUEUED",
            startedAt: input.now,
            createdAt: input.now,
          },
        });

        if (input.replyToRunId && parentOldContext !== null) {
          const safeEndedAt =
            parentStartedAt && input.now.getTime() < parentStartedAt.getTime()
              ? parentStartedAt
              : input.now;
          const supersededContext: Record<string, unknown> = {
            ...parentOldContext,
            supersededByRunId: createdRun.id,
            supersededAt: safeEndedAt.toISOString(),
          };
          const updatedParent = await client.agentRun.updateMany({
            where: {
              workspaceId: input.workspaceId,
              id: input.replyToRunId,
              status: "WAITING_CLARIFICATION",
            },
            data: {
              status: "COMPLETED",
              endedAt: safeEndedAt,
              sanitizedContext: supersededContext as Prisma.InputJsonValue,
            },
          });
          if (updatedParent.count !== 1) {
            throw new AppError({
              code: "VERSION_CONFLICT",
              message: "Run klarifikasi sebelumnya sudah diselesaikan oleh permintaan lain.",
            });
          }
          supersededRunId = input.replyToRunId;
        }

        const createdEvent = await client.agentEvent.create({
          data: {
            workspaceId: input.workspaceId,
            runId: createdRun.id,
            seq: 1,
            type: validatedInitialEvent.type,
            payload: validatedInitialEvent as Prisma.InputJsonValue,
            createdAt: input.now,
          },
        });

        return {
          run: mapAgentRunDetailsRow(createdRun),
          initialEvent: mapAgentEventDetailsRow(createdEvent),
          supersededRunId,
          reapedRunIds,
          parentClarificationContext: parentOldContext,
        };
      });
    } catch (error) {
      if (isAppError(error)) {
        throw error;
      }
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async claimQueuedRun(
    workspaceId: string,
    runId: string,
    startedAt: Date,
    tx?: TransactionScope,
  ): Promise<boolean> {
    const client = resolvePrismaClient(this.prisma, tx);
    try {
      const updated = await client.agentRun.updateMany({
        where: {
          workspaceId,
          id: runId,
          status: "QUEUED",
        },
        data: {
          status: "RUNNING",
          startedAt,
        },
      });
      return updated.count === 1;
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async transitionRunStatus(
    input: TransitionAgentRunStatusInput,
    tx?: TransactionScope,
  ): Promise<boolean> {
    const client = resolvePrismaClient(this.prisma, tx);
    try {
      const data: Prisma.AgentRunUpdateManyMutationInput = {
        status: input.toStatus,
      };
      if (input.endedAt !== undefined) {
        data.endedAt = input.endedAt;
      }
      if (input.errorCode !== undefined) {
        data.errorCode = input.errorCode;
      }
      if (input.toolCallRecords !== undefined) {
        data.toolCalls = input.toolCallRecords as unknown as Prisma.InputJsonValue;
      }
      if (input.sanitizedContext !== undefined) {
        data.sanitizedContext = input.sanitizedContext as Prisma.InputJsonValue;
      }
      if (input.inputTokens !== undefined) {
        data.inputTokens = input.inputTokens;
      }
      if (input.outputTokens !== undefined) {
        data.outputTokens = input.outputTokens;
      }
      if (input.usage !== undefined) {
        data.usage = input.usage as Prisma.InputJsonValue;
      }

      const updated = await client.agentRun.updateMany({
        where: {
          workspaceId: input.workspaceId,
          id: input.runId,
          status: { in: [...input.fromStatuses] },
        },
        data,
      });
      return updated.count === 1;
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async failRunWithErrorEvent(
    input: FailAgentRunWithErrorInput,
    tx?: TransactionScope,
  ): Promise<{ readonly transitioned: boolean }> {
    const validatedErrorEvent = validateAgentEventPayload("error", input.errorEvent);
    try {
      return await this.runWithTx(tx, async (client) => {
        const locked = await client.$queryRaw<LockedRunStatusRow[]>`
          SELECT id, status::text AS status, started_at
          FROM agent_runs
          WHERE workspace_id = ${input.workspaceId}::uuid
            AND id = ${input.runId}::uuid
          FOR UPDATE
        `;
        const row = locked[0];
        if (!row) {
          return { transitioned: false };
        }
        const currentStatus = row.status as AgentRunStatus;
        if (
          isTerminalAgentRunStatus(currentStatus) ||
          !input.fromStatuses.includes(currentStatus)
        ) {
          return { transitioned: false };
        }

        const safeEndedAt =
          row.started_at && input.endedAt.getTime() < row.started_at.getTime()
            ? row.started_at
            : input.endedAt;

        await this.appendEventWithClient(
          client,
          input.workspaceId,
          input.runId,
          validatedErrorEvent,
          safeEndedAt,
        );

        const data: Prisma.AgentRunUpdateManyMutationInput = {
          status: "FAILED",
          endedAt: safeEndedAt,
          errorCode: input.errorCode,
        };
        if (input.toolCallRecords !== undefined) {
          data.toolCalls = input.toolCallRecords as unknown as Prisma.InputJsonValue;
        }
        if (input.inputTokens !== undefined) {
          data.inputTokens = input.inputTokens;
        }
        if (input.outputTokens !== undefined) {
          data.outputTokens = input.outputTokens;
        }
        if (input.usage !== undefined) {
          data.usage = input.usage as Prisma.InputJsonValue;
        }

        const updated = await client.agentRun.updateMany({
          where: {
            workspaceId: input.workspaceId,
            id: input.runId,
            status: currentStatus,
          },
          data,
        });

        if (updated.count !== 1) {
          throw new AppError({
            code: "VERSION_CONFLICT",
            message: "Gagal memperbarui status Agent run secara atomik.",
          });
        }

        return { transitioned: true };
      });
    } catch (error) {
      if (isAppError(error)) {
        throw error;
      }
      throw mapPrismaErrorToAppError(error);
    }
  }

  private async completeTimedOutRunWithPersistedRecommendationsWithClient(
    client: PrismaClientOrTransaction,
    input: CompleteTimedOutAgentRunInput,
  ): Promise<boolean> {
    const locked = await client.$queryRaw<LockedRunStatusRow[]>`
      SELECT id, status::text AS status, started_at
      FROM agent_runs
      WHERE workspace_id = ${input.workspaceId}::uuid
        AND id = ${input.runId}::uuid
      FOR UPDATE
    `;
    const row = locked[0];
    if (!row || !input.fromStatuses.includes(row.status as AgentRunStatus)) {
      return false;
    }

    const recommendationCount = await client.priceRecommendation.count({
      where: {
        workspaceId: input.workspaceId,
        agentRunId: input.runId,
      },
    });
    if (recommendationCount === 0) {
      return false;
    }

    const safeEndedAt =
      row.started_at && input.endedAt.getTime() < row.started_at.getTime()
        ? row.started_at
        : input.endedAt;
    await this.appendEventWithClient(
      client,
      input.workspaceId,
      input.runId,
      validateAgentEventPayload(
        "response_summary",
        createPersistedRecommendationTimeoutSummaryEvent(),
      ),
      safeEndedAt,
    );

    const data: Prisma.AgentRunUpdateManyMutationInput = {
      status: "COMPLETED",
      endedAt: safeEndedAt,
      errorCode: null,
    };
    if (input.toolCallRecords !== undefined) {
      data.toolCalls = input.toolCallRecords as unknown as Prisma.InputJsonValue;
    }
    if (input.inputTokens !== undefined) {
      data.inputTokens = input.inputTokens;
    }
    if (input.outputTokens !== undefined) {
      data.outputTokens = input.outputTokens;
    }
    if (input.usage !== undefined) {
      data.usage = input.usage as Prisma.InputJsonValue;
    }
    const updated = await client.agentRun.updateMany({
      where: {
        workspaceId: input.workspaceId,
        id: input.runId,
        status: row.status as AgentRunStatus,
      },
      data,
    });
    if (updated.count !== 1) {
      throw new AppError({
        code: "VERSION_CONFLICT",
        message: "Gagal menyelesaikan Agent run yang telah menyimpan rekomendasi.",
      });
    }
    return true;
  }

  public async completeTimedOutRunWithPersistedRecommendations(
    input: CompleteTimedOutAgentRunInput,
    tx?: TransactionScope,
  ): Promise<boolean> {
    try {
      return await this.runWithTx(tx, (client) =>
        this.completeTimedOutRunWithPersistedRecommendationsWithClient(client, input),
      );
    } catch (error) {
      if (isAppError(error)) {
        throw error;
      }
      throw mapPrismaErrorToAppError(error);
    }
  }

  private async appendEventWithClient(
    client: PrismaClientOrTransaction,
    workspaceId: string,
    runId: string,
    validatedPayload: AgentEventPayload,
    createdAt?: Date,
  ): Promise<AgentEventDetailsRecord> {
    const locked = await client.$queryRaw<LockedRunStatusRow[]>`
      SELECT id, status::text AS status
      FROM agent_runs
      WHERE workspace_id = ${workspaceId}::uuid
        AND id = ${runId}::uuid
      FOR UPDATE
    `;
    const runRow = locked[0];
    if (!runRow) {
      throw new AppError({
        code: "NOT_FOUND",
        message: "Agent run tidak ditemukan pada workspace ini.",
      });
    }

    // CP06-F02: Atomically reject event writes after terminal status (`COMPLETED | FAILED | CANCELLED`).
    if (isTerminalAgentRunStatus(runRow.status as AgentRunStatus)) {
      throw new AppError({
        code: "VERSION_CONFLICT",
        message: "Tidak dapat menambahkan event pada Agent run yang telah berakhir.",
      });
    }

    const seqRows = await client.$queryRaw<NextSeqRow[]>`
      SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq
      FROM agent_events
      WHERE workspace_id = ${workspaceId}::uuid
        AND run_id = ${runId}::uuid
    `;
    const nextSeq = Number(seqRows[0]?.next_seq ?? 1);
    if (!Number.isSafeInteger(nextSeq) || nextSeq < 1) {
      throw new AppError({
        code: "INTERNAL_ERROR",
        message: "Gagal mengalokasikan nomor urut event agent.",
      });
    }

    const created = await client.agentEvent.create({
      data: {
        workspaceId,
        runId,
        seq: nextSeq,
        type: validatedPayload.type,
        payload: validatedPayload as Prisma.InputJsonValue,
        ...(createdAt ? { createdAt } : {}),
      },
    });
    return mapAgentEventDetailsRow(created);
  }

  public async appendEvent(
    workspaceId: string,
    runId: string,
    payload: AgentEventPayload,
    tx?: TransactionScope,
  ): Promise<AgentEventDetailsRecord> {
    const validatedPayload = validateAgentEventPayload(payload.type, payload);
    try {
      return await this.runWithTx(tx, async (client) =>
        this.appendEventWithClient(client, workspaceId, runId, validatedPayload),
      );
    } catch (error) {
      if (isAppError(error)) {
        throw error;
      }
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async listEventsAfterSeq(
    workspaceId: string,
    runId: string,
    afterSeq: number,
  ): Promise<readonly AgentEventRecord[]> {
    const rows = await this.prisma.agentEvent.findMany({
      where: {
        workspaceId,
        runId,
        seq: { gt: afterSeq },
      },
      orderBy: { seq: "asc" },
    });
    return rows.map((row) => ({
      id: row.id,
      workspaceId: row.workspaceId,
      runId: row.runId,
      seq: row.seq,
      type: row.type,
      payloadRedacted: toRecordObject(row.payload),
      createdAt: row.createdAt,
    }));
  }

  public async listEventsPageAfterSeq(
    workspaceId: string,
    runId: string,
    afterSeq: number,
    limit: number,
    tx?: TransactionScope,
  ): Promise<BoundedAgentEventsSlice> {
    const client = resolvePrismaClient(this.prisma, tx);
    const safeLimit = normalizeAgentEventsPageLimit(limit);
    const safeAfterSeq = Number.isFinite(afterSeq) && afterSeq >= 0 ? Math.trunc(afterSeq) : 0;

    try {
      const rows = await client.agentEvent.findMany({
        where: {
          workspaceId,
          runId,
          seq: { gt: safeAfterSeq },
        },
        orderBy: { seq: "asc" },
        take: safeLimit + 1,
      });

      const hasMore = rows.length > safeLimit;
      const sliced = hasMore ? rows.slice(0, safeLimit) : rows;
      const events = sliced.map(mapAgentEventDetailsRow);
      const nextSeq = events.length > 0 ? events[events.length - 1]!.seq : safeAfterSeq;

      return {
        events,
        nextSeq,
        hasMore,
      };
    } catch (error) {
      if (isAppError(error)) {
        throw error;
      }
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async reapStaleActiveRunsAndCount(
    _workspaceId: string,
    userId: string,
    now: Date,
    staleThresholdMs: number,
    tx?: TransactionScope,
  ): Promise<{
    readonly reapedRunIds: readonly string[];
    readonly activeCount: number;
  }> {
    try {
      return await this.runWithTx(tx, async (client) => {
        const reapedRunIds = await this.reapStaleRunsForUserWithClient(
          client,
          userId,
          now,
          staleThresholdMs,
        );

        const activeCount = await client.agentRun.count({
          where: {
            userId,
            status: { in: ["QUEUED", "RUNNING"] },
          },
        });

        return {
          reapedRunIds,
          activeCount,
        };
      });
    } catch (error) {
      if (isAppError(error)) {
        throw error;
      }
      throw mapPrismaErrorToAppError(error);
    }
  }
}

export class PrismaBudgetLedgerRepository implements BudgetLedgerRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  public async findPeriod(
    billingProject: string,
    billingMonth: string,
  ): Promise<BudgetPeriodRecord | null> {
    const normalizedDate = new Date(`${billingMonth.slice(0, 7)}-01T00:00:00.000Z`);
    const row = await this.prisma.geminiBudgetPeriod.findUnique({
      where: {
        billingProject_billingMonth: {
          billingProject,
          billingMonth: normalizedDate,
        },
      },
    });
    if (!row) {
      return null;
    }
    return {
      id: row.id,
      billingProject: row.billingProject,
      billingMonth: row.billingMonth.toISOString().slice(0, 10),
      status: row.status,
      reservedMicrosUsd: row.reservedMicroUsd,
      settledMicrosUsd: row.actualMicroUsd,
      capMicrosUsd: row.budgetLimitMicroUsd,
      updatedAt: row.updatedAt,
    };
  }
}

export class PrismaIdempotencyRepository implements IdempotencyRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  public async find(
    workspaceId: string | null,
    operation: string,
    idempotencyKey: string,
  ): Promise<IdempotencyRecord | null> {
    const row = await this.prisma.idempotencyRecord.findFirst({
      where: {
        workspaceId,
        operation,
        idempotencyKey,
      },
    });
    if (!row) {
      return null;
    }
    const status =
      row.status === "COMPLETED" || row.status === "FAILED" ? row.status : "IN_PROGRESS";
    return {
      id: row.id,
      workspaceId: row.workspaceId,
      actorId: row.actorId,
      operation: row.operation,
      idempotencyKey: row.idempotencyKey,
      requestHash: row.requestHash,
      status,
      createdAt: row.createdAt,
    };
  }
}

interface AtomicRateLimitRow {
  readonly count: number | bigint;
  readonly expires_at: Date;
}

/**
 * Atomic PostgreSQL fixed-window rate limiter over `rate_limits` (`DG-2.2`, `CORE-07`).
 * Fails closed on persistence errors (never permits traffic when PostgreSQL cannot enforce quota).
 */
export class PrismaRateLimitRepository implements RateLimitRepository, AgentRateLimiterPort {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  public async findWindow(key: string, windowStart: Date): Promise<RateLimitRecord | null> {
    const row = await this.prisma.rateLimit.findUnique({
      where: {
        key_windowStart: { key, windowStart },
      },
    });
    if (!row) {
      return null;
    }
    return {
      key: row.key,
      windowStart: row.windowStart,
      count: row.count,
      expiresAt: row.expiresAt,
      updatedAt: row.updatedAt,
    };
  }

  public async consumeFixedWindow(
    input: AgentRateLimitConsumeInput,
  ): Promise<AgentRateLimitConsumeResult> {
    const windowMs = Math.max(1_000, Math.trunc(input.windowMs));
    const limit = Math.max(1, Math.trunc(input.limit));
    const windowStartMs = Math.floor(input.now.getTime() / windowMs) * windowMs;
    const windowStart = new Date(windowStartMs);
    const expiresAt = new Date(windowStartMs + windowMs);

    try {
      const rows = await this.prisma.$queryRaw<AtomicRateLimitRow[]>`
        INSERT INTO rate_limits (key, window_start, count, expires_at, updated_at)
        VALUES (${input.key}, ${windowStart}, 1, ${expiresAt}, ${input.now})
        ON CONFLICT (key, window_start)
        DO UPDATE SET
          count = rate_limits.count + 1,
          updated_at = ${input.now}
        RETURNING count, expires_at
      `;
      const row = rows[0];
      if (!row) {
        throw new AppError({
          code: "INTERNAL_ERROR",
          message: "Gagal mengevaluasi batas permintaan.",
        });
      }

      const count = Number(row.count);
      const effectiveExpiresAt =
        row.expires_at instanceof Date ? row.expires_at : new Date(row.expires_at);
      const allowed = count <= limit;
      const retryAfterSeconds = allowed
        ? 0
        : Math.max(1, Math.ceil((effectiveExpiresAt.getTime() - input.now.getTime()) / 1000));

      return {
        allowed,
        count,
        limit,
        retryAfterSeconds,
        expiresAt: effectiveExpiresAt,
      };
    } catch (error) {
      if (isAppError(error)) {
        throw error;
      }
      throw mapPrismaErrorToAppError(error);
    }
  }
}
