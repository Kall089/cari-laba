import { randomUUID } from "node:crypto";

import { Prisma, type PrismaClient } from "@prisma/client";
import {
  buildAttemptIdempotencyKey,
  MAX_EXECUTION_ATTEMPTS,
  OUTBOX_EVENT_TYPE_PRICE_EXECUTION,
  parseCanonicalProvider,
  parseDecimalRate,
  providerCapabilitySchema,
  UNKNOWN_VERIFICATION_WINDOW_MS,
  verificationEvidenceSchema,
  type ApplyUnknownReconciliationDecisionInput,
  type AttemptNumber,
  type ClaimedOutboxRecord,
  type ClaimedUnknownExecutionContext,
  type ClaimExecutionForProcessingResult,
  type ErrorCode,
  type ExecutionStatus,
  type FinalizeClaimedExecutionInput,
  type LostQueueJobCandidate,
  type OperationalMetricsSnapshotDto,
  type OutboxStatus,
  type ProviderCapability,
  type UnknownReconcileCandidate,
  type WorkerExecutionPersistencePort,
} from "@carilaba/domain";

import { mapPrismaErrorToAppError } from "../errors/prisma-error-mapper";
import { DEFAULT_TX_OPTIONS, type PrismaClientOrTransaction } from "../unit-of-work";
import { toCurrencyCode } from "./catalog-repositories";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function resolvePriorExecutionCorrelationId(
  tx: PrismaClientOrTransaction,
  workspaceId: string,
  executionId: string,
): Promise<string> {
  const latestAudit = await tx.auditLog.findFirst({
    where: { workspaceId, executionId, correlationId: { not: null } },
    orderBy: { createdAt: "desc" },
    select: { correlationId: true },
  });
  return latestAudit?.correlationId ?? randomUUID();
}

function toNullableAuditUuid(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }
  return UUID_PATTERN.test(value) ? value : null;
}

function parseCapabilities(value: Prisma.JsonValue | unknown): readonly ProviderCapability[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const result: ProviderCapability[] = [];
  for (const item of value) {
    const parsed = providerCapabilitySchema.safeParse(item);
    if (parsed.success) {
      result.push(parsed.data);
    }
  }
  return result;
}

interface RawClaimedOutboxRow {
  event_id: string;
  workspace_id: string;
  execution_id: string;
  type: string;
  status: OutboxStatus;
  attempts: number;
  claim_token: string;
  correlation_id: string | null;
  execution_status: ExecutionStatus;
  execution_reset_epoch: bigint | string;
  workspace_reset_epoch: bigint | string;
}

interface RawWorkspaceRow {
  id: string;
  reset_state: string;
  reset_epoch: bigint | string;
}

interface RawLockedExecutionClaimRow {
  id: string;
  workspace_id: string;
  proposal_id: string;
  proposal_item_id: string;
  approval_id: string;
  approval_item_id: string;
  listing_id: string;
  status: ExecutionStatus;
  attempts: number;
  can_retry: boolean;
  execute_by: Date;
  lease_token: string | null;
  lease_until: Date | null;
  expected_price: bigint | string;
  target_price: bigint | string;
  reset_epoch: bigint | string;
  started_at: Date | null;
}

interface RawActiveReservationRow {
  id: string;
  listing_id: string;
  holder_type: "PROPOSAL" | "EXECUTION";
  execution_id: string | null;
  reason: string;
}

interface RawLostJobRow {
  event_id: string;
  workspace_id: string;
  execution_id: string;
  published_at: Date;
  correlation_id: string | null;
}

interface RawExpiredQueuedRow {
  id: string;
  workspace_id: string;
}

interface RawExpiredLeaseRow {
  id: string;
  workspace_id: string;
}

interface RawUnknownReconcileCandidateRow {
  id: string;
  workspace_id: string;
  unknown_at: Date;
  verify_by: Date;
}

interface RawLockedUnknownExecutionRow {
  id: string;
  workspace_id: string;
  proposal_id: string;
  listing_id: string;
  status: ExecutionStatus;
  attempts: number;
  execute_by: Date;
  unknown_at: Date | null;
  verify_by: Date | null;
  lease_token: string | null;
  lease_until: Date | null;
  expected_price: bigint | string;
  target_price: bigint | string;
  reset_epoch: bigint | string;
  last_error_metadata: Prisma.JsonValue | null;
}

function extractCompletedCheckOffsets(metadata: Prisma.JsonValue | null): number[] {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return [];
  }
  const raw = (metadata as Record<string, unknown>).verificationCheckOffsetsSec;
  if (!Array.isArray(raw)) {
    return [];
  }
  const unique = new Set<number>();
  for (const item of raw) {
    if (typeof item === "number" && Number.isInteger(item) && item >= 0) {
      unique.add(item);
    }
  }
  return Array.from(unique).sort((a, b) => a - b);
}

function mergeErrorMetadataWithOffsets(
  existing: Prisma.JsonValue | null,
  extraOffsets: readonly number[],
  extraFields?: Readonly<Record<string, unknown>>,
): Prisma.InputJsonValue {
  const base: Record<string, unknown> =
    existing && typeof existing === "object" && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};
  const merged = new Set<number>(extractCompletedCheckOffsets(existing));
  for (const offset of extraOffsets) {
    if (Number.isInteger(offset) && offset >= 0) {
      merged.add(offset);
    }
  }
  return {
    ...base,
    ...(extraFields ?? {}),
    verificationCheckOffsetsSec: Array.from(merged).sort((a, b) => a - b),
  } as Prisma.InputJsonValue;
}

/**
 * PostgreSQL / Prisma persistence adapter for CORE-11 Outbox Publisher, Sweeper,
 * and 7-Step Price Execution Worker (`ADR-004`, `ADR-007`, `ADR-012`).
 *
 * Guarantees:
 * - Zero HTTP calls inside any PostgreSQL transaction (`APPROVAL_EXECUTION_SPEC.md §7.10`).
 * - Deadlock-free canonical lock order:
 *   `workspaces FOR SHARE` -> `proposals` -> `products` -> `marketplace_connections`
 *   -> `marketplace_listings` -> `executions` -> `listing_reservations` `FOR UPDATE`.
 * - Enforces every raw SQL CHECK constraint (`chk_executions_lease_pair`,
 *   `chk_executions_verified_requires_read_back`, `chk_executions_unknown_requires_deadlines`,
 *   `chk_outbox_claim_requires_timestamp`, `chk_audit_logs_user_actor_requires_id`).
 */
export class PrismaWorkerExecutionRepository implements WorkerExecutionPersistencePort {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  private async appendAuditLog(
    client: PrismaClientOrTransaction,
    input: {
      readonly workspaceId: string;
      readonly actorType: "WORKER" | "SYSTEM";
      readonly event: string;
      readonly entityType: string;
      readonly entityId: string;
      readonly proposalId: string | null;
      readonly executionId: string | null;
      readonly version: number | null;
      readonly correlationId: string;
      readonly resetEpoch: bigint;
      readonly payloadRedacted: Record<string, unknown>;
      readonly createdAt: Date;
    },
  ): Promise<void> {
    await client.auditLog.create({
      data: {
        workspaceId: input.workspaceId,
        actorType: input.actorType,
        actorId: null,
        event: input.event,
        entityType: input.entityType,
        entityId: input.entityId,
        proposalId: input.proposalId,
        executionId: input.executionId,
        version: input.version,
        correlationId: toNullableAuditUuid(input.correlationId),
        resetEpoch: input.resetEpoch,
        payloadRedacted: input.payloadRedacted as Prisma.InputJsonValue,
        createdAt: input.createdAt,
      },
    });
  }

  public async claimDueOutboxBatch(
    limit: number,
    now: Date,
    claimLeaseMs: number,
  ): Promise<readonly ClaimedOutboxRecord[]> {
    const safeLimit = Math.max(1, Math.min(Math.trunc(limit), 100));
    const staleClaimCutoff = new Date(now.getTime() - claimLeaseMs);
    const claimToken = randomUUID();

    try {
      const rows = await this.prisma.$transaction(async (tx) => {
        return tx.$queryRaw<RawClaimedOutboxRow[]>(Prisma.sql`
          WITH due AS (
            SELECT o.event_id
            FROM outbox o
            WHERE o.status = 'PENDING'
              AND o.type = ${OUTBOX_EVENT_TYPE_PRICE_EXECUTION}
              AND o.execution_id IS NOT NULL
              AND o.next_attempt_at <= ${now}
              AND (o.claim_token IS NULL OR o.claimed_at <= ${staleClaimCutoff})
            ORDER BY o.next_attempt_at ASC, o.created_at ASC
            LIMIT ${safeLimit}
            FOR UPDATE OF o SKIP LOCKED
          ),
          claimed AS (
            UPDATE outbox o
            SET
              claim_token = ${claimToken}::uuid,
              claimed_at = ${now}
            FROM due
            WHERE o.event_id = due.event_id
            RETURNING
              o.event_id,
              o.workspace_id,
              o.execution_id,
              o.type,
              o.status,
              o.attempts,
              o.claim_token,
              o.payload->>'correlationId' AS correlation_id
          )
          SELECT
            c.event_id,
            c.workspace_id,
            c.execution_id,
            c.type,
            c.status,
            c.attempts,
            c.claim_token,
            c.correlation_id,
            e.status AS execution_status,
            e.reset_epoch AS execution_reset_epoch,
            w.reset_epoch AS workspace_reset_epoch
          FROM claimed c
          INNER JOIN executions e
            ON e.workspace_id = c.workspace_id AND e.id = c.execution_id
          INNER JOIN workspaces w
            ON w.id = c.workspace_id
        `);
      }, DEFAULT_TX_OPTIONS);

      return rows.map((row) => ({
        eventId: row.event_id,
        workspaceId: row.workspace_id,
        executionId: row.execution_id,
        type: row.type,
        status: row.status,
        attempts: row.attempts,
        claimToken: row.claim_token,
        ...(row.correlation_id ? { correlationId: row.correlation_id } : {}),
        executionStatus: row.execution_status,
        executionResetEpoch: BigInt(row.execution_reset_epoch),
        workspaceResetEpoch: BigInt(row.workspace_reset_epoch),
      }));
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async markOutboxPublished(
    workspaceId: string,
    eventId: string,
    claimToken: string,
    now: Date,
  ): Promise<boolean> {
    try {
      const updated = await this.prisma.outboxEvent.updateMany({
        where: {
          workspaceId,
          eventId,
          status: "PENDING",
          claimToken,
        },
        data: {
          status: "PUBLISHED",
          publishedAt: now,
          claimToken: null,
          lastErrorCode: null,
        },
      });
      return updated.count > 0;
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async markOutboxPublishFailure(
    workspaceId: string,
    eventId: string,
    claimToken: string,
    errorCode: string,
    nextAttemptAt: Date,
  ): Promise<void> {
    try {
      await this.prisma.outboxEvent.updateMany({
        where: {
          workspaceId,
          eventId,
          status: "PENDING",
          claimToken,
        },
        data: {
          attempts: { increment: 1 },
          nextAttemptAt,
          claimToken: null,
          lastErrorCode: errorCode.slice(0, 80),
        },
      });
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async releaseStaleOutboxClaims(now: Date, claimLeaseMs: number): Promise<number> {
    const staleCutoff = new Date(now.getTime() - claimLeaseMs);
    try {
      const result = await this.prisma.outboxEvent.updateMany({
        where: {
          status: "PENDING",
          claimToken: { not: null },
          claimedAt: { lte: staleCutoff },
        },
        data: {
          claimToken: null,
          nextAttemptAt: now,
        },
      });
      return result.count;
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async listQueuedExecutionsWithPublishedOutboxOlderThan(
    now: Date,
    publishedBefore: Date,
    limit: number,
  ): Promise<readonly LostQueueJobCandidate[]> {
    const safeLimit = Math.max(1, Math.min(Math.trunc(limit), 100));
    try {
      const rows = await this.prisma.$queryRaw<RawLostJobRow[]>(Prisma.sql`
        WITH latest_published AS (
          SELECT DISTINCT ON (e.id)
            o.event_id,
            e.workspace_id,
            e.id AS execution_id,
            o.published_at,
            o.payload->>'correlationId' AS correlation_id
          FROM executions e
          INNER JOIN workspaces w
            ON w.id = e.workspace_id
          INNER JOIN outbox o
            ON o.workspace_id = e.workspace_id AND o.execution_id = e.id
          WHERE e.status = 'QUEUED'
            AND e.execute_by > ${now}
            AND w.reset_state = 'ACTIVE'
            AND w.reset_epoch = e.reset_epoch
            AND o.type = ${OUTBOX_EVENT_TYPE_PRICE_EXECUTION}
            AND o.status = 'PUBLISHED'
            AND o.published_at IS NOT NULL
            AND NOT EXISTS (
              SELECT 1
              FROM outbox op
              WHERE op.workspace_id = e.workspace_id
                AND op.execution_id = e.id
                AND op.type = ${OUTBOX_EVENT_TYPE_PRICE_EXECUTION}
                AND op.status = 'PENDING'
            )
          ORDER BY e.id, o.created_at DESC
        )
        SELECT event_id, workspace_id, execution_id, published_at, correlation_id
        FROM latest_published
        WHERE published_at <= ${publishedBefore}
        ORDER BY published_at ASC
        LIMIT ${safeLimit}
      `);

      return rows.map((row) => ({
        eventId: row.event_id,
        workspaceId: row.workspace_id,
        executionId: row.execution_id,
        publishedAt: row.published_at,
        ...(row.correlation_id ? { correlationId: row.correlation_id } : {}),
      }));
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async expirePastDeadlineQueuedExecutions(now: Date, limit: number): Promise<number> {
    const safeLimit = Math.max(1, Math.min(Math.trunc(limit), 100));
    try {
      const candidates = await this.prisma.$queryRaw<RawExpiredQueuedRow[]>(Prisma.sql`
        SELECT id, workspace_id
        FROM executions
        WHERE status = 'QUEUED'
          AND execute_by <= ${now}
        ORDER BY execute_by ASC
        LIMIT ${safeLimit}
      `);

      let expiredCount = 0;
      for (const candidate of candidates) {
        const applied = await this.prisma.$transaction(async (tx) => {
          // Canonical lock hierarchy: lock workspace FOR SHARE before executions (MEDIUM-4 Cycle B).
          await tx.$queryRaw(Prisma.sql`
            SELECT id
            FROM workspaces
            WHERE id = ${candidate.workspace_id}::uuid
            FOR SHARE
          `);

          const rows = await tx.$queryRaw<RawLockedExecutionClaimRow[]>(Prisma.sql`
            SELECT
              id, workspace_id, proposal_id, proposal_item_id, approval_id, approval_item_id,
              listing_id, status, attempts, can_retry, execute_by, lease_token, lease_until,
              expected_price, target_price, reset_epoch, started_at
            FROM executions
            WHERE workspace_id = ${candidate.workspace_id}::uuid
              AND id = ${candidate.id}::uuid
            FOR UPDATE SKIP LOCKED
          `);

          const exec = rows[0];
          if (!exec || exec.status !== "QUEUED" || exec.execute_by.getTime() > now.getTime()) {
            return false;
          }

          const listing = await tx.marketplaceListing.findUnique({
            where: { workspaceId_id: { workspaceId: exec.workspace_id, id: exec.listing_id } },
            select: { requiresReconciliation: true },
          });

          await tx.execution.update({
            where: { workspaceId_id: { workspaceId: exec.workspace_id, id: exec.id } },
            data: {
              status: "EXPIRED",
              canRetry: false,
              leaseToken: null,
              leaseUntil: null,
              lastErrorCode: "EXPIRED",
              finishedAt: now,
              updatedAt: now,
            },
          });

          if (listing && !listing.requiresReconciliation) {
            await tx.listingReservation.updateMany({
              where: {
                workspaceId: exec.workspace_id,
                listingId: exec.listing_id,
                holderType: "EXECUTION",
                executionId: exec.id,
                releasedAt: null,
              },
              data: {
                releasedAt: now,
                releaseReason: "EXPIRED",
              },
            });
          }

          await tx.outboxEvent.updateMany({
            where: {
              workspaceId: exec.workspace_id,
              executionId: exec.id,
              status: "PENDING",
            },
            data: {
              status: "PUBLISHED",
              publishedAt: now,
              claimToken: null,
              lastErrorCode: "EXPIRED",
            },
          });

          const priorCorrelationId = await resolvePriorExecutionCorrelationId(
            tx,
            exec.workspace_id,
            exec.id,
          );
          await this.appendAuditLog(tx, {
            workspaceId: exec.workspace_id,
            actorType: "SYSTEM",
            event: "EXECUTION_EXPIRED",
            entityType: "Execution",
            entityId: exec.id,
            proposalId: exec.proposal_id,
            executionId: exec.id,
            version: null,
            correlationId: priorCorrelationId,
            resetEpoch: BigInt(exec.reset_epoch),
            payloadRedacted: {
              reason: "execute_by_deadline_exceeded_sweeper",
              executeBy: exec.execute_by.toISOString(),
              expiredAt: now.toISOString(),
              externalWritesTriggered: 0,
            },
            createdAt: now,
          });

          return true;
        }, DEFAULT_TX_OPTIONS);

        if (applied) {
          expiredCount += 1;
        }
      }

      return expiredCount;
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  /**
   * Expires retry eligibility (`can_retry = false`) and releases `FAILED_RETRYABLE` reservations
   * for `FAILED` executions whose `execute_by` window has passed (`PHE-A02` / `PHE-B03`),
   * preventing permanent `409 LISTING_BUSY` lockouts when the Owner neither retries nor abandons.
   */
  public async expirePastDeadlineRetryableFailedExecutions(
    now: Date,
    limit: number,
  ): Promise<number> {
    const safeLimit = Math.max(1, Math.min(Math.trunc(limit), 100));
    try {
      const candidates = await this.prisma.$queryRaw<RawExpiredQueuedRow[]>(Prisma.sql`
        SELECT id, workspace_id
        FROM executions
        WHERE status = 'FAILED'
          AND can_retry = true
          AND retry_disabled_at IS NULL
          AND execute_by <= ${now}
        ORDER BY execute_by ASC
        LIMIT ${safeLimit}
      `);

      let expiredCount = 0;
      for (const candidate of candidates) {
        const applied = await this.prisma.$transaction(async (tx) => {
          await tx.$queryRaw(Prisma.sql`
            SELECT id
            FROM workspaces
            WHERE id = ${candidate.workspace_id}::uuid
            FOR SHARE
          `);

          const rows = await tx.$queryRaw<
            Array<
              RawLockedExecutionClaimRow & {
                readonly retry_disabled_at: Date | null;
              }
            >
          >(Prisma.sql`
            SELECT
              id, workspace_id, proposal_id, proposal_item_id, approval_id, approval_item_id,
              listing_id, status, attempts, can_retry, execute_by, lease_token, lease_until,
              expected_price, target_price, reset_epoch, started_at, retry_disabled_at
            FROM executions
            WHERE workspace_id = ${candidate.workspace_id}::uuid
              AND id = ${candidate.id}::uuid
            FOR UPDATE SKIP LOCKED
          `);

          const exec = rows[0];
          if (
            !exec ||
            exec.status !== "FAILED" ||
            !exec.can_retry ||
            exec.retry_disabled_at !== null ||
            exec.execute_by.getTime() > now.getTime()
          ) {
            return false;
          }

          const listing = await tx.marketplaceListing.findUnique({
            where: { workspaceId_id: { workspaceId: exec.workspace_id, id: exec.listing_id } },
            select: { requiresReconciliation: true },
          });

          await tx.execution.update({
            where: { workspaceId_id: { workspaceId: exec.workspace_id, id: exec.id } },
            data: {
              canRetry: false,
              updatedAt: now,
            },
          });

          if (listing && !listing.requiresReconciliation) {
            await tx.listingReservation.updateMany({
              where: {
                workspaceId: exec.workspace_id,
                listingId: exec.listing_id,
                holderType: "EXECUTION",
                executionId: exec.id,
                reason: "FAILED_RETRYABLE",
                releasedAt: null,
              },
              data: {
                releasedAt: now,
                releaseReason: "EXPIRED",
              },
            });
          }

          const priorCorrelationId = await resolvePriorExecutionCorrelationId(
            tx,
            exec.workspace_id,
            exec.id,
          );
          await this.appendAuditLog(tx, {
            workspaceId: exec.workspace_id,
            actorType: "SYSTEM",
            event: "EXECUTION_RETRY_EXPIRED",
            entityType: "Execution",
            entityId: exec.id,
            proposalId: exec.proposal_id,
            executionId: exec.id,
            version: null,
            correlationId: priorCorrelationId,
            resetEpoch: BigInt(exec.reset_epoch),
            payloadRedacted: {
              reason: "retry_execute_by_deadline_exceeded_sweeper",
              attempts: exec.attempts,
              executeBy: exec.execute_by.toISOString(),
              expiredAt: now.toISOString(),
              externalWritesTriggered: 0,
            },
            createdAt: now,
          });

          return true;
        }, DEFAULT_TX_OPTIONS);

        if (applied) {
          expiredCount += 1;
        }
      }

      return expiredCount;
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  /**
   * Transitions expired-lease `EXECUTING` executions safely to `UNKNOWN` (`UNKNOWN_RECONCILING`)
   * instead of blind-retrying, per APPROVAL_EXECUTION_SPEC.md §8.1 ("worker mati setelah write
   * sebelum menyimpan hasil -> UNKNOWN").
   */
  public async transitionExpiredExecutionLeasesToUnknown(
    now: Date,
    limit: number,
  ): Promise<number> {
    const safeLimit = Math.max(1, Math.min(Math.trunc(limit), 100));
    try {
      const candidates = await this.prisma.$queryRaw<RawExpiredLeaseRow[]>(Prisma.sql`
        SELECT id, workspace_id
        FROM executions
        WHERE status = 'EXECUTING'
          AND lease_until IS NOT NULL
          AND lease_until <= ${now}
        ORDER BY lease_until ASC
        LIMIT ${safeLimit}
      `);

      let transitioned = 0;
      for (const candidate of candidates) {
        const applied = await this.prisma.$transaction(async (tx) => {
          // Canonical lock hierarchy: lock workspace FOR SHARE before executions (MEDIUM-4 Cycle B).
          await tx.$queryRaw(Prisma.sql`
            SELECT id
            FROM workspaces
            WHERE id = ${candidate.workspace_id}::uuid
            FOR SHARE
          `);

          const rows = await tx.$queryRaw<RawLockedExecutionClaimRow[]>(Prisma.sql`
            SELECT
              id, workspace_id, proposal_id, proposal_item_id, approval_id, approval_item_id,
              listing_id, status, attempts, can_retry, execute_by, lease_token, lease_until,
              expected_price, target_price, reset_epoch, started_at
            FROM executions
            WHERE workspace_id = ${candidate.workspace_id}::uuid
              AND id = ${candidate.id}::uuid
            FOR UPDATE SKIP LOCKED
          `);

          const exec = rows[0];
          if (
            !exec ||
            exec.status !== "EXECUTING" ||
            !exec.lease_until ||
            exec.lease_until.getTime() > now.getTime()
          ) {
            return false;
          }

          const verifyBy = new Date(now.getTime() + UNKNOWN_VERIFICATION_WINDOW_MS);

          await tx.execution.update({
            where: { workspaceId_id: { workspaceId: exec.workspace_id, id: exec.id } },
            data: {
              status: "UNKNOWN",
              canRetry: false,
              leaseToken: null,
              leaseUntil: null,
              unknownAt: now,
              verifyBy,
              lastErrorCode: "PROVIDER_UNAVAILABLE",
              lastErrorMetadata: {
                reason: "worker_lease_expired_unknown",
                expiredLeaseUntil: exec.lease_until.toISOString(),
                verificationCheckOffsetsSec: [],
              } as Prisma.InputJsonValue,
              updatedAt: now,
            },
          });

          await tx.executionAttempt.updateMany({
            where: {
              workspaceId: exec.workspace_id,
              executionId: exec.id,
              attemptNumber: exec.attempts,
              status: "STARTED",
            },
            data: {
              status: "UNKNOWN",
              errorCode: "PROVIDER_UNAVAILABLE",
              errorMessageSafe:
                "Lease worker habis sebelum hasil eksekusi dikonfirmasi. Memerlukan read-back rekonsiliasi.",
              finishedAt: now,
            },
          });

          await tx.listingReservation.updateMany({
            where: {
              workspaceId: exec.workspace_id,
              listingId: exec.listing_id,
              holderType: "EXECUTION",
              executionId: exec.id,
              releasedAt: null,
            },
            data: {
              reason: "UNKNOWN_RECONCILING",
            },
          });

          const priorCorrelationId = await resolvePriorExecutionCorrelationId(
            tx,
            exec.workspace_id,
            exec.id,
          );
          await this.appendAuditLog(tx, {
            workspaceId: exec.workspace_id,
            actorType: "SYSTEM",
            event: "EXECUTION_LEASE_EXPIRED_UNKNOWN",
            entityType: "Execution",
            entityId: exec.id,
            proposalId: exec.proposal_id,
            executionId: exec.id,
            version: null,
            correlationId: priorCorrelationId,
            resetEpoch: BigInt(exec.reset_epoch),
            payloadRedacted: {
              attempts: exec.attempts,
              unknownAt: now.toISOString(),
              verifyBy: verifyBy.toISOString(),
              blindWriteRetryAllowed: false,
            },
            createdAt: now,
          });

          return true;
        }, DEFAULT_TX_OPTIONS);

        if (applied) {
          transitioned += 1;
        }
      }

      return transitioned;
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async claimExecutionForProcessing(input: {
    readonly executionId: string;
    readonly leaseDurationMs: number;
    readonly correlationId: string;
    readonly now: Date;
  }): Promise<ClaimExecutionForProcessingResult> {
    try {
      const refRow = await this.prisma.execution.findFirst({
        where: { id: input.executionId },
        select: {
          id: true,
          workspaceId: true,
          proposalId: true,
          proposalItemId: true,
          approvalItemId: true,
          listingId: true,
          listing: {
            select: {
              productId: true,
              connectionId: true,
            },
          },
        },
      });

      if (!refRow) {
        return { outcome: "NOT_FOUND" };
      }

      return await this.prisma.$transaction(async (tx) => {
        // Canonical deadlock-free lock hierarchy:
        // workspaces FOR SHARE -> proposals -> products -> marketplace_connections -> marketplace_listings -> executions -> listing_reservations
        const wsRows = await tx.$queryRaw<RawWorkspaceRow[]>(Prisma.sql`
          SELECT id, reset_state::text AS reset_state, reset_epoch
          FROM workspaces
          WHERE id = ${refRow.workspaceId}::uuid
          FOR SHARE
        `);
        const ws = wsRows[0];
        if (!ws) {
          return { outcome: "NOT_FOUND" };
        }

        await tx.$queryRaw(Prisma.sql`
          SELECT id FROM proposals
          WHERE workspace_id = ${refRow.workspaceId}::uuid AND id = ${refRow.proposalId}::uuid
          FOR UPDATE
        `);
        await tx.$queryRaw(Prisma.sql`
          SELECT id FROM products
          WHERE workspace_id = ${refRow.workspaceId}::uuid AND id = ${refRow.listing.productId}::uuid
          FOR UPDATE
        `);
        await tx.$queryRaw(Prisma.sql`
          SELECT id FROM marketplace_connections
          WHERE workspace_id = ${refRow.workspaceId}::uuid AND id = ${refRow.listing.connectionId}::uuid
          FOR UPDATE
        `);
        await tx.$queryRaw(Prisma.sql`
          SELECT id FROM marketplace_listings
          WHERE workspace_id = ${refRow.workspaceId}::uuid AND id = ${refRow.listingId}::uuid
          FOR UPDATE
        `);

        const execRows = await tx.$queryRaw<RawLockedExecutionClaimRow[]>(Prisma.sql`
          SELECT
            id, workspace_id, proposal_id, proposal_item_id, approval_id, approval_item_id,
            listing_id, status, attempts, can_retry, execute_by, lease_token, lease_until,
            expected_price, target_price, reset_epoch, started_at
          FROM executions
          WHERE workspace_id = ${refRow.workspaceId}::uuid
            AND id = ${refRow.id}::uuid
          FOR UPDATE
        `);

        const exec = execRows[0];
        if (!exec) {
          return { outcome: "NOT_FOUND" };
        }

        // Duplicate delivery or already in-flight/terminal (`R02`)
        if (exec.status !== "QUEUED") {
          return {
            outcome: "ALREADY_CLAIMED_OR_TERMINAL",
            currentStatus: exec.status,
          };
        }

        if (ws.reset_state !== "ACTIVE") {
          return { outcome: "DEFER_WORKSPACE_RESETTING" };
        }

        const execResetEpoch = BigInt(exec.reset_epoch);
        const wsResetEpoch = BigInt(ws.reset_epoch);

        const [proposal, proposalItem, approval, approvalItem, listing, latestCost, reservations] =
          await Promise.all([
            tx.proposal.findUnique({
              where: { workspaceId_id: { workspaceId: refRow.workspaceId, id: exec.proposal_id } },
              select: { id: true, status: true, version: true },
            }),
            tx.proposalItem.findUnique({
              where: {
                workspaceId_id: { workspaceId: refRow.workspaceId, id: exec.proposal_item_id },
              },
              select: {
                id: true,
                costVersion: true,
                effectiveFeeRate: true,
                expectedPrice: true,
                targetPrice: true,
              },
            }),
            tx.approval.findUnique({
              where: { workspaceId_id: { workspaceId: refRow.workspaceId, id: exec.approval_id } },
              select: {
                id: true,
                decision: true,
                proposalVersion: true,
                actorId: true,
                actor: { select: { status: true } },
              },
            }),
            tx.approvalItem.findUnique({
              where: {
                workspaceId_id: { workspaceId: refRow.workspaceId, id: exec.approval_item_id },
              },
              select: { id: true, listingId: true },
            }),
            tx.marketplaceListing.findUnique({
              where: { workspaceId_id: { workspaceId: refRow.workspaceId, id: exec.listing_id } },
              include: {
                product: { select: { status: true } },
                connection: {
                  select: {
                    id: true,
                    provider: true,
                    status: true,
                    feeRate: true,
                    capabilities: true,
                  },
                },
              },
            }),
            tx.productCost.findFirst({
              where: {
                workspaceId: refRow.workspaceId,
                productId: refRow.listing.productId,
              },
              orderBy: { version: "desc" },
              select: { version: true, completeness: true },
            }),
            tx.$queryRaw<RawActiveReservationRow[]>(Prisma.sql`
              SELECT id, listing_id, holder_type, execution_id, reason::text AS reason
              FROM listing_reservations
              WHERE workspace_id = ${refRow.workspaceId}::uuid
                AND listing_id = ${exec.listing_id}::uuid
                AND released_at IS NULL
              FOR UPDATE
            `),
          ]);

        const approverMembership = approval
          ? await tx.workspaceMember.findUnique({
              where: {
                workspaceId_userId: {
                  workspaceId: refRow.workspaceId,
                  userId: approval.actorId,
                },
              },
              select: { role: true },
            })
          : null;

        // R09: executeBy expired before worker started -> EXPIRED with 0 external writes
        if (input.now.getTime() >= exec.execute_by.getTime()) {
          await tx.execution.update({
            where: { workspaceId_id: { workspaceId: refRow.workspaceId, id: exec.id } },
            data: {
              status: "EXPIRED",
              canRetry: false,
              leaseToken: null,
              leaseUntil: null,
              lastErrorCode: "EXPIRED",
              finishedAt: input.now,
              updatedAt: input.now,
            },
          });

          if (listing && !listing.requiresReconciliation) {
            await tx.listingReservation.updateMany({
              where: {
                workspaceId: refRow.workspaceId,
                listingId: exec.listing_id,
                holderType: "EXECUTION",
                executionId: exec.id,
                releasedAt: null,
              },
              data: {
                releasedAt: input.now,
                releaseReason: "EXPIRED",
              },
            });
          }

          await this.appendAuditLog(tx, {
            workspaceId: refRow.workspaceId,
            actorType: "WORKER",
            event: "EXECUTION_EXPIRED",
            entityType: "Execution",
            entityId: exec.id,
            proposalId: exec.proposal_id,
            executionId: exec.id,
            version: proposal?.version ?? null,
            correlationId: input.correlationId,
            resetEpoch: execResetEpoch,
            payloadRedacted: {
              reason: "execute_by_exceeded_before_worker_claim",
              executeBy: exec.execute_by.toISOString(),
              externalWritesTriggered: 0,
            },
            createdAt: input.now,
          });

          return { outcome: "EXPIRED_BEFORE_CLAIM" };
        }

        const abortPrecondition = async (
          terminalStatus: "FAILED" | "STALE",
          errorCode: ErrorCode,
          releaseReason: "STALE" | "RETRY_EXHAUSTED" | "RESET_DEMO",
          reasonDetail: string,
        ): Promise<ClaimExecutionForProcessingResult> => {
          await tx.execution.update({
            where: { workspaceId_id: { workspaceId: refRow.workspaceId, id: exec.id } },
            data: {
              status: terminalStatus,
              canRetry: false,
              leaseToken: null,
              leaseUntil: null,
              lastErrorCode: errorCode,
              lastErrorMetadata: { reason: reasonDetail } as Prisma.InputJsonValue,
              finishedAt: input.now,
              updatedAt: input.now,
            },
          });

          if (listing && !listing.requiresReconciliation) {
            await tx.listingReservation.updateMany({
              where: {
                workspaceId: refRow.workspaceId,
                listingId: exec.listing_id,
                holderType: "EXECUTION",
                executionId: exec.id,
                releasedAt: null,
              },
              data: {
                releasedAt: input.now,
                releaseReason,
              },
            });
          }

          await this.appendAuditLog(tx, {
            workspaceId: refRow.workspaceId,
            actorType: "WORKER",
            event: terminalStatus === "STALE" ? "EXECUTION_STALE" : "EXECUTION_FAILED",
            entityType: "Execution",
            entityId: exec.id,
            proposalId: exec.proposal_id,
            executionId: exec.id,
            version: proposal?.version ?? null,
            correlationId: input.correlationId,
            resetEpoch: execResetEpoch,
            payloadRedacted: {
              errorCode,
              reason: reasonDetail,
              externalWritesTriggered: 0,
            },
            createdAt: input.now,
          });

          return {
            outcome: "ABORTED_PRECONDITION",
            status: terminalStatus,
            errorCode,
          };
        };

        if (wsResetEpoch !== execResetEpoch) {
          return abortPrecondition(
            "FAILED",
            "RESET_EPOCH_MISMATCH",
            "RESET_DEMO",
            "workspace_reset_epoch_mismatch",
          );
        }

        if (
          !proposal ||
          proposal.status !== "APPROVED" ||
          !proposalItem ||
          !approval ||
          approval.decision !== "APPROVED" ||
          approval.proposalVersion !== proposal.version ||
          approval.actor.status !== "ACTIVE" ||
          !approverMembership ||
          approverMembership.role !== "OWNER" ||
          !approvalItem ||
          approvalItem.listingId !== exec.listing_id
        ) {
          return abortPrecondition(
            "FAILED",
            "VERSION_CONFLICT",
            "RETRY_EXHAUSTED",
            "approval_authority_invalid",
          );
        }

        if (exec.attempts >= MAX_EXECUTION_ATTEMPTS) {
          return abortPrecondition(
            "FAILED",
            "RETRY_NOT_ALLOWED",
            "RETRY_EXHAUSTED",
            "max_attempts_reached",
          );
        }

        if (!listing || listing.status !== "ACTIVE" || listing.product.status !== "ACTIVE") {
          return abortPrecondition(
            "STALE",
            "STALE_DATA",
            "STALE",
            "product_or_listing_inactive_or_missing",
          );
        }

        if (listing.requiresReconciliation) {
          return abortPrecondition(
            "FAILED",
            "LISTING_BUSY",
            "RETRY_EXHAUSTED",
            "listing_quarantined_requires_reconciliation",
          );
        }

        const activeReservation = reservations[0];
        if (
          !activeReservation ||
          activeReservation.holder_type !== "EXECUTION" ||
          activeReservation.execution_id !== exec.id
        ) {
          return abortPrecondition(
            "FAILED",
            "LISTING_BUSY",
            "RETRY_EXHAUSTED",
            "execution_does_not_hold_active_reservation",
          );
        }

        if (
          !latestCost ||
          latestCost.version !== proposalItem.costVersion ||
          latestCost.completeness === "INCOMPLETE"
        ) {
          return abortPrecondition(
            "STALE",
            "STALE_DATA",
            "STALE",
            "product_cost_version_changed_after_approval",
          );
        }

        const capabilities = parseCapabilities(listing.connection.capabilities);
        if (
          listing.connection.status !== "CONNECTED" ||
          !capabilities.includes("UPDATE_PRICE") ||
          !capabilities.includes("GET_PRICE")
        ) {
          return abortPrecondition(
            "FAILED",
            "CAPABILITY_UNAVAILABLE",
            "RETRY_EXHAUSTED",
            "connection_disconnected_or_capability_missing",
          );
        }

        if (listing.connection.feeRate === null) {
          return abortPrecondition("STALE", "STALE_DATA", "STALE", "connection_fee_rate_missing");
        }

        const currentFeeRate = parseDecimalRate(
          listing.connection.feeRate.toFixed(6),
          "connection.feeRate",
        );
        const snapshotFeeRate = parseDecimalRate(
          proposalItem.effectiveFeeRate.toFixed(6),
          "proposalItem.effectiveFeeRate",
        );
        if (currentFeeRate.scaled !== snapshotFeeRate.scaled) {
          return abortPrecondition(
            "STALE",
            "STALE_DATA",
            "STALE",
            "connection_fee_rate_changed_after_approval",
          );
        }

        // Claim QUEUED -> EXECUTING with lease + atomic ExecutionAttempt creation
        const attemptNumber = (exec.attempts + 1) as AttemptNumber;
        const leaseToken = randomUUID();
        const leaseUntil = new Date(input.now.getTime() + input.leaseDurationMs);
        const idempotencyKey = buildAttemptIdempotencyKey(exec.id, attemptNumber);
        const triggerType = attemptNumber === 1 ? "INITIAL" : "MANUAL_RETRY";
        const attemptId = randomUUID();
        const expectedPrice = BigInt(exec.expected_price);
        const targetPrice = BigInt(exec.target_price);

        await tx.execution.update({
          where: { workspaceId_id: { workspaceId: refRow.workspaceId, id: exec.id } },
          data: {
            status: "EXECUTING",
            attempts: attemptNumber,
            canRetry: false,
            leaseToken,
            leaseUntil,
            startedAt: exec.started_at ?? input.now,
            updatedAt: input.now,
          },
        });

        await tx.executionAttempt.create({
          data: {
            id: attemptId,
            workspaceId: refRow.workspaceId,
            executionId: exec.id,
            attemptNumber,
            triggerType,
            idempotencyKey,
            status: "STARTED",
            expectedPrice,
            targetPrice,
            startedAt: input.now,
          },
        });

        await tx.listingReservation.update({
          where: {
            workspaceId_id: { workspaceId: refRow.workspaceId, id: activeReservation.id },
          },
          data: { reason: "EXECUTION_ACTIVE" },
        });

        return {
          outcome: "CLAIMED",
          context: {
            workspaceId: refRow.workspaceId,
            executionId: exec.id,
            attemptId,
            attemptNumber,
            leaseToken,
            leaseUntil,
            executeBy: exec.execute_by,
            resetEpoch: execResetEpoch,
            proposalId: exec.proposal_id,
            proposalVersion: proposal.version,
            listingId: exec.listing_id,
            connectionId: listing.connection.id,
            provider: parseCanonicalProvider(listing.connection.provider),
            externalListingId: listing.externalListingId,
            externalVariantId: listing.externalVariantId,
            currencyCode: toCurrencyCode(listing.currencyCode),
            expectedPrice,
            targetPrice,
            idempotencyKey,
          },
        };
      }, DEFAULT_TX_OPTIONS);
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async recordPreWriteObservationOnAttempt(input: {
    readonly workspaceId: string;
    readonly executionId: string;
    readonly attemptId: string;
    readonly leaseToken: string;
    readonly expectedResetEpoch: bigint;
    readonly observedPriceBefore: bigint;
    readonly now: Date;
  }): Promise<boolean> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const wsRows = await tx.$queryRaw<RawWorkspaceRow[]>(Prisma.sql`
          SELECT id, reset_state::text AS reset_state, reset_epoch
          FROM workspaces
          WHERE id = ${input.workspaceId}::uuid
          FOR SHARE
        `);
        const ws = wsRows[0];
        if (
          !ws ||
          ws.reset_state !== "ACTIVE" ||
          BigInt(ws.reset_epoch) !== input.expectedResetEpoch
        ) {
          return false;
        }

        const execRows = await tx.$queryRaw<RawLockedExecutionClaimRow[]>(Prisma.sql`
          SELECT
            id, workspace_id, proposal_id, proposal_item_id, approval_id, approval_item_id,
            listing_id, status, attempts, can_retry, execute_by, lease_token, lease_until,
            expected_price, target_price, reset_epoch, started_at
          FROM executions
          WHERE workspace_id = ${input.workspaceId}::uuid
            AND id = ${input.executionId}::uuid
          FOR UPDATE
        `);
        const exec = execRows[0];
        if (
          !exec ||
          exec.status !== "EXECUTING" ||
          exec.lease_token !== input.leaseToken ||
          !exec.lease_until ||
          input.now.getTime() >= exec.lease_until.getTime() ||
          input.now.getTime() >= exec.execute_by.getTime()
        ) {
          return false;
        }

        await tx.executionAttempt.update({
          where: { workspaceId_id: { workspaceId: input.workspaceId, id: input.attemptId } },
          data: {
            observedPriceBefore: input.observedPriceBefore,
          },
        });

        return true;
      }, DEFAULT_TX_OPTIONS);
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async finalizeClaimedExecution(
    input: FinalizeClaimedExecutionInput,
  ): Promise<{ readonly applied: boolean }> {
    const validatedEvidence = input.verificationEvidence
      ? verificationEvidenceSchema.parse(input.verificationEvidence)
      : null;

    try {
      return await this.prisma.$transaction(async (tx) => {
        const wsRows = await tx.$queryRaw<RawWorkspaceRow[]>(Prisma.sql`
          SELECT id, reset_state::text AS reset_state, reset_epoch
          FROM workspaces
          WHERE id = ${input.workspaceId}::uuid
          FOR SHARE
        `);
        const ws = wsRows[0];
        if (!ws) {
          return { applied: false };
        }

        const refExec = await tx.execution.findUnique({
          where: { workspaceId_id: { workspaceId: input.workspaceId, id: input.executionId } },
          select: { listingId: true, proposalId: true },
        });
        if (!refExec) {
          return { applied: false };
        }

        await tx.$queryRaw(Prisma.sql`
          SELECT id FROM marketplace_listings
          WHERE workspace_id = ${input.workspaceId}::uuid AND id = ${refExec.listingId}::uuid
          FOR UPDATE
        `);

        const execRows = await tx.$queryRaw<RawLockedExecutionClaimRow[]>(Prisma.sql`
          SELECT
            id, workspace_id, proposal_id, proposal_item_id, approval_id, approval_item_id,
            listing_id, status, attempts, can_retry, execute_by, lease_token, lease_until,
            expected_price, target_price, reset_epoch, started_at
          FROM executions
          WHERE workspace_id = ${input.workspaceId}::uuid
            AND id = ${input.executionId}::uuid
          FOR UPDATE
        `);
        const exec = execRows[0];

        // Lease-token CAS: worker that lost its lease MUST NOT overwrite execution state
        if (!exec || exec.status !== "EXECUTING" || exec.lease_token !== input.leaseToken) {
          return { applied: false };
        }

        const listing = await tx.marketplaceListing.findUnique({
          where: { workspaceId_id: { workspaceId: input.workspaceId, id: exec.listing_id } },
          select: { requiresReconciliation: true },
        });

        await tx.executionAttempt.update({
          where: { workspaceId_id: { workspaceId: input.workspaceId, id: input.attemptId } },
          data: {
            status: input.attemptStatus,
            ...(input.observedPriceBefore !== null
              ? { observedPriceBefore: input.observedPriceBefore }
              : {}),
            observedPriceAfter: input.observedPriceAfter,
            providerRequestId: input.providerRequestId,
            providerHttpStatus: input.providerHttpStatus,
            errorCode: input.errorCode,
            errorMessageSafe: input.errorMessageSafe,
            readBackAt: input.readBackAt,
            ...(validatedEvidence !== null
              ? { verificationEvidence: validatedEvidence as Prisma.InputJsonValue }
              : {}),
            finishedAt: input.now,
          },
        });

        const isUnknown = input.executionStatus === "UNKNOWN";
        await tx.execution.update({
          where: { workspaceId_id: { workspaceId: input.workspaceId, id: exec.id } },
          data: {
            status: input.executionStatus,
            canRetry: input.executionStatus === "FAILED" ? input.canRetry : false,
            leaseToken: null,
            leaseUntil: null,
            providerRequestId: input.providerRequestId,
            readBackPrice: input.readBackPrice,
            readBackAt: input.readBackAt,
            unknownAt: isUnknown ? (input.unknownAt ?? input.now) : null,
            verifyBy: isUnknown
              ? (input.verifyBy ??
                new Date((input.unknownAt ?? input.now).getTime() + UNKNOWN_VERIFICATION_WINDOW_MS))
              : null,
            lastErrorCode: input.errorCode,
            ...(isUnknown
              ? {
                  lastErrorMetadata: {
                    ...(input.errorMetadata ?? {}),
                    verificationCheckOffsetsSec: [0],
                  } as Prisma.InputJsonValue,
                }
              : input.errorMetadata !== null
                ? { lastErrorMetadata: input.errorMetadata as Prisma.InputJsonValue }
                : { lastErrorMetadata: Prisma.DbNull }),
            finishedAt: isUnknown ? null : input.now,
            updatedAt: input.now,
          },
        });

        const epochStillMatches =
          ws.reset_state === "ACTIVE" && BigInt(ws.reset_epoch) === input.expectedResetEpoch;

        if (input.executionStatus === "VERIFIED") {
          if (epochStillMatches && input.readBackPrice !== null) {
            await tx.marketplaceListing.update({
              where: { workspaceId_id: { workspaceId: input.workspaceId, id: exec.listing_id } },
              data: {
                price: input.readBackPrice,
                observedAt: input.readBackAt ?? input.now,
                syncedAt: input.now,
                freshness: "FRESH",
                version: { increment: 1 },
                updatedAt: input.now,
              },
            });
          }

          await tx.listingReservation.updateMany({
            where: {
              workspaceId: input.workspaceId,
              listingId: exec.listing_id,
              holderType: "EXECUTION",
              executionId: exec.id,
              releasedAt: null,
            },
            data: {
              releasedAt: input.now,
              releaseReason: "VERIFIED",
            },
          });
        } else if (input.executionStatus === "STALE") {
          if (epochStillMatches) {
            await tx.marketplaceListing.update({
              where: { workspaceId_id: { workspaceId: input.workspaceId, id: exec.listing_id } },
              data: {
                freshness: "CONFLICT",
                observedAt: input.readBackAt ?? input.now,
                updatedAt: input.now,
              },
            });
          }

          if (listing && !listing.requiresReconciliation) {
            await tx.listingReservation.updateMany({
              where: {
                workspaceId: input.workspaceId,
                listingId: exec.listing_id,
                holderType: "EXECUTION",
                executionId: exec.id,
                releasedAt: null,
              },
              data: {
                releasedAt: input.now,
                releaseReason: "STALE",
              },
            });
          }
        } else if (input.executionStatus === "FAILED") {
          if (input.canRetry) {
            await tx.listingReservation.updateMany({
              where: {
                workspaceId: input.workspaceId,
                listingId: exec.listing_id,
                holderType: "EXECUTION",
                executionId: exec.id,
                releasedAt: null,
              },
              data: {
                reason: "FAILED_RETRYABLE",
              },
            });
          } else if (listing && !listing.requiresReconciliation) {
            await tx.listingReservation.updateMany({
              where: {
                workspaceId: input.workspaceId,
                listingId: exec.listing_id,
                holderType: "EXECUTION",
                executionId: exec.id,
                releasedAt: null,
              },
              data: {
                releasedAt: input.now,
                releaseReason: "RETRY_EXHAUSTED",
              },
            });
          }
        } else {
          // UNKNOWN -> hold reservation in UNKNOWN_RECONCILING (never blind retry)
          await tx.listingReservation.updateMany({
            where: {
              workspaceId: input.workspaceId,
              listingId: exec.listing_id,
              holderType: "EXECUTION",
              executionId: exec.id,
              releasedAt: null,
            },
            data: {
              reason: "UNKNOWN_RECONCILING",
            },
          });
        }

        const eventName =
          input.executionStatus === "VERIFIED"
            ? "EXECUTION_VERIFIED"
            : input.executionStatus === "STALE"
              ? "EXECUTION_STALE"
              : input.executionStatus === "UNKNOWN"
                ? "EXECUTION_UNKNOWN"
                : "EXECUTION_FAILED";

        await this.appendAuditLog(tx, {
          workspaceId: input.workspaceId,
          actorType: "WORKER",
          event: eventName,
          entityType: "Execution",
          entityId: exec.id,
          proposalId: exec.proposal_id,
          executionId: exec.id,
          version: null,
          correlationId: input.correlationId,
          resetEpoch: input.expectedResetEpoch,
          payloadRedacted: {
            attemptId: input.attemptId,
            attempts: exec.attempts,
            status: input.executionStatus,
            canRetry: input.executionStatus === "FAILED" ? input.canRetry : false,
            readBackPrice: input.readBackPrice !== null ? input.readBackPrice.toString() : null,
            providerRequestId: input.providerRequestId,
            errorCode: input.errorCode,
          },
          createdAt: input.now,
        });

        return { applied: true };
      }, DEFAULT_TX_OPTIONS);
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async listUnknownExecutionsForReconcile(
    now: Date,
    limit: number,
  ): Promise<readonly UnknownReconcileCandidate[]> {
    const safeLimit = Math.max(1, Math.min(Math.trunc(limit), 100));
    try {
      const rows = await this.prisma.$queryRaw<RawUnknownReconcileCandidateRow[]>(Prisma.sql`
        SELECT e.id, e.workspace_id, e.unknown_at, e.verify_by
        FROM executions e
        INNER JOIN workspaces w ON w.id = e.workspace_id
        WHERE e.status = 'UNKNOWN'
          AND e.unknown_at IS NOT NULL
          AND e.verify_by IS NOT NULL
          AND w.reset_state = 'ACTIVE'
          AND (e.lease_token IS NULL OR e.lease_until <= ${now})
        ORDER BY e.verify_by ASC, e.unknown_at ASC
        LIMIT ${safeLimit}
      `);

      return rows.map((row) => ({
        workspaceId: row.workspace_id,
        executionId: row.id,
        unknownAt: row.unknown_at,
        verifyBy: row.verify_by,
      }));
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async claimUnknownExecutionForReconcile(input: {
    readonly workspaceId: string;
    readonly executionId: string;
    readonly leaseToken: string;
    readonly leaseDurationMs: number;
    readonly now: Date;
  }): Promise<ClaimedUnknownExecutionContext | null> {
    const leaseUntil = new Date(input.now.getTime() + input.leaseDurationMs);
    try {
      return await this.prisma.$transaction(async (tx) => {
        const wsRows = await tx.$queryRaw<RawWorkspaceRow[]>(Prisma.sql`
          SELECT id, reset_state::text AS reset_state, reset_epoch
          FROM workspaces
          WHERE id = ${input.workspaceId}::uuid
          FOR SHARE
        `);
        const ws = wsRows[0];
        if (!ws || ws.reset_state !== "ACTIVE") {
          return null;
        }

        const execRows = await tx.$queryRaw<RawLockedUnknownExecutionRow[]>(Prisma.sql`
          SELECT
            id, workspace_id, proposal_id, listing_id, status, attempts, execute_by,
            unknown_at, verify_by, lease_token, lease_until, expected_price, target_price,
            reset_epoch, last_error_metadata
          FROM executions
          WHERE workspace_id = ${input.workspaceId}::uuid
            AND id = ${input.executionId}::uuid
          FOR UPDATE SKIP LOCKED
        `);

        const exec = execRows[0];
        if (!exec || exec.status !== "UNKNOWN" || !exec.unknown_at || !exec.verify_by) {
          return null;
        }
        if (exec.lease_token !== null && exec.lease_until && exec.lease_until > input.now) {
          return null;
        }

        const [proposal, listing, latestAttempt, latestAudit] = await Promise.all([
          tx.proposal.findUnique({
            where: { workspaceId_id: { workspaceId: input.workspaceId, id: exec.proposal_id } },
            select: { version: true },
          }),
          tx.marketplaceListing.findUnique({
            where: { workspaceId_id: { workspaceId: input.workspaceId, id: exec.listing_id } },
            include: {
              connection: {
                select: {
                  id: true,
                  provider: true,
                },
              },
            },
          }),
          tx.executionAttempt.findFirst({
            where: { workspaceId: input.workspaceId, executionId: exec.id },
            orderBy: { attemptNumber: "desc" },
            select: { id: true },
          }),
          tx.auditLog.findFirst({
            where: {
              workspaceId: input.workspaceId,
              executionId: exec.id,
              correlationId: { not: null },
            },
            orderBy: { createdAt: "desc" },
            select: { correlationId: true },
          }),
        ]);

        if (!listing) {
          return null;
        }

        // Set BOTH lease_token and lease_until atomically to satisfy chk_executions_lease_pair
        await tx.execution.update({
          where: { workspaceId_id: { workspaceId: input.workspaceId, id: exec.id } },
          data: {
            leaseToken: input.leaseToken,
            leaseUntil,
            updatedAt: input.now,
          },
        });

        return {
          workspaceId: input.workspaceId,
          executionId: exec.id,
          proposalId: exec.proposal_id,
          proposalVersion: proposal?.version ?? null,
          listingId: exec.listing_id,
          connectionId: listing.connection.id,
          provider: parseCanonicalProvider(listing.connection.provider),
          externalListingId: listing.externalListingId,
          externalVariantId: listing.externalVariantId,
          expectedPrice: BigInt(exec.expected_price),
          targetPrice: BigInt(exec.target_price),
          attempts: exec.attempts,
          maxAttempts: MAX_EXECUTION_ATTEMPTS,
          executeBy: exec.execute_by,
          unknownAt: exec.unknown_at,
          verifyBy: exec.verify_by,
          resetEpoch: BigInt(exec.reset_epoch),
          workspaceResetEpoch: BigInt(ws.reset_epoch),
          workspaceResetState: ws.reset_state,
          leaseToken: input.leaseToken,
          leaseUntil,
          completedCheckOffsetsSec: extractCompletedCheckOffsets(exec.last_error_metadata),
          latestAttemptId: latestAttempt?.id ?? null,
          ...(latestAudit?.correlationId ? { correlationId: latestAudit.correlationId } : {}),
        };
      }, DEFAULT_TX_OPTIONS);
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async applyUnknownReconciliationDecision(
    input: ApplyUnknownReconciliationDecisionInput,
  ): Promise<{ readonly applied: boolean }> {
    const validatedEvidence = input.verificationEvidence
      ? verificationEvidenceSchema.parse(input.verificationEvidence)
      : null;

    try {
      return await this.prisma.$transaction(async (tx) => {
        const wsRows = await tx.$queryRaw<RawWorkspaceRow[]>(Prisma.sql`
          SELECT id, reset_state::text AS reset_state, reset_epoch
          FROM workspaces
          WHERE id = ${input.workspaceId}::uuid
          FOR SHARE
        `);
        const ws = wsRows[0];
        if (!ws) {
          return { applied: false };
        }

        const refExec = await tx.execution.findUnique({
          where: { workspaceId_id: { workspaceId: input.workspaceId, id: input.executionId } },
          select: { listingId: true, proposalId: true },
        });
        if (!refExec) {
          return { applied: false };
        }

        await tx.$queryRaw(Prisma.sql`
          SELECT id FROM marketplace_listings
          WHERE workspace_id = ${input.workspaceId}::uuid AND id = ${refExec.listingId}::uuid
          FOR UPDATE
        `);

        const execRows = await tx.$queryRaw<RawLockedUnknownExecutionRow[]>(Prisma.sql`
          SELECT
            id, workspace_id, proposal_id, listing_id, status, attempts, execute_by,
            unknown_at, verify_by, lease_token, lease_until, expected_price, target_price,
            reset_epoch, last_error_metadata
          FROM executions
          WHERE workspace_id = ${input.workspaceId}::uuid
            AND id = ${input.executionId}::uuid
          FOR UPDATE
        `);

        const exec = execRows[0];
        if (!exec || exec.status !== "UNKNOWN" || exec.lease_token !== input.leaseToken) {
          return { applied: false };
        }

        const latestAttempt = await tx.executionAttempt.findFirst({
          where: { workspaceId: input.workspaceId, executionId: exec.id },
          orderBy: { attemptNumber: "desc" },
          select: { id: true },
        });

        const epochMatches =
          ws.reset_state === "ACTIVE" && BigInt(ws.reset_epoch) === input.expectedResetEpoch;

        if (input.action === "KEEP_UNKNOWN") {
          const nextMetadata = mergeErrorMetadataWithOffsets(
            exec.last_error_metadata,
            input.completedCheckOffsetSec !== null ? [input.completedCheckOffsetSec] : [],
          );

          await tx.execution.update({
            where: { workspaceId_id: { workspaceId: input.workspaceId, id: exec.id } },
            data: {
              leaseToken: null,
              leaseUntil: null,
              ...(input.observedPrice !== null ? { readBackPrice: input.observedPrice } : {}),
              ...(input.readBackAt !== null ? { readBackAt: input.readBackAt } : {}),
              ...(input.providerRequestId !== null
                ? { providerRequestId: input.providerRequestId }
                : {}),
              lastErrorMetadata: nextMetadata,
              updatedAt: input.now,
            },
          });

          if (latestAttempt && validatedEvidence !== null) {
            await tx.executionAttempt.update({
              where: { workspaceId_id: { workspaceId: input.workspaceId, id: latestAttempt.id } },
              data: {
                observedPriceAfter: input.observedPrice,
                readBackAt: input.readBackAt,
                verificationEvidence: validatedEvidence as Prisma.InputJsonValue,
              },
            });
          }

          return { applied: true };
        }

        if (input.action === "RESOLVE_VERIFIED") {
          await tx.execution.update({
            where: { workspaceId_id: { workspaceId: input.workspaceId, id: exec.id } },
            data: {
              status: "VERIFIED",
              canRetry: false,
              leaseToken: null,
              leaseUntil: null,
              readBackPrice: input.observedPrice,
              readBackAt: input.readBackAt,
              unknownAt: null,
              verifyBy: null,
              providerRequestId: input.providerRequestId,
              lastErrorCode: null,
              lastErrorMetadata: Prisma.DbNull,
              finishedAt: input.now,
              updatedAt: input.now,
            },
          });

          if (epochMatches) {
            await tx.marketplaceListing.update({
              where: { workspaceId_id: { workspaceId: input.workspaceId, id: exec.listing_id } },
              data: {
                price: input.observedPrice,
                observedAt: input.readBackAt,
                syncedAt: input.now,
                freshness: "FRESH",
                requiresReconciliation: false,
                version: { increment: 1 },
                updatedAt: input.now,
              },
            });
          }

          if (latestAttempt) {
            await tx.executionAttempt.update({
              where: { workspaceId_id: { workspaceId: input.workspaceId, id: latestAttempt.id } },
              data: {
                status: "VERIFIED",
                observedPriceAfter: input.observedPrice,
                readBackAt: input.readBackAt,
                providerRequestId: input.providerRequestId,
                errorCode: null,
                errorMessageSafe: null,
                ...(validatedEvidence !== null
                  ? { verificationEvidence: validatedEvidence as Prisma.InputJsonValue }
                  : {}),
                finishedAt: input.now,
              },
            });
          }

          await tx.listingReservation.updateMany({
            where: {
              workspaceId: input.workspaceId,
              listingId: exec.listing_id,
              holderType: "EXECUTION",
              executionId: exec.id,
              releasedAt: null,
            },
            data: {
              releasedAt: input.now,
              releaseReason: "RECONCILED",
            },
          });

          await this.appendAuditLog(tx, {
            workspaceId: input.workspaceId,
            actorType: "WORKER",
            event: "EXECUTION_RECONCILED_VERIFIED",
            entityType: "Execution",
            entityId: exec.id,
            proposalId: exec.proposal_id,
            executionId: exec.id,
            version: null,
            correlationId: input.correlationId,
            resetEpoch: input.expectedResetEpoch,
            payloadRedacted: {
              attempts: exec.attempts,
              status: "VERIFIED",
              readBackPrice: input.observedPrice.toString(),
              providerRequestId: input.providerRequestId,
              externalWritesTriggered: 0,
            },
            createdAt: input.now,
          });

          return { applied: true };
        }

        if (input.action === "RESOLVE_FAILED") {
          const canRetry =
            epochMatches &&
            exec.attempts < MAX_EXECUTION_ATTEMPTS &&
            input.now.getTime() < exec.execute_by.getTime();

          await tx.execution.update({
            where: { workspaceId_id: { workspaceId: input.workspaceId, id: exec.id } },
            data: {
              status: "FAILED",
              canRetry,
              leaseToken: null,
              leaseUntil: null,
              readBackPrice: input.observedPrice,
              readBackAt: input.readBackAt,
              unknownAt: null,
              verifyBy: null,
              providerRequestId: input.providerRequestId,
              lastErrorCode: input.errorCode,
              finishedAt: input.now,
              updatedAt: input.now,
            },
          });

          if (latestAttempt) {
            await tx.executionAttempt.update({
              where: { workspaceId_id: { workspaceId: input.workspaceId, id: latestAttempt.id } },
              data: {
                status: "FAILED",
                observedPriceAfter: input.observedPrice,
                readBackAt: input.readBackAt,
                providerRequestId: input.providerRequestId,
                errorCode: input.errorCode,
                errorMessageSafe: input.errorMessageSafe,
                ...(validatedEvidence !== null
                  ? { verificationEvidence: validatedEvidence as Prisma.InputJsonValue }
                  : {}),
                finishedAt: input.now,
              },
            });
          }

          if (canRetry) {
            await tx.listingReservation.updateMany({
              where: {
                workspaceId: input.workspaceId,
                listingId: exec.listing_id,
                holderType: "EXECUTION",
                executionId: exec.id,
                releasedAt: null,
              },
              data: { reason: "FAILED_RETRYABLE" },
            });
          } else {
            await tx.listingReservation.updateMany({
              where: {
                workspaceId: input.workspaceId,
                listingId: exec.listing_id,
                holderType: "EXECUTION",
                executionId: exec.id,
                releasedAt: null,
              },
              data: {
                releasedAt: input.now,
                releaseReason: "RETRY_EXHAUSTED",
              },
            });
          }

          await this.appendAuditLog(tx, {
            workspaceId: input.workspaceId,
            actorType: "WORKER",
            event: "EXECUTION_RECONCILED_FAILED",
            entityType: "Execution",
            entityId: exec.id,
            proposalId: exec.proposal_id,
            executionId: exec.id,
            version: null,
            correlationId: input.correlationId,
            resetEpoch: input.expectedResetEpoch,
            payloadRedacted: {
              attempts: exec.attempts,
              status: "FAILED",
              canRetry,
              errorCode: input.errorCode,
              externalWritesTriggered: 0,
            },
            createdAt: input.now,
          });

          return { applied: true };
        }

        if (input.action === "RESOLVE_STALE") {
          await tx.execution.update({
            where: { workspaceId_id: { workspaceId: input.workspaceId, id: exec.id } },
            data: {
              status: "STALE",
              canRetry: false,
              leaseToken: null,
              leaseUntil: null,
              readBackPrice: input.observedPrice,
              readBackAt: input.readBackAt,
              unknownAt: null,
              verifyBy: null,
              providerRequestId: input.providerRequestId,
              lastErrorCode: "STALE_PRICE",
              finishedAt: input.now,
              updatedAt: input.now,
            },
          });

          if (epochMatches) {
            await tx.marketplaceListing.update({
              where: { workspaceId_id: { workspaceId: input.workspaceId, id: exec.listing_id } },
              data: {
                freshness: "CONFLICT",
                observedAt: input.readBackAt ?? input.now,
                updatedAt: input.now,
              },
            });
          }

          if (latestAttempt) {
            await tx.executionAttempt.update({
              where: { workspaceId_id: { workspaceId: input.workspaceId, id: latestAttempt.id } },
              data: {
                status: "STALE",
                observedPriceAfter: input.observedPrice,
                readBackAt: input.readBackAt,
                providerRequestId: input.providerRequestId,
                errorCode: "STALE_PRICE",
                errorMessageSafe:
                  "Harga aktual pada marketplace sudah berubah selama jendela rekonsiliasi.",
                ...(validatedEvidence !== null
                  ? { verificationEvidence: validatedEvidence as Prisma.InputJsonValue }
                  : {}),
                finishedAt: input.now,
              },
            });
          }

          await tx.listingReservation.updateMany({
            where: {
              workspaceId: input.workspaceId,
              listingId: exec.listing_id,
              holderType: "EXECUTION",
              executionId: exec.id,
              releasedAt: null,
            },
            data: {
              releasedAt: input.now,
              releaseReason: "STALE",
            },
          });

          await this.appendAuditLog(tx, {
            workspaceId: input.workspaceId,
            actorType: "WORKER",
            event: "EXECUTION_RECONCILED_STALE",
            entityType: "Execution",
            entityId: exec.id,
            proposalId: exec.proposal_id,
            executionId: exec.id,
            version: null,
            correlationId: input.correlationId,
            resetEpoch: input.expectedResetEpoch,
            payloadRedacted: {
              attempts: exec.attempts,
              status: "STALE",
              readBackPrice: input.observedPrice !== null ? input.observedPrice.toString() : null,
              externalWritesTriggered: 0,
            },
            createdAt: input.now,
          });

          return { applied: true };
        }

        // EXPIRE_UNVERIFIED -> per-listing quarantine (CF03)
        const nextMetadata = mergeErrorMetadataWithOffsets(
          exec.last_error_metadata,
          input.completedCheckOffsetSec !== null ? [input.completedCheckOffsetSec] : [],
          {
            quarantineReason: input.reason,
            quarantinedAt: input.now.toISOString(),
          },
        );

        await tx.execution.update({
          where: { workspaceId_id: { workspaceId: input.workspaceId, id: exec.id } },
          data: {
            status: "UNVERIFIED",
            canRetry: false,
            leaseToken: null,
            leaseUntil: null,
            ...(input.observedPrice !== null ? { readBackPrice: input.observedPrice } : {}),
            ...(input.readBackAt !== null ? { readBackAt: input.readBackAt } : {}),
            ...(input.providerRequestId !== null
              ? { providerRequestId: input.providerRequestId }
              : {}),
            lastErrorCode: "VERIFICATION_TIMEOUT",
            lastErrorMetadata: nextMetadata,
            finishedAt: input.now,
            updatedAt: input.now,
          },
        });

        // Quarantine ONLY this listing when still in the same active resetEpoch (never pollute a newer resetEpoch!)
        if (epochMatches) {
          await tx.marketplaceListing.update({
            where: { workspaceId_id: { workspaceId: input.workspaceId, id: exec.listing_id } },
            data: {
              requiresReconciliation: true,
              freshness: "UNKNOWN",
              updatedAt: input.now,
            },
          });

          // Convert active reservation in-place to UNVERIFIED_QUARANTINE (or create if missing)
          const updatedRes = await tx.listingReservation.updateMany({
            where: {
              workspaceId: input.workspaceId,
              listingId: exec.listing_id,
              holderType: "EXECUTION",
              executionId: exec.id,
              releasedAt: null,
            },
            data: {
              reason: "UNVERIFIED_QUARANTINE",
            },
          });

          if (updatedRes.count === 0) {
            await tx.listingReservation.create({
              data: {
                workspaceId: input.workspaceId,
                listingId: exec.listing_id,
                holderType: "EXECUTION",
                proposalId: exec.proposal_id,
                executionId: exec.id,
                reason: "UNVERIFIED_QUARANTINE",
                resetEpoch: input.expectedResetEpoch,
                acquiredAt: input.now,
              },
            });
          }
        } else {
          // Stale resetEpoch: release any lingering reservation held by this old execution without touching the new epoch's listing
          await tx.listingReservation.updateMany({
            where: {
              workspaceId: input.workspaceId,
              listingId: exec.listing_id,
              holderType: "EXECUTION",
              executionId: exec.id,
              releasedAt: null,
            },
            data: {
              releasedAt: input.now,
              releaseReason: "RESET_DEMO",
            },
          });
        }

        if (latestAttempt) {
          await tx.executionAttempt.update({
            where: { workspaceId_id: { workspaceId: input.workspaceId, id: latestAttempt.id } },
            data: {
              status: "UNVERIFIED",
              ...(input.observedPrice !== null ? { observedPriceAfter: input.observedPrice } : {}),
              ...(input.readBackAt !== null ? { readBackAt: input.readBackAt } : {}),
              ...(input.providerRequestId !== null
                ? { providerRequestId: input.providerRequestId }
                : {}),
              errorCode: "VERIFICATION_TIMEOUT",
              errorMessageSafe:
                "Batas verifikasi read-back (60 detik) terlewati tanpa kepastian harga aktual. Listing dikarantina untuk rekonsiliasi manual.",
              ...(validatedEvidence !== null
                ? { verificationEvidence: validatedEvidence as Prisma.InputJsonValue }
                : {}),
              finishedAt: input.now,
            },
          });
        }

        await this.appendAuditLog(tx, {
          workspaceId: input.workspaceId,
          actorType: "WORKER",
          event: "EXECUTION_UNVERIFIED_QUARANTINED",
          entityType: "Execution",
          entityId: exec.id,
          proposalId: exec.proposal_id,
          executionId: exec.id,
          version: null,
          correlationId: input.correlationId,
          resetEpoch: input.expectedResetEpoch,
          payloadRedacted: {
            attempts: exec.attempts,
            status: "UNVERIFIED",
            canRetry: false,
            requiresReconciliation: true,
            errorCode: "VERIFICATION_TIMEOUT",
            reason: input.reason,
            externalWritesTriggered: 0,
          },
          createdAt: input.now,
        });

        return { applied: true };
      }, DEFAULT_TX_OPTIONS);
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async pingDatabase(): Promise<boolean> {
    try {
      await this.prisma.$queryRaw(Prisma.sql`SELECT 1`);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Returns aggregate operational metrics across outbox, executions, and demo resets
   * without disclosing tenant IDs, user identities, or business payloads (`CORE-15`, `ADR-015`).
   */
  public async getOperationalMetricsSnapshot(now: Date): Promise<OperationalMetricsSnapshotDto> {
    const [outboxRows, execRows, resetRows] = await Promise.all([
      this.prisma.$queryRaw<
        readonly {
          readonly pending_count: bigint | number;
          readonly oldest_pending_at: Date | null;
        }[]
      >(Prisma.sql`
        SELECT
          COUNT(*)::bigint AS pending_count,
          MIN(created_at) AS oldest_pending_at
        FROM outbox
        WHERE status = 'PENDING'
      `),
      this.prisma.$queryRaw<
        readonly {
          readonly queued_count: bigint | number;
          readonly executing_count: bigint | number;
          readonly unknown_count: bigint | number;
          readonly unverified_count: bigint | number;
          readonly oldest_unknown_at: Date | null;
        }[]
      >(Prisma.sql`
        SELECT
          COUNT(*) FILTER (WHERE status = 'QUEUED')::bigint AS queued_count,
          COUNT(*) FILTER (WHERE status = 'EXECUTING')::bigint AS executing_count,
          COUNT(*) FILTER (WHERE status = 'UNKNOWN')::bigint AS unknown_count,
          COUNT(*) FILTER (WHERE status = 'UNVERIFIED')::bigint AS unverified_count,
          MIN(unknown_at) FILTER (WHERE status = 'UNKNOWN') AS oldest_unknown_at
        FROM executions
      `),
      this.prisma.$queryRaw<
        readonly {
          readonly active_count: bigint | number;
          readonly failed_count: bigint | number;
        }[]
      >(Prisma.sql`
        SELECT
          COUNT(*) FILTER (WHERE status = 'RESETTING')::bigint AS active_count,
          COUNT(*) FILTER (WHERE status = 'RESET_FAILED')::bigint AS failed_count
        FROM demo_resets
      `),
    ]);

    const outboxRow = outboxRows[0];
    const execRow = execRows[0];
    const resetRow = resetRows[0];

    const outboxOldestPendingAgeSec = outboxRow?.oldest_pending_at
      ? Math.max(
          0,
          Math.floor((now.getTime() - new Date(outboxRow.oldest_pending_at).getTime()) / 1_000),
        )
      : null;

    const unknownOldestAgeSec = execRow?.oldest_unknown_at
      ? Math.max(
          0,
          Math.floor((now.getTime() - new Date(execRow.oldest_unknown_at).getTime()) / 1_000),
        )
      : null;

    return {
      outboxPendingCount: Number(outboxRow?.pending_count ?? 0),
      outboxOldestPendingAgeSec,
      executionsQueuedCount: Number(execRow?.queued_count ?? 0),
      executionsExecutingCount: Number(execRow?.executing_count ?? 0),
      executionsUnknownCount: Number(execRow?.unknown_count ?? 0),
      executionsUnverifiedCount: Number(execRow?.unverified_count ?? 0),
      unknownOldestAgeSec,
      demoResetsActiveCount: Number(resetRow?.active_count ?? 0),
      demoResetsFailedCount: Number(resetRow?.failed_count ?? 0),
    };
  }
}
