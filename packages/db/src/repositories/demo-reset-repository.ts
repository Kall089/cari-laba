import { randomUUID } from "node:crypto";

import { Prisma, type DemoReset as PrismaDemoResetRow, type PrismaClient } from "@prisma/client";
import {
  AppError,
  DEMO_RESET_DEADLINE_MS,
  DEMO_RESET_OUTBOX_EVENT_TYPE,
  demoResetProviderAckSnapshotSchema,
  isAppError,
  isDemoResetDeadlineExceeded,
  OUTBOX_EVENT_TYPE_PRICE_EXECUTION,
  type ClaimDemoResetForProcessingResult,
  type ClaimedDemoResetOutboxRecord,
  type DemoResetPersistencePort,
  type DemoResetProviderAckSnapshot,
  type DemoResetProviderReadBackSnapshot,
  type DemoResetProviderStageState,
  type DemoResetRateLimitResult,
  type DemoResetRecord,
  type DemoResetWorkerPersistencePort,
  type InitiateOrResumeResetInput,
  type InitiateOrResumeResetResult,
  type LostDemoResetJobCandidate,
  type OutboxStatus,
  type ProviderCode,
  type RecoveredDemoResetLeaseRecord,
} from "@carilaba/domain";

import { mapPrismaErrorToAppError } from "../errors/prisma-error-mapper";
import { DEFAULT_TX_OPTIONS, type PrismaClientOrTransaction } from "../unit-of-work";

interface RawWorkspaceLockRow {
  readonly id: string;
  readonly is_demo: boolean;
  readonly reset_epoch: bigint | string;
  readonly reset_state: string;
  readonly reset_id: string | null;
}

interface RawConnectionLockRow {
  readonly id: string;
  readonly provider: string;
  readonly is_simulator: boolean;
}

interface RawBlockingExecutionRow {
  readonly id: string;
  readonly status: string;
}

interface RawRateLimitRow {
  readonly count: number | bigint;
  readonly expires_at: Date;
}

interface RawClaimedDemoResetOutboxRow {
  readonly event_id: string;
  readonly workspace_id: string;
  readonly demo_reset_id: string;
  readonly type: string;
  readonly status: OutboxStatus;
  readonly attempts: number;
  readonly claim_token: string;
  readonly reset_id: string;
  readonly demo_reset_status: "RESETTING" | "COMPLETED" | "RESET_FAILED";
}

interface RawExpiredResetRow {
  readonly id: string;
  readonly workspace_id: string;
  readonly reset_id: string;
  readonly target_epoch: bigint | string;
}

interface RawLostResetJobRow {
  readonly event_id: string;
  readonly workspace_id: string;
  readonly demo_reset_id: string;
  readonly reset_id: string;
  readonly published_at: Date;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeUuidCorrelationId(raw: string): string {
  return UUID_PATTERN.test(raw) ? raw : randomUUID();
}

function toRecordObjectOrNull(
  value: Prisma.JsonValue | null,
): Readonly<Record<string, unknown>> | null {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function parseProviderAckOrNull(
  value: Prisma.JsonValue | null,
): DemoResetProviderAckSnapshot | null {
  if (!value) {
    return null;
  }
  const parsed = demoResetProviderAckSnapshotSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function mapDemoResetRow(row: PrismaDemoResetRow): DemoResetRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    resetId: row.resetId,
    requestedBy: row.requestedBy,
    correlationId: row.correlationId,
    previousEpoch: row.previousEpoch,
    targetEpoch: row.targetEpoch,
    status: row.status,
    applicationState: row.applicationState,
    simulatorAState: row.simulatorAState,
    simulatorBState: row.simulatorBState,
    simulatorAAck: parseProviderAckOrNull(row.simulatorAAck),
    simulatorBAck: parseProviderAckOrNull(row.simulatorBAck),
    verificationSummary: toRecordObjectOrNull(row.verificationSummary),
    leaseToken: row.leaseToken,
    leaseUntil: row.leaseUntil,
    deadlineAt: row.deadlineAt,
    errorCode: row.errorCode,
    errorMessageSafe: row.errorMessageSafe,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    failedAt: row.failedAt,
    updatedAt: row.updatedAt,
  };
}

function normalizeProviderResumeState(
  state: DemoResetProviderStageState,
): DemoResetProviderStageState {
  if (state === "FAILED") {
    return "PENDING";
  }
  return state;
}

/**
 * PostgreSQL/Prisma repository for CORE-14 Two-Phase Demo Workspace Reset (`ADR-014`).
 *
 * Canonical lock hierarchy:
 *   `workspaces FOR UPDATE` -> `demo_resets FOR UPDATE` -> `marketplace_connections FOR UPDATE`
 *   -> `proposals` -> `executions` -> `price_recommendations` -> `outbox` -> `agent_runs`
 *   -> `marketplace_listings` -> `listing_reservations` -> `workspace_members`.
 */
export class PrismaDemoResetRepository
  implements DemoResetPersistencePort, DemoResetWorkerPersistencePort
{
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  private async transitionExpiredResetToFailedInTx(
    tx: PrismaClientOrTransaction,
    input: {
      readonly demoResetId: string;
      readonly workspaceId: string;
      readonly resetId: string;
      readonly targetEpoch: bigint;
      readonly correlationId: string;
      readonly now: Date;
    },
  ): Promise<PrismaDemoResetRow> {
    const updatedReset = await tx.demoReset.update({
      where: {
        workspaceId_id: {
          workspaceId: input.workspaceId,
          id: input.demoResetId,
        },
      },
      data: {
        status: "RESET_FAILED",
        leaseToken: null,
        leaseUntil: null,
        errorCode: "RESET_FAILED",
        errorMessageSafe:
          "Reset demo melewati batas waktu 120 detik sebelum seluruh verifikasi selesai.",
        failedAt: input.now,
        updatedAt: input.now,
      },
    });

    await tx.workspace.update({
      where: { id: input.workspaceId },
      data: {
        resetState: "RESET_FAILED",
        updatedAt: input.now,
      },
    });

    await tx.auditLog.create({
      data: {
        workspaceId: input.workspaceId,
        actorType: "SYSTEM",
        actorId: null,
        event: "DEMO_RESET_FAILED",
        entityType: "DemoReset",
        entityId: input.demoResetId,
        correlationId: normalizeUuidCorrelationId(input.correlationId),
        resetEpoch: input.targetEpoch,
        payloadRedacted: {
          resetId: input.resetId,
          targetEpoch: input.targetEpoch.toString(10),
          reason: "deadline_120s_exceeded",
        },
        createdAt: input.now,
      },
    });

    return updatedReset;
  }

  public async consumeResetRateLimit(
    workspaceId: string,
    now: Date,
    maxRequests: number,
    windowMs: number,
  ): Promise<DemoResetRateLimitResult> {
    const safeWindowMs = Math.max(1_000, Math.trunc(windowMs));
    const safeLimit = Math.max(1, Math.trunc(maxRequests));
    const windowStartMs = Math.floor(now.getTime() / safeWindowMs) * safeWindowMs;
    const windowStart = new Date(windowStartMs);
    const expiresAt = new Date(windowStartMs + safeWindowMs);
    const key = `demo:reset:ws:${workspaceId}`;

    try {
      const rows = await this.prisma.$queryRaw<RawRateLimitRow[]>(Prisma.sql`
        INSERT INTO rate_limits (key, window_start, count, expires_at, updated_at)
        VALUES (${key}, ${windowStart}, 1, ${expiresAt}, ${now})
        ON CONFLICT (key, window_start)
        DO UPDATE SET
          count = rate_limits.count + 1,
          updated_at = ${now}
        RETURNING count, expires_at
      `);
      const row = rows[0];
      if (!row) {
        throw new AppError({
          code: "INTERNAL_ERROR",
          message: "Gagal memeriksa batas frekuensi reset demo.",
        });
      }

      const count = Number(row.count);
      const effectiveExpiresAt =
        row.expires_at instanceof Date ? row.expires_at : new Date(row.expires_at);
      const allowed = count <= safeLimit;
      const retryAfterSeconds = allowed
        ? 0
        : Math.max(1, Math.ceil((effectiveExpiresAt.getTime() - now.getTime()) / 1_000));

      return {
        allowed,
        count,
        limit: safeLimit,
        retryAfterSeconds,
      };
    } catch (error) {
      if (isAppError(error)) {
        throw error;
      }
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async getResetStatus(
    workspaceId: string,
    resetId: string,
    now: Date,
  ): Promise<DemoResetRecord | null> {
    try {
      const ws = await this.prisma.workspace.findUnique({
        where: { id: workspaceId },
        select: { id: true, isDemo: true },
      });
      if (!ws) {
        return null;
      }
      if (!ws.isDemo) {
        throw new AppError({
          code: "FORBIDDEN",
          message: "Fitur reset demo hanya berlaku untuk workspace demo.",
        });
      }

      const existing = await this.prisma.demoReset.findUnique({
        where: {
          workspaceId_resetId: { workspaceId, resetId },
        },
      });
      if (!existing) {
        return null;
      }

      if (
        existing.status === "RESETTING" &&
        isDemoResetDeadlineExceeded(existing.deadlineAt, now)
      ) {
        // Dedicated TX acquiring workspaces FOR UPDATE directly first (no FOR SHARE -> FOR UPDATE upgrade deadlock)
        return await this.prisma.$transaction(async (tx) => {
          await tx.$queryRaw(Prisma.sql`
            SELECT id
            FROM workspaces
            WHERE id = ${workspaceId}::uuid
            FOR UPDATE
          `);
          const lockedRows = await tx.$queryRaw<readonly { id: string }[]>(Prisma.sql`
            SELECT id
            FROM demo_resets
            WHERE workspace_id = ${workspaceId}::uuid
              AND id = ${existing.id}::uuid
            FOR UPDATE
          `);
          if (lockedRows.length === 0) {
            return null;
          }
          const refreshed = await tx.demoReset.findUniqueOrThrow({
            where: { workspaceId_id: { workspaceId, id: existing.id } },
          });
          if (
            refreshed.status === "RESETTING" &&
            isDemoResetDeadlineExceeded(refreshed.deadlineAt, now)
          ) {
            const failed = await this.transitionExpiredResetToFailedInTx(tx, {
              demoResetId: refreshed.id,
              workspaceId,
              resetId: refreshed.resetId,
              targetEpoch: refreshed.targetEpoch,
              correlationId: refreshed.correlationId,
              now,
            });
            return mapDemoResetRow(failed);
          }
          return mapDemoResetRow(refreshed);
        }, DEFAULT_TX_OPTIONS);
      }

      return mapDemoResetRow(existing);
    } catch (error) {
      if (isAppError(error)) {
        throw error;
      }
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async initiateOrResumeReset(
    input: InitiateOrResumeResetInput,
  ): Promise<InitiateOrResumeResetResult> {
    try {
      const outcome = await this.prisma.$transaction(async (tx) => {
        // 1. Canonical lock root: workspaces FOR UPDATE
        const wsRows = await tx.$queryRaw<RawWorkspaceLockRow[]>(Prisma.sql`
          SELECT id, is_demo, reset_epoch, reset_state::text AS reset_state, reset_id
          FROM workspaces
          WHERE id = ${input.workspaceId}::uuid
          FOR UPDATE
        `);
        const ws = wsRows[0];
        if (!ws) {
          return {
            ok: false as const,
            error: new AppError({
              code: "NOT_FOUND",
              message: "Workspace tidak ditemukan.",
            }),
          };
        }

        if (!ws.is_demo) {
          return {
            ok: false as const,
            error: new AppError({
              code: "FORBIDDEN",
              message: "Reset hanya diizinkan pada workspace demo.",
            }),
          };
        }

        // 2. Check existing reset by (workspaceId, resetId) FOR UPDATE
        const existingRows = await tx.$queryRaw<readonly { id: string }[]>(Prisma.sql`
          SELECT id
          FROM demo_resets
          WHERE workspace_id = ${input.workspaceId}::uuid
            AND reset_id = ${input.resetId}::uuid
          FOR UPDATE
        `);

        if (existingRows.length > 0) {
          const existing = await tx.demoReset.findUniqueOrThrow({
            where: {
              workspaceId_resetId: {
                workspaceId: input.workspaceId,
                resetId: input.resetId,
              },
            },
          });

          if (existing.status === "COMPLETED") {
            return {
              ok: true as const,
              result: {
                record: mapDemoResetRow(existing),
                wasCreated: false,
                resumed: false,
              },
            };
          }

          if (
            existing.status === "RESETTING" &&
            !isDemoResetDeadlineExceeded(existing.deadlineAt, input.now)
          ) {
            return {
              ok: true as const,
              result: {
                record: mapDemoResetRow(existing),
                wasCreated: false,
                resumed: false,
              },
            };
          }

          // Existing RESET_FAILED or expired RESETTING -> idempotent same-resetId recovery resume
          if (ws.reset_id !== input.resetId) {
            return {
              ok: false as const,
              error: new AppError({
                code: "RESET_FAILED",
                message: "Workspace memiliki reset lain yang lebih baru dan belum selesai.",
              }),
            };
          }

          const connections = await tx.$queryRaw<RawConnectionLockRow[]>(Prisma.sql`
            SELECT id, provider, is_simulator
            FROM marketplace_connections
            WHERE workspace_id = ${input.workspaceId}::uuid
            ORDER BY id ASC
            FOR UPDATE
          `);
          if (connections.some((c) => !c.is_simulator)) {
            return {
              ok: false as const,
              error: new AppError({
                code: "FORBIDDEN",
                message:
                  "Workspace dengan koneksi non-simulator tidak dapat di-reset sebagai demo.",
              }),
            };
          }

          const blockingExecs = await tx.$queryRaw<RawBlockingExecutionRow[]>(Prisma.sql`
            SELECT id, status::text AS status
            FROM executions
            WHERE workspace_id = ${input.workspaceId}::uuid
              AND status IN ('EXECUTING', 'UNKNOWN')
            ORDER BY id ASC
            FOR UPDATE
          `);
          if (blockingExecs.length > 0) {
            return {
              ok: false as const,
              error: new AppError({
                code: "RESET_BUSY",
                message:
                  "Masih terdapat eksekusi atau rekonsiliasi aktif pada workspace. Tunggu selesai sebelum melanjutkan reset.",
              }),
            };
          }

          const nextDeadlineAt = new Date(
            Math.max(input.now.getTime(), existing.startedAt.getTime()) + DEMO_RESET_DEADLINE_MS,
          );
          const nextSimA = normalizeProviderResumeState(existing.simulatorAState);
          const nextSimB = normalizeProviderResumeState(existing.simulatorBState);

          const normalizedCorrelationId = normalizeUuidCorrelationId(input.correlationId);

          // Keep targetEpoch immutable on resume (NEVER double-increment reset_epoch)
          await tx.workspace.update({
            where: { id: input.workspaceId },
            data: {
              resetState: "RESETTING",
              resetId: input.resetId,
              resetStartedAt: input.now,
              resetCompletedAt: null,
              updatedAt: input.now,
            },
          });

          const resumedRow = await tx.demoReset.update({
            where: {
              workspaceId_id: {
                workspaceId: input.workspaceId,
                id: existing.id,
              },
            },
            data: {
              status: "RESETTING",
              correlationId: normalizedCorrelationId,
              simulatorAState: nextSimA,
              simulatorBState: nextSimB,
              leaseToken: null,
              leaseUntil: null,
              deadlineAt: nextDeadlineAt,
              errorCode: null,
              errorMessageSafe: null,
              failedAt: null,
              updatedAt: input.now,
            },
          });

          const outboxEventId = randomUUID();
          await tx.outboxEvent.create({
            data: {
              eventId: outboxEventId,
              workspaceId: input.workspaceId,
              executionId: null,
              demoResetId: resumedRow.id,
              type: DEMO_RESET_OUTBOX_EVENT_TYPE,
              payload: {
                eventId: outboxEventId,
                demoResetId: resumedRow.id,
                resetId: input.resetId,
              },
              status: "PENDING",
              nextAttemptAt: input.now,
              createdAt: input.now,
            },
          });

          await tx.auditLog.create({
            data: {
              workspaceId: input.workspaceId,
              actorType: "USER",
              actorId: input.requestedByUserId,
              event: "DEMO_RESET_RESUMED",
              entityType: "DemoReset",
              entityId: resumedRow.id,
              correlationId: normalizedCorrelationId,
              resetEpoch: resumedRow.targetEpoch,
              payloadRedacted: {
                resetId: input.resetId,
                previousEpoch: resumedRow.previousEpoch.toString(10),
                targetEpoch: resumedRow.targetEpoch.toString(10),
                simulatorAState: nextSimA,
                simulatorBState: nextSimB,
                outboxEventId,
              },
              createdAt: input.now,
            },
          });

          return {
            ok: true as const,
            result: {
              record: mapDemoResetRow(resumedRow),
              wasCreated: false,
              resumed: true,
            },
          };
        }

        // 3. New resetId path: reject if workspace is already RESETTING or RESET_FAILED
        if (ws.reset_state === "RESETTING") {
          const activeReset = await tx.demoReset.findFirst({
            where: {
              workspaceId: input.workspaceId,
              status: "RESETTING",
            },
          });
          if (activeReset && isDemoResetDeadlineExceeded(activeReset.deadlineAt, input.now)) {
            await this.transitionExpiredResetToFailedInTx(tx, {
              demoResetId: activeReset.id,
              workspaceId: input.workspaceId,
              resetId: activeReset.resetId,
              targetEpoch: activeReset.targetEpoch,
              correlationId: input.correlationId,
              now: input.now,
            });
            return {
              ok: false as const,
              error: new AppError({
                code: "RESET_FAILED",
                message:
                  "Reset demo sebelumnya gagal melewati batas waktu 120 detik. Lanjutkan pemulihan dengan resetId sebelumnya.",
              }),
            };
          }
          return {
            ok: false as const,
            error: new AppError({
              code: "RESET_BUSY",
              message: "Reset demo lain sedang berlangsung pada workspace ini.",
            }),
          };
        }

        if (ws.reset_state === "RESET_FAILED") {
          return {
            ok: false as const,
            error: new AppError({
              code: "RESET_FAILED",
              message:
                "Workspace diblokir dalam status RESET_FAILED. Ulangi pemulihan menggunakan resetId sebelumnya.",
            }),
          };
        }

        // 4. Lock connections and enforce strict demo simulator-only boundary
        const connections = await tx.$queryRaw<RawConnectionLockRow[]>(Prisma.sql`
          SELECT id, provider, is_simulator
          FROM marketplace_connections
          WHERE workspace_id = ${input.workspaceId}::uuid
          ORDER BY id ASC
          FOR UPDATE
        `);
        if (connections.some((c) => !c.is_simulator)) {
          return {
            ok: false as const,
            error: new AppError({
              code: "FORBIDDEN",
              message: "Workspace dengan koneksi non-simulator tidak dapat di-reset sebagai demo.",
            }),
          };
        }

        const hasSimA = connections.some((c) => c.provider === "simulator-a");
        const hasSimB = connections.some((c) => c.provider === "simulator-b");

        // 5. Reject if any active worker execution or active UNKNOWN reconciliation exists
        const blockingExecs = await tx.$queryRaw<RawBlockingExecutionRow[]>(Prisma.sql`
          SELECT id, status::text AS status
          FROM executions
          WHERE workspace_id = ${input.workspaceId}::uuid
            AND status IN ('EXECUTING', 'UNKNOWN')
          ORDER BY id ASC
          FOR UPDATE
        `);
        if (blockingExecs.length > 0) {
          return {
            ok: false as const,
            error: new AppError({
              code: "RESET_BUSY",
              message:
                "Masih terdapat eksekusi atau verifikasi harga yang aktif. Tunggu selesai sebelum mereset workspace.",
            }),
          };
        }

        const previousEpoch = BigInt(ws.reset_epoch);
        const targetEpoch = previousEpoch + 1n;
        const deadlineAt = new Date(input.now.getTime() + DEMO_RESET_DEADLINE_MS);

        // 6. Phase One atomic fencing: increment epoch once & set RESETTING
        await tx.workspace.update({
          where: { id: input.workspaceId },
          data: {
            resetState: "RESETTING",
            resetEpoch: targetEpoch,
            resetId: input.resetId,
            resetStartedAt: input.now,
            resetCompletedAt: null,
            updatedAt: input.now,
          },
        });

        // 7a. Fence old-epoch PENDING proposals -> EXPIRED
        const expiredProposals = await tx.proposal.updateMany({
          where: {
            workspaceId: input.workspaceId,
            status: "PENDING",
            resetEpoch: { lt: targetEpoch },
          },
          data: {
            status: "EXPIRED",
            updatedAt: input.now,
          },
        });

        // 7b. Fence old-epoch QUEUED executions -> EXPIRED (`R12`) with audit trail
        const queuedOldExecs = await tx.execution.findMany({
          where: {
            workspaceId: input.workspaceId,
            status: "QUEUED",
            resetEpoch: { lt: targetEpoch },
          },
          select: {
            id: true,
            proposalId: true,
            listingId: true,
            resetEpoch: true,
          },
          orderBy: { id: "asc" },
        });
        if (queuedOldExecs.length > 0) {
          await tx.execution.updateMany({
            where: {
              workspaceId: input.workspaceId,
              id: { in: queuedOldExecs.map((e) => e.id) },
            },
            data: {
              status: "EXPIRED",
              canRetry: false,
              retryDisabledAt: input.now,
              leaseToken: null,
              leaseUntil: null,
              lastErrorCode: "RESET_EPOCH_MISMATCH",
              lastErrorMetadata: {
                reason: "fenced_by_demo_reset_phase_one",
                resetId: input.resetId,
              },
              finishedAt: input.now,
              updatedAt: input.now,
            },
          });

          for (const exec of queuedOldExecs) {
            await tx.auditLog.create({
              data: {
                workspaceId: input.workspaceId,
                actorType: "SYSTEM",
                actorId: null,
                event: "EXECUTION_EXPIRED",
                entityType: "Execution",
                entityId: exec.id,
                proposalId: exec.proposalId,
                executionId: exec.id,
                correlationId: normalizeUuidCorrelationId(input.correlationId),
                resetEpoch: exec.resetEpoch,
                payloadRedacted: {
                  reason: "fenced_by_demo_reset",
                  resetId: input.resetId,
                  targetEpoch: targetEpoch.toString(10),
                  externalWritesTriggered: 0,
                },
                createdAt: input.now,
              },
            });
          }
        }

        // 7c. Disable retries on old-epoch FAILED / UNVERIFIED executions
        await tx.execution.updateMany({
          where: {
            workspaceId: input.workspaceId,
            resetEpoch: { lt: targetEpoch },
            canRetry: true,
          },
          data: {
            canRetry: false,
            retryDisabledAt: input.now,
            updatedAt: input.now,
          },
        });

        // 7d. Expire READY recommendations so stale IDs cannot be proposed post-reset
        await tx.priceRecommendation.updateMany({
          where: {
            workspaceId: input.workspaceId,
            status: "READY",
          },
          data: {
            status: "EXPIRED",
          },
        });

        // 7e. Fail pending old-epoch PRICE_EXECUTION_REQUESTED outbox rows
        await tx.outboxEvent.updateMany({
          where: {
            workspaceId: input.workspaceId,
            type: OUTBOX_EVENT_TYPE_PRICE_EXECUTION,
            status: "PENDING",
          },
          data: {
            status: "FAILED",
            claimToken: null,
            lastErrorCode: "RESET_EPOCH_MISMATCH",
          },
        });

        // 7f. Cancel non-terminal Agent runs safely preserving chk_agent_runs_time_order
        await tx.$executeRaw(Prisma.sql`
          UPDATE agent_runs
          SET
            status = 'CANCELLED',
            error_code = 'RESET_EPOCH_MISMATCH',
            ended_at = GREATEST(started_at, ${input.now})
          WHERE workspace_id = ${input.workspaceId}::uuid
            AND status IN ('QUEUED', 'RUNNING', 'WAITING_CLARIFICATION')
        `);

        // 7g. Revoke active Gemini consent on target demo workspace so Judge #2 does not inherit consent (CF01)
        const revokedConsentMembers = await tx.workspaceMember.updateMany({
          where: {
            workspaceId: input.workspaceId,
            geminiConsentAt: { not: null },
          },
          data: {
            geminiConsentAt: null,
            geminiConsentRevokedAt: input.now,
            geminiConsentPolicyVersion: null,
            updatedAt: input.now,
          },
        });

        // NOTE: Active listing_reservations (including UNVERIFIED_QUARANTINE) stay held until Phase Two finalization.

        // 8. Persist durable demo_resets + outbox + audit
        const normalizedCorrelationId = normalizeUuidCorrelationId(input.correlationId);
        const simAState: DemoResetProviderStageState = hasSimA ? "PENDING" : "SKIPPED";
        const simBState: DemoResetProviderStageState = hasSimB ? "PENDING" : "SKIPPED";

        const createdReset = await tx.demoReset.create({
          data: {
            workspaceId: input.workspaceId,
            resetId: input.resetId,
            requestedBy: input.requestedByUserId,
            correlationId: normalizedCorrelationId,
            previousEpoch,
            targetEpoch,
            status: "RESETTING",
            applicationState: "COMPLETED",
            simulatorAState: simAState,
            simulatorBState: simBState,
            deadlineAt,
            startedAt: input.now,
            updatedAt: input.now,
          },
        });

        const outboxEventId = randomUUID();
        await tx.outboxEvent.create({
          data: {
            eventId: outboxEventId,
            workspaceId: input.workspaceId,
            executionId: null,
            demoResetId: createdReset.id,
            type: DEMO_RESET_OUTBOX_EVENT_TYPE,
            payload: {
              eventId: outboxEventId,
              demoResetId: createdReset.id,
              resetId: input.resetId,
            },
            status: "PENDING",
            nextAttemptAt: input.now,
            createdAt: input.now,
          },
        });

        await tx.auditLog.create({
          data: {
            workspaceId: input.workspaceId,
            actorType: "USER",
            actorId: input.requestedByUserId,
            event: "DEMO_RESET_STARTED",
            entityType: "DemoReset",
            entityId: createdReset.id,
            correlationId: normalizedCorrelationId,
            resetEpoch: targetEpoch,
            payloadRedacted: {
              resetId: input.resetId,
              previousEpoch: previousEpoch.toString(10),
              targetEpoch: targetEpoch.toString(10),
              fencedPendingProposals: expiredProposals.count,
              fencedQueuedExecutions: queuedOldExecs.length,
              revokedGeminiConsentMembers: revokedConsentMembers.count,
              simulatorAState: simAState,
              simulatorBState: simBState,
              outboxEventId,
            },
            createdAt: input.now,
          },
        });

        return {
          ok: true as const,
          result: {
            record: mapDemoResetRow(createdReset),
            wasCreated: true,
            resumed: false,
          },
        };
      }, DEFAULT_TX_OPTIONS);

      if (!outcome.ok) {
        throw outcome.error;
      }
      return outcome.result;
    } catch (error) {
      if (isAppError(error)) {
        throw error;
      }
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async claimDueDemoResetOutboxBatch(
    limit: number,
    now: Date,
    claimLeaseMs: number,
  ): Promise<readonly ClaimedDemoResetOutboxRecord[]> {
    const safeLimit = Math.max(1, Math.min(Math.trunc(limit), 100));
    const staleClaimCutoff = new Date(now.getTime() - claimLeaseMs);
    const claimToken = randomUUID();

    try {
      const rows = await this.prisma.$transaction(async (tx) => {
        return tx.$queryRaw<RawClaimedDemoResetOutboxRow[]>(Prisma.sql`
          WITH due AS (
            SELECT o.event_id
            FROM outbox o
            WHERE o.status = 'PENDING'
              AND o.type = ${DEMO_RESET_OUTBOX_EVENT_TYPE}
              AND o.demo_reset_id IS NOT NULL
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
              o.demo_reset_id,
              o.type,
              o.status,
              o.attempts,
              o.claim_token
          )
          SELECT
            c.event_id,
            c.workspace_id,
            c.demo_reset_id,
            c.type,
            c.status,
            c.attempts,
            c.claim_token,
            d.reset_id,
            d.status::text AS demo_reset_status
          FROM claimed c
          INNER JOIN demo_resets d
            ON d.workspace_id = c.workspace_id AND d.id = c.demo_reset_id
        `);
      }, DEFAULT_TX_OPTIONS);

      return rows.map((row) => ({
        eventId: row.event_id,
        workspaceId: row.workspace_id,
        demoResetId: row.demo_reset_id,
        resetId: row.reset_id,
        type: row.type,
        status: row.status,
        attempts: row.attempts,
        claimToken: row.claim_token,
        demoResetStatus: row.demo_reset_status,
      }));
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async markDemoResetOutboxPublished(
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
          type: DEMO_RESET_OUTBOX_EVENT_TYPE,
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

  public async markDemoResetOutboxPublishFailure(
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
          type: DEMO_RESET_OUTBOX_EVENT_TYPE,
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

  public async claimDemoResetForProcessing(input: {
    readonly demoResetId: string;
    readonly leaseDurationMs: number;
    readonly correlationId: string;
    readonly now: Date;
  }): Promise<ClaimDemoResetForProcessingResult> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const refRow = await tx.demoReset.findUnique({
          where: { id: input.demoResetId },
          select: { id: true, workspaceId: true },
        });
        if (!refRow) {
          return { outcome: "NOT_FOUND" };
        }

        const wsRows = await tx.$queryRaw<RawWorkspaceLockRow[]>(Prisma.sql`
          SELECT id, is_demo, reset_epoch, reset_state::text AS reset_state, reset_id
          FROM workspaces
          WHERE id = ${refRow.workspaceId}::uuid
          FOR UPDATE
        `);
        const ws = wsRows[0];
        if (!ws) {
          return { outcome: "NOT_FOUND" };
        }

        const lockedRows = await tx.$queryRaw<readonly { id: string }[]>(Prisma.sql`
          SELECT id
          FROM demo_resets
          WHERE workspace_id = ${refRow.workspaceId}::uuid
            AND id = ${refRow.id}::uuid
          FOR UPDATE
        `);
        if (lockedRows.length === 0) {
          return { outcome: "NOT_FOUND" };
        }

        const resetRow = await tx.demoReset.findUniqueOrThrow({
          where: { workspaceId_id: { workspaceId: refRow.workspaceId, id: refRow.id } },
        });

        if (resetRow.status !== "RESETTING") {
          return { outcome: "ALREADY_TERMINAL_OR_LEASED", status: resetRow.status };
        }

        if (isDemoResetDeadlineExceeded(resetRow.deadlineAt, input.now)) {
          await this.transitionExpiredResetToFailedInTx(tx, {
            demoResetId: resetRow.id,
            workspaceId: resetRow.workspaceId,
            resetId: resetRow.resetId,
            targetEpoch: resetRow.targetEpoch,
            correlationId: input.correlationId,
            now: input.now,
          });
          return { outcome: "DEADLINE_EXCEEDED" };
        }

        if (
          resetRow.leaseToken !== null &&
          resetRow.leaseUntil !== null &&
          resetRow.leaseUntil.getTime() > input.now.getTime()
        ) {
          return { outcome: "ALREADY_TERMINAL_OR_LEASED", status: resetRow.status };
        }

        const connections = await tx.marketplaceConnection.findMany({
          where: {
            workspaceId: resetRow.workspaceId,
            isSimulator: true,
          },
          select: {
            id: true,
            provider: true,
          },
          orderBy: { id: "asc" },
        });

        const simAConn = connections.find((c) => c.provider === "simulator-a") ?? null;
        const simBConn = connections.find((c) => c.provider === "simulator-b") ?? null;

        const leaseToken = randomUUID();
        const leaseUntil = new Date(
          Math.min(
            resetRow.deadlineAt.getTime(),
            input.now.getTime() + Math.max(5_000, input.leaseDurationMs),
          ),
        );

        await tx.demoReset.update({
          where: { workspaceId_id: { workspaceId: resetRow.workspaceId, id: resetRow.id } },
          data: {
            leaseToken,
            leaseUntil,
            updatedAt: input.now,
          },
        });

        return {
          outcome: "CLAIMED",
          context: {
            id: resetRow.id,
            workspaceId: resetRow.workspaceId,
            resetId: resetRow.resetId,
            correlationId: resetRow.correlationId,
            previousEpoch: resetRow.previousEpoch,
            targetEpoch: resetRow.targetEpoch,
            simulatorAState: resetRow.simulatorAState,
            simulatorBState: resetRow.simulatorBState,
            simulatorAAck: parseProviderAckOrNull(resetRow.simulatorAAck),
            simulatorBAck: parseProviderAckOrNull(resetRow.simulatorBAck),
            simulatorAConnectionId: simAConn?.id ?? null,
            simulatorBConnectionId: simBConn?.id ?? null,
            leaseToken,
            leaseUntil,
            deadlineAt: resetRow.deadlineAt,
          },
        };
      }, DEFAULT_TX_OPTIONS);
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async recordProviderResetAck(input: {
    readonly workspaceId: string;
    readonly demoResetId: string;
    readonly leaseToken: string;
    readonly provider: ProviderCode;
    readonly ack: DemoResetProviderAckSnapshot;
    readonly extendedLeaseUntil: Date;
    readonly now: Date;
  }): Promise<boolean> {
    try {
      const updated = await this.prisma.demoReset.updateMany({
        where: {
          workspaceId: input.workspaceId,
          id: input.demoResetId,
          status: "RESETTING",
          leaseToken: input.leaseToken,
        },
        data:
          input.provider === "simulator-a"
            ? {
                simulatorAState: "ACKED",
                simulatorAAck: input.ack as Prisma.InputJsonValue,
                leaseUntil: input.extendedLeaseUntil,
                updatedAt: input.now,
              }
            : {
                simulatorBState: "ACKED",
                simulatorBAck: input.ack as Prisma.InputJsonValue,
                leaseUntil: input.extendedLeaseUntil,
                updatedAt: input.now,
              },
      });
      return updated.count > 0;
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async recordProviderReadBackVerified(input: {
    readonly workspaceId: string;
    readonly demoResetId: string;
    readonly leaseToken: string;
    readonly provider: ProviderCode;
    readonly verificationSummary: Readonly<Record<string, unknown>>;
    readonly extendedLeaseUntil: Date;
    readonly now: Date;
  }): Promise<boolean> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const current = await tx.demoReset.findFirst({
          where: {
            workspaceId: input.workspaceId,
            id: input.demoResetId,
            status: "RESETTING",
            leaseToken: input.leaseToken,
          },
        });
        if (!current) {
          return false;
        }

        const existingSummary = toRecordObjectOrNull(current.verificationSummary) ?? {};
        const mergedSummary = {
          ...existingSummary,
          [input.provider]: input.verificationSummary,
        };

        const res = await tx.demoReset.updateMany({
          where: {
            workspaceId: input.workspaceId,
            id: input.demoResetId,
            status: "RESETTING",
            leaseToken: input.leaseToken,
          },
          data:
            input.provider === "simulator-a"
              ? {
                  simulatorAState: "VERIFIED",
                  verificationSummary: mergedSummary as Prisma.InputJsonValue,
                  leaseUntil: input.extendedLeaseUntil,
                  updatedAt: input.now,
                }
              : {
                  simulatorBState: "VERIFIED",
                  verificationSummary: mergedSummary as Prisma.InputJsonValue,
                  leaseUntil: input.extendedLeaseUntil,
                  updatedAt: input.now,
                },
        });
        return res.count > 0;
      }, DEFAULT_TX_OPTIONS);
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async finalizeDemoResetSuccess(input: {
    readonly workspaceId: string;
    readonly demoResetId: string;
    readonly leaseToken: string;
    readonly providerSnapshots: readonly DemoResetProviderReadBackSnapshot[];
    readonly correlationId: string;
    readonly now: Date;
  }): Promise<boolean> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        // Canonical lock order: workspaces -> demo_resets -> marketplace_connections -> marketplace_listings -> listing_reservations
        const wsRows = await tx.$queryRaw<RawWorkspaceLockRow[]>(Prisma.sql`
          SELECT id, is_demo, reset_epoch, reset_state::text AS reset_state, reset_id
          FROM workspaces
          WHERE id = ${input.workspaceId}::uuid
          FOR UPDATE
        `);
        const ws = wsRows[0];
        if (!ws || ws.reset_state !== "RESETTING") {
          return false;
        }

        const lockedResetRows = await tx.$queryRaw<readonly { id: string }[]>(Prisma.sql`
          SELECT id
          FROM demo_resets
          WHERE workspace_id = ${input.workspaceId}::uuid
            AND id = ${input.demoResetId}::uuid
          FOR UPDATE
        `);
        if (lockedResetRows.length === 0) {
          return false;
        }

        const resetRow = await tx.demoReset.findUniqueOrThrow({
          where: { workspaceId_id: { workspaceId: input.workspaceId, id: input.demoResetId } },
        });
        if (
          resetRow.status !== "RESETTING" ||
          resetRow.leaseToken !== input.leaseToken ||
          BigInt(ws.reset_epoch) !== resetRow.targetEpoch ||
          isDemoResetDeadlineExceeded(resetRow.deadlineAt, input.now)
        ) {
          return false;
        }

        if (
          (resetRow.simulatorAState !== "VERIFIED" && resetRow.simulatorAState !== "SKIPPED") ||
          (resetRow.simulatorBState !== "VERIFIED" && resetRow.simulatorBState !== "SKIPPED")
        ) {
          return false;
        }

        await tx.$queryRaw(Prisma.sql`
          SELECT id
          FROM marketplace_connections
          WHERE workspace_id = ${input.workspaceId}::uuid
          ORDER BY id ASC
          FOR UPDATE
        `);

        await tx.$queryRaw(Prisma.sql`
          SELECT id
          FROM marketplace_listings
          WHERE workspace_id = ${input.workspaceId}::uuid
          ORDER BY id ASC
          FOR UPDATE
        `);

        await tx.$queryRaw(Prisma.sql`
          SELECT id
          FROM listing_reservations
          WHERE workspace_id = ${input.workspaceId}::uuid
            AND released_at IS NULL
          ORDER BY id ASC
          FOR UPDATE
        `);

        let updatedListingsCount = 0;
        const providerDigestSummary: Record<string, unknown> = {};

        for (const snapshot of input.providerSnapshots) {
          await tx.marketplaceConnection.updateMany({
            where: {
              workspaceId: input.workspaceId,
              id: snapshot.connectionId,
              provider: snapshot.provider,
              isSimulator: true,
            },
            data: {
              simulatorFailMode: "NORMAL",
              simulatorFailListingId: null,
              status: "CONNECTED",
              lastSyncedAt: input.now,
              lastSyncErrorCode: null,
              lastSyncErrorAt: null,
              updatedAt: input.now,
            },
          });

          for (const listing of snapshot.listings) {
            const res = await tx.marketplaceListing.updateMany({
              where: {
                workspaceId: input.workspaceId,
                connectionId: snapshot.connectionId,
                externalListingId: listing.externalListingId,
                externalVariantId: listing.externalVariantId,
              },
              data: {
                price: listing.price,
                stockSnapshot:
                  listing.stockSnapshot !== null ? new Prisma.Decimal(listing.stockSnapshot) : null,
                status: listing.status,
                freshness: "FRESH",
                observedAt: snapshot.observedAt,
                syncedAt: input.now,
                requiresReconciliation: false,
                lastSyncErrorCode: null,
                version: { increment: 1 },
                updatedAt: input.now,
              },
            });
            updatedListingsCount += res.count;
          }

          providerDigestSummary[snapshot.provider] = {
            resetEpoch: snapshot.resetEpoch,
            listingCount: snapshot.listingCount,
            fixtureVersion: snapshot.fixtureVersion,
            fixtureDigest: snapshot.fixtureDigest,
          };
        }

        // Release all old-epoch active reservations ONLY after verified simulator read-back
        const releasedReservations = await tx.listingReservation.updateMany({
          where: {
            workspaceId: input.workspaceId,
            releasedAt: null,
            resetEpoch: { lt: resetRow.targetEpoch },
          },
          data: {
            releasedAt: input.now,
            releaseReason: "RESET_DEMO",
          },
        });

        await tx.demoReset.update({
          where: { workspaceId_id: { workspaceId: input.workspaceId, id: resetRow.id } },
          data: {
            status: "COMPLETED",
            leaseToken: null,
            leaseUntil: null,
            completedAt: input.now,
            errorCode: null,
            errorMessageSafe: null,
            updatedAt: input.now,
          },
        });

        await tx.workspace.update({
          where: { id: input.workspaceId },
          data: {
            resetState: "ACTIVE",
            resetCompletedAt: input.now,
            updatedAt: input.now,
          },
        });

        await tx.auditLog.create({
          data: {
            workspaceId: input.workspaceId,
            actorType: "WORKER",
            actorId: null,
            event: "DEMO_RESET_COMPLETED",
            entityType: "DemoReset",
            entityId: resetRow.id,
            correlationId: normalizeUuidCorrelationId(input.correlationId),
            resetEpoch: resetRow.targetEpoch,
            payloadRedacted: {
              resetId: resetRow.resetId,
              previousEpoch: resetRow.previousEpoch.toString(10),
              targetEpoch: resetRow.targetEpoch.toString(10),
              updatedListingsCount,
              releasedReservationsCount: releasedReservations.count,
              providers: providerDigestSummary,
            } as Prisma.InputJsonValue,
            createdAt: input.now,
          },
        });

        return true;
      }, DEFAULT_TX_OPTIONS);
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async releaseDemoResetLeaseForRetry(input: {
    readonly workspaceId: string;
    readonly demoResetId: string;
    readonly leaseToken: string;
    readonly errorCode: string;
    readonly errorMessageSafe: string;
    readonly now: Date;
  }): Promise<boolean> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const lockedRows = await tx.$queryRaw<
          readonly { readonly id: string; readonly reset_id: string; readonly deadline_at: Date }[]
        >(Prisma.sql`
          SELECT id, reset_id, deadline_at
          FROM demo_resets
          WHERE workspace_id = ${input.workspaceId}::uuid
            AND id = ${input.demoResetId}::uuid
            AND status = 'RESETTING'
            AND lease_token = ${input.leaseToken}::uuid
          FOR UPDATE
        `);
        const locked = lockedRows[0];
        if (!locked) {
          return false;
        }

        await tx.demoReset.update({
          where: {
            workspaceId_id: {
              workspaceId: input.workspaceId,
              id: locked.id,
            },
          },
          data: {
            leaseToken: null,
            leaseUntil: null,
            errorCode: input.errorCode.slice(0, 80),
            errorMessageSafe: input.errorMessageSafe,
            updatedAt: input.now,
          },
        });

        const retryOutboxEventId = randomUUID();
        const nextAttemptAt = new Date(
          Math.min(locked.deadline_at.getTime(), input.now.getTime() + 3_000),
        );
        await tx.outboxEvent.create({
          data: {
            eventId: retryOutboxEventId,
            workspaceId: input.workspaceId,
            executionId: null,
            demoResetId: locked.id,
            type: DEMO_RESET_OUTBOX_EVENT_TYPE,
            payload: {
              eventId: retryOutboxEventId,
              demoResetId: locked.id,
              resetId: locked.reset_id,
            },
            status: "PENDING",
            nextAttemptAt,
            createdAt: input.now,
          },
        });

        return true;
      }, DEFAULT_TX_OPTIONS);
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async markDemoResetFailed(input: {
    readonly workspaceId: string;
    readonly demoResetId: string;
    readonly leaseToken: string;
    readonly failedProvider?: ProviderCode;
    readonly errorCode: string;
    readonly errorMessageSafe: string;
    readonly correlationId: string;
    readonly now: Date;
  }): Promise<boolean> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw(Prisma.sql`
          SELECT id
          FROM workspaces
          WHERE id = ${input.workspaceId}::uuid
          FOR UPDATE
        `);

        const resetRow = await tx.demoReset.findFirst({
          where: {
            workspaceId: input.workspaceId,
            id: input.demoResetId,
            status: "RESETTING",
            leaseToken: input.leaseToken,
          },
        });
        if (!resetRow) {
          return false;
        }

        const nextSimAState: DemoResetProviderStageState =
          input.failedProvider === "simulator-a"
            ? resetRow.simulatorAState === "SKIPPED"
              ? "SKIPPED"
              : "FAILED"
            : input.failedProvider === undefined && resetRow.simulatorAState === "PENDING"
              ? "FAILED"
              : resetRow.simulatorAState;

        const nextSimBState: DemoResetProviderStageState =
          input.failedProvider === "simulator-b"
            ? resetRow.simulatorBState === "SKIPPED"
              ? "SKIPPED"
              : "FAILED"
            : input.failedProvider === undefined && resetRow.simulatorBState === "PENDING"
              ? "FAILED"
              : resetRow.simulatorBState;

        await tx.demoReset.update({
          where: { workspaceId_id: { workspaceId: input.workspaceId, id: resetRow.id } },
          data: {
            status: "RESET_FAILED",
            simulatorAState: nextSimAState,
            simulatorBState: nextSimBState,
            leaseToken: null,
            leaseUntil: null,
            errorCode: input.errorCode.slice(0, 80),
            errorMessageSafe: input.errorMessageSafe,
            failedAt: input.now,
            updatedAt: input.now,
          },
        });

        await tx.workspace.update({
          where: { id: input.workspaceId },
          data: {
            resetState: "RESET_FAILED",
            updatedAt: input.now,
          },
        });

        await tx.auditLog.create({
          data: {
            workspaceId: input.workspaceId,
            actorType: "WORKER",
            actorId: null,
            event: "DEMO_RESET_FAILED",
            entityType: "DemoReset",
            entityId: resetRow.id,
            correlationId: normalizeUuidCorrelationId(input.correlationId),
            resetEpoch: resetRow.targetEpoch,
            payloadRedacted: {
              resetId: resetRow.resetId,
              targetEpoch: resetRow.targetEpoch.toString(10),
              errorCode: input.errorCode.slice(0, 80),
            },
            createdAt: input.now,
          },
        });

        return true;
      }, DEFAULT_TX_OPTIONS);
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async failExpiredDemoResets(now: Date, limit: number): Promise<number> {
    const safeLimit = Math.max(1, Math.min(Math.trunc(limit), 100));
    try {
      const candidates = await this.prisma.$queryRaw<RawExpiredResetRow[]>(Prisma.sql`
        SELECT id, workspace_id, reset_id, target_epoch
        FROM demo_resets
        WHERE status = 'RESETTING'
          AND deadline_at <= ${now}
        ORDER BY deadline_at ASC
        LIMIT ${safeLimit}
      `);

      let count = 0;
      for (const candidate of candidates) {
        const transitioned = await this.prisma.$transaction(async (tx) => {
          await tx.$queryRaw(Prisma.sql`
            SELECT id
            FROM workspaces
            WHERE id = ${candidate.workspace_id}::uuid
            FOR UPDATE
          `);

          const rows = await tx.$queryRaw<readonly { id: string; status: string }[]>(Prisma.sql`
            SELECT id, status::text AS status
            FROM demo_resets
            WHERE workspace_id = ${candidate.workspace_id}::uuid
              AND id = ${candidate.id}::uuid
            FOR UPDATE
          `);
          const locked = rows[0];
          if (!locked || locked.status !== "RESETTING") {
            return false;
          }

          await this.transitionExpiredResetToFailedInTx(tx, {
            demoResetId: candidate.id,
            workspaceId: candidate.workspace_id,
            resetId: candidate.reset_id,
            targetEpoch: BigInt(candidate.target_epoch),
            correlationId: randomUUID(),
            now,
          });
          return true;
        }, DEFAULT_TX_OPTIONS);

        if (transitioned) {
          count += 1;
        }
      }

      return count;
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async recoverExpiredDemoResetLeases(
    now: Date,
    limit: number,
  ): Promise<readonly RecoveredDemoResetLeaseRecord[]> {
    const safeLimit = Math.max(1, Math.min(Math.trunc(limit), 100));
    try {
      const recovered: RecoveredDemoResetLeaseRecord[] = [];
      const candidates = await this.prisma.$queryRaw<
        readonly { id: string; workspace_id: string }[]
      >(
        Prisma.sql`
          SELECT id, workspace_id
          FROM demo_resets
          WHERE status = 'RESETTING'
            AND lease_token IS NOT NULL
            AND lease_until <= ${now}
            AND deadline_at > ${now}
          ORDER BY lease_until ASC
          LIMIT ${safeLimit}
        `,
      );

      for (const candidate of candidates) {
        const record = await this.prisma.$transaction(async (tx) => {
          const rows = await tx.$queryRaw<
            readonly { id: string; reset_id: string; status: string }[]
          >(
            Prisma.sql`
              SELECT id, reset_id, status::text AS status
              FROM demo_resets
              WHERE workspace_id = ${candidate.workspace_id}::uuid
                AND id = ${candidate.id}::uuid
                AND status = 'RESETTING'
                AND lease_token IS NOT NULL
                AND lease_until <= ${now}
                AND deadline_at > ${now}
              FOR UPDATE SKIP LOCKED
            `,
          );
          const locked = rows[0];
          if (!locked) {
            return null;
          }

          await tx.demoReset.update({
            where: {
              workspaceId_id: { workspaceId: candidate.workspace_id, id: locked.id },
            },
            data: {
              leaseToken: null,
              leaseUntil: null,
              updatedAt: now,
            },
          });

          const recoveryEventId = randomUUID();
          await tx.outboxEvent.create({
            data: {
              eventId: recoveryEventId,
              workspaceId: candidate.workspace_id,
              executionId: null,
              demoResetId: locked.id,
              type: DEMO_RESET_OUTBOX_EVENT_TYPE,
              payload: {
                eventId: recoveryEventId,
                demoResetId: locked.id,
                resetId: locked.reset_id,
              },
              status: "PENDING",
              publishedAt: null,
              nextAttemptAt: now,
              createdAt: now,
            },
          });

          return {
            eventId: recoveryEventId,
            workspaceId: candidate.workspace_id,
            demoResetId: locked.id,
            resetId: locked.reset_id,
          };
        }, DEFAULT_TX_OPTIONS);

        if (record) {
          recovered.push(record);
        }
      }

      return recovered;
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async listResettingWithPublishedOutboxOlderThan(
    now: Date,
    publishedBefore: Date,
    limit: number,
  ): Promise<readonly LostDemoResetJobCandidate[]> {
    const safeLimit = Math.max(1, Math.min(Math.trunc(limit), 100));
    try {
      const rows = await this.prisma.$queryRaw<RawLostResetJobRow[]>(Prisma.sql`
        WITH latest_published AS (
          SELECT DISTINCT ON (d.id)
            o.event_id,
            d.workspace_id,
            d.id AS demo_reset_id,
            d.reset_id,
            o.published_at
          FROM demo_resets d
          INNER JOIN workspaces w
            ON w.id = d.workspace_id
          INNER JOIN outbox o
            ON o.workspace_id = d.workspace_id AND o.demo_reset_id = d.id
          WHERE d.status = 'RESETTING'
            AND d.lease_token IS NULL
            AND d.deadline_at > ${now}
            AND w.reset_state = 'RESETTING'
            AND o.type = ${DEMO_RESET_OUTBOX_EVENT_TYPE}
            AND o.status = 'PUBLISHED'
            AND o.published_at IS NOT NULL
            AND NOT EXISTS (
              SELECT 1
              FROM outbox op
              WHERE op.workspace_id = d.workspace_id
                AND op.demo_reset_id = d.id
                AND op.type = ${DEMO_RESET_OUTBOX_EVENT_TYPE}
                AND op.status = 'PENDING'
            )
          ORDER BY d.id, o.created_at DESC
        )
        SELECT event_id, workspace_id, demo_reset_id, reset_id, published_at
        FROM latest_published
        WHERE published_at <= ${publishedBefore}
        ORDER BY published_at ASC
        LIMIT ${safeLimit}
      `);

      return rows.map((row) => ({
        eventId: row.event_id,
        workspaceId: row.workspace_id,
        demoResetId: row.demo_reset_id,
        resetId: row.reset_id,
        publishedAt: row.published_at,
      }));
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }
}
