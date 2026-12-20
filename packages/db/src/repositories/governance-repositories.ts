import type { Prisma, PrismaClient } from "@prisma/client";
import type {
  AgentEventRecord,
  AgentRunRecord,
  AgentRunRepository,
  AuditLogRecord,
  AuditLogRepository,
  BudgetLedgerRepository,
  BudgetPeriodRecord,
  CursorPageRequest,
  CursorPageResult,
  IdempotencyRecord,
  IdempotencyRepository,
  RateLimitRecord,
  RateLimitRepository,
  TransactionScope,
} from "@carilaba/domain";

import { mapPrismaErrorToAppError } from "../errors/prisma-error-mapper";
import { resolvePrismaClient } from "../unit-of-work";

const DEFAULT_PAGE_LIMIT = 50;
const MAX_PAGE_LIMIT = 200;

function normalizePageLimit(limit: number): number {
  if (!Number.isFinite(limit) || limit <= 0) {
    return DEFAULT_PAGE_LIMIT;
  }
  return Math.min(Math.trunc(limit), MAX_PAGE_LIMIT);
}

function toRecordObject(value: Prisma.JsonValue): Readonly<Record<string, unknown>> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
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

export class PrismaAgentRunRepository implements AgentRunRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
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

export class PrismaRateLimitRepository implements RateLimitRepository {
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
}
