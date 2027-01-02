import { Prisma, type PrismaClient } from "@prisma/client";
import {
  formatIdrToString,
  type ActivityCursorData,
  type ActivityQueryFilters,
  type ActivityReadPersistencePort,
  type ActivityReadRow,
} from "@carilaba/domain";

import { mapPrismaErrorToAppError } from "../errors/prisma-error-mapper";

/**
 * Percobaan ke berapa saat kejadian dicatat. Hanya bilangan bulatnya yang dibaca dari payload audit;
 * `executions.attempts` selalu jumlah terakhir, jadi keliru untuk kejadian yang sudah lewat.
 */
function attemptNumberAtEvent(event: string, payload: Prisma.JsonValue): number | null {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
  const { attempts, expectedAttempts } = payload;
  // Permintaan coba lagi dicatat sebelum worker mengambilnya, jadi nomornya satu di atas yang dilihat pemilik.
  const value =
    event === "EXECUTION_RETRY_QUEUED" && typeof expectedAttempts === "number"
      ? expectedAttempts + 1
      : (attempts ?? expectedAttempts);
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

/**
 * Prisma/PostgreSQL read repository for `GET /api/activity` (`CORE-12`, `ADR-013`, `FR-CORE-018`).
 *
 * Security & performance guarantees:
 * - Strictly scoped by `workspaceId` from trusted server session on every primary and hydration query.
 * - Preserves full multi-epoch history by default (reset demo NEVER hides prior epochs).
 * - Deterministic keyset pagination `ORDER BY created_at DESC, id DESC`, `take: limit + 1`.
 * - Anti-N+1 bounded batch hydration (`WHERE workspace_id = $1 AND id IN (...)`) for proposals,
 *   approvals, and executions.
 * - NEVER returns raw `payload_redacted`, secrets, tokens, or user email addresses.
 */
export class PrismaActivityRepository implements ActivityReadPersistencePort {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  public async listActivity(params: {
    readonly workspaceId: string;
    readonly filters: ActivityQueryFilters;
    readonly cursor: ActivityCursorData | null;
    readonly limit: number;
  }): Promise<{
    readonly rows: readonly ActivityReadRow[];
    readonly hasMore: boolean;
  }> {
    const safeLimit = Math.max(1, Math.min(Math.trunc(params.limit), 50));

    try {
      const andClauses: Prisma.AuditLogWhereInput[] = [{ workspaceId: params.workspaceId }];

      if (params.filters.category) {
        switch (params.filters.category) {
          case "AGENT":
            andClauses.push({
              OR: [
                { event: { startsWith: "AGENT_" } },
                { event: { startsWith: "GEMINI_CONSENT_" } },
              ],
            });
            break;
          case "DECISION":
            andClauses.push({ event: { startsWith: "PROPOSAL_" } });
            break;
          case "EXECUTION":
            andClauses.push({ event: { startsWith: "EXECUTION_" } });
            break;
          case "CATALOG":
            andClauses.push({
              OR: [
                { event: { startsWith: "CATALOG_" } },
                { event: { startsWith: "CONNECTION_" } },
                { event: { startsWith: "PRODUCT_COST_" } },
                { event: { startsWith: "PRICE_RECOMMENDATIONS_" } },
              ],
            });
            break;
          case "SYSTEM":
            andClauses.push({
              OR: [{ event: { startsWith: "AUTH_" } }, { event: { startsWith: "DEMO_RESET_" } }],
            });
            break;
        }
      }

      if (params.filters.entityType !== null) {
        andClauses.push({ entityType: params.filters.entityType });
      }
      if (params.filters.entityId !== null) {
        andClauses.push({ entityId: params.filters.entityId });
      }
      if (params.filters.proposalId !== null) {
        andClauses.push({ proposalId: params.filters.proposalId });
      }
      if (params.filters.executionId !== null) {
        andClauses.push({ executionId: params.filters.executionId });
      }
      if (params.filters.resetEpoch !== null) {
        andClauses.push({ resetEpoch: params.filters.resetEpoch });
      }

      if (params.filters.agentRunId !== null) {
        // Resolve full workspace-scoped chain: agent run + linked proposals + linked executions
        const linkedProposals = await this.prisma.proposal.findMany({
          where: {
            workspaceId: params.workspaceId,
            agentRunId: params.filters.agentRunId,
          },
          select: { id: true },
          take: 200,
        });
        const proposalIds = linkedProposals.map((p) => p.id);

        const linkedExecutions =
          proposalIds.length > 0
            ? await this.prisma.execution.findMany({
                where: {
                  workspaceId: params.workspaceId,
                  proposalId: { in: proposalIds },
                },
                select: { id: true },
                take: 500,
              })
            : [];
        const executionIds = linkedExecutions.map((e) => e.id);

        const runChainOr: Prisma.AuditLogWhereInput[] = [
          { entityType: "AgentRun", entityId: params.filters.agentRunId },
          { entityType: "agent_run", entityId: params.filters.agentRunId },
        ];
        if (proposalIds.length > 0) {
          runChainOr.push({ proposalId: { in: proposalIds } });
        }
        if (executionIds.length > 0) {
          runChainOr.push({ executionId: { in: executionIds } });
        }
        andClauses.push({ OR: runChainOr });
      }

      if (params.cursor !== null) {
        andClauses.push({
          OR: [
            { createdAt: { lt: params.cursor.createdAt } },
            {
              createdAt: params.cursor.createdAt,
              id: { lt: params.cursor.id },
            },
          ],
        });
      }

      const rawLogs = await this.prisma.auditLog.findMany({
        where: { AND: andClauses },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: safeLimit + 1,
        select: {
          id: true,
          createdAt: true,
          resetEpoch: true,
          correlationId: true,
          event: true,
          actorType: true,
          actorId: true,
          entityType: true,
          entityId: true,
          proposalId: true,
          executionId: true,
          version: true,
          payloadRedacted: true,
        },
      });

      const hasMore = rawLogs.length > safeLimit;
      const pageLogs = hasMore ? rawLogs.slice(0, safeLimit) : rawLogs;

      if (pageLogs.length === 0) {
        return { rows: [], hasMore: false };
      }

      const proposalIdSet = new Set<string>();
      const executionIdSet = new Set<string>();
      for (const log of pageLogs) {
        if (log.proposalId) {
          proposalIdSet.add(log.proposalId);
        }
        if (log.executionId) {
          executionIdSet.add(log.executionId);
        }
      }

      // Bounded anti-N+1 hydration strictly scoped by workspaceId
      const [proposals, executions] = await Promise.all([
        proposalIdSet.size > 0
          ? this.prisma.proposal.findMany({
              where: {
                workspaceId: params.workspaceId,
                id: { in: Array.from(proposalIdSet) },
              },
              select: {
                id: true,
                version: true,
                agentRunId: true,
                approval: {
                  select: {
                    id: true,
                  },
                },
              },
            })
          : Promise.resolve([]),
        executionIdSet.size > 0
          ? this.prisma.execution.findMany({
              where: {
                workspaceId: params.workspaceId,
                id: { in: Array.from(executionIdSet) },
              },
              select: {
                id: true,
                proposalId: true,
                approvalId: true,
                listingId: true,
                status: true,
                expectedPrice: true,
                targetPrice: true,
                readBackPrice: true,
                readBackAt: true,
                providerRequestId: true,
                attempts: true,
                lastErrorCode: true,
              },
            })
          : Promise.resolve([]),
      ]);

      const proposalById = new Map(proposals.map((p) => [p.id, p]));
      const executionById = new Map(executions.map((e) => [e.id, e]));

      const rows: ActivityReadRow[] = pageLogs.map((log) => {
        const exec = log.executionId ? executionById.get(log.executionId) : undefined;
        const resolvedProposalId = log.proposalId ?? exec?.proposalId ?? null;
        const prop = resolvedProposalId ? proposalById.get(resolvedProposalId) : undefined;
        const agentRunId =
          prop?.agentRunId ??
          ((log.entityType === "AgentRun" || log.entityType === "agent_run") && log.entityId
            ? log.entityId
            : null);

        return {
          id: log.id,
          createdAt: log.createdAt,
          resetEpoch: log.resetEpoch ?? 0n,
          correlationId: log.correlationId,
          eventType: log.event,
          actorType: log.actorType,
          actorId: log.actorId,
          entityType: log.entityType ?? "Workspace",
          entityId: log.entityId,
          attemptNumber: attemptNumberAtEvent(log.event, log.payloadRedacted),
          links: {
            agentRunId,
            proposalId: resolvedProposalId,
            proposalVersion: log.version ?? prop?.version ?? null,
            approvalId: exec?.approvalId ?? prop?.approval?.id ?? null,
            executionId: log.executionId,
            listingId: exec?.listingId ?? (log.entityType === "Listing" ? log.entityId : null),
          },
          evidence: {
            expectedPrice: exec ? formatIdrToString(exec.expectedPrice) : null,
            targetPrice: exec ? formatIdrToString(exec.targetPrice) : null,
            observedPrice:
              exec && exec.readBackPrice !== null ? formatIdrToString(exec.readBackPrice) : null,
            readBackAt: exec?.readBackAt ?? null,
            providerRequestId: exec?.providerRequestId ?? null,
            executionStatus: exec?.status ?? null,
            attempts: exec?.attempts ?? null,
            errorCode: exec?.lastErrorCode ?? null,
          },
        };
      });

      return { rows, hasMore };
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }
}
