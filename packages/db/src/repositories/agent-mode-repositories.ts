import type { Prisma, PrismaClient } from "@prisma/client";
import {
  AppError,
  computeActivityFilterFingerprint,
  computeExecutionCanRetry,
  decodeActivityCursor,
  deriveProposalAggregateStatus,
  encodeActivityCursor,
  formatDecimalRate,
  formatIdrToString,
  formatNullableIdrToString,
  formatSanitizedActivitySummary,
  formatScaledSalesUnits,
  formatUtcDayKey,
  isAppError,
  MAX_EXECUTION_ATTEMPTS,
  parseDecimalRate,
  resolveAuthoritativeConnectionFeeRate,
  resolveEffectiveProposalStatus,
  type ActivityCursorData,
  type ActivityQueryFilters,
  type AgentActivityReadPort,
  type AgentBudgetLedgerPort,
  type AgentCostConfigReadPort,
  type AgentProposalReadPort,
  type AgentSalesReadPort,
  type CostConfigToolView,
  type DailyPaidRunSlotResult,
  type GeminiConsentPersistencePort,
  type HoldGeminiCallBudgetInput,
  type ListingSalesSummaryItem,
  type MembershipConsentSnapshot,
  type PriceRecommendationRecord,
  type ProposalStatusToolView,
  type ReleaseGeminiCallBudgetInput,
  type ReserveGeminiCallBudgetInput,
  type ReserveGeminiCallBudgetResult,
  type SalesSummaryReadResult,
  type SanitizedActivityItemDto,
  type SettleGeminiCallBudgetInput,
  type SettleGeminiCallBudgetResult,
  type TransactionScope,
} from "@carilaba/domain";

import { mapPrismaErrorToAppError } from "../errors/prisma-error-mapper";
import {
  DEFAULT_TX_OPTIONS,
  resolvePrismaClient,
  type PrismaClientOrTransaction,
} from "../unit-of-work";
import { PrismaActivityRepository } from "./activity-repository";
import { parsePgNumericUnits } from "./recommendation-persistence-repository";
import { lockAndVerifyActiveWorkspaceForMutation } from "./workspace-fence";

function isConsentGranted(consentAt: Date | null, revokedAt: Date | null): boolean {
  if (!consentAt) {
    return false;
  }
  if (revokedAt && revokedAt.getTime() >= consentAt.getTime()) {
    return false;
  }
  return true;
}

/**
 * Membership-scoped Gemini consent persistence (`CORE-08`, `ADR-009` `DG-CORE-08-B`).
 * Re-reads live database state before every outbound Gemini model call (`CF07`).
 */
export class PrismaGeminiConsentRepository implements GeminiConsentPersistencePort {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  public async getLiveMembershipConsent(
    workspaceId: string,
    userId: string,
    tx?: TransactionScope,
  ): Promise<MembershipConsentSnapshot | null> {
    const client = resolvePrismaClient(this.prisma, tx);
    try {
      const row = await client.workspaceMember.findUnique({
        where: {
          workspaceId_userId: { workspaceId, userId },
        },
        select: {
          workspaceId: true,
          userId: true,
          geminiConsentAt: true,
          geminiConsentRevokedAt: true,
          geminiConsentPolicyVersion: true,
        },
      });
      if (!row) {
        return null;
      }
      return {
        workspaceId: row.workspaceId,
        userId: row.userId,
        granted: isConsentGranted(row.geminiConsentAt, row.geminiConsentRevokedAt),
        grantedAt: row.geminiConsentAt,
        revokedAt: row.geminiConsentRevokedAt,
        policyVersion: row.geminiConsentPolicyVersion,
      };
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async updateMembershipConsent(
    input: {
      readonly workspaceId: string;
      readonly userId: string;
      readonly grant: boolean;
      readonly policyVersion: string;
      readonly now: Date;
    },
    tx?: TransactionScope,
  ): Promise<MembershipConsentSnapshot> {
    const runWork = async (
      client: PrismaClientOrTransaction,
    ): Promise<MembershipConsentSnapshot> => {
      await lockAndVerifyActiveWorkspaceForMutation(client, input.workspaceId);

      const locked = await client.$queryRaw<
        Array<{
          readonly workspace_id: string;
          readonly user_id: string;
          readonly gemini_consent_at: Date | null;
          readonly gemini_consent_revoked_at: Date | null;
          readonly gemini_consent_policy_version: string | null;
        }>
      >`
        SELECT
          workspace_id,
          user_id,
          gemini_consent_at,
          gemini_consent_revoked_at,
          gemini_consent_policy_version
        FROM workspace_members
        WHERE workspace_id = ${input.workspaceId}::uuid
          AND user_id = ${input.userId}::uuid
        FOR UPDATE
      `;
      const existing = locked[0];
      if (!existing) {
        throw new AppError({
          code: "FORBIDDEN",
          message: "Keanggotaan workspace tidak ditemukan.",
        });
      }

      const updated = await client.workspaceMember.update({
        where: {
          workspaceId_userId: {
            workspaceId: input.workspaceId,
            userId: input.userId,
          },
        },
        data: input.grant
          ? {
              geminiConsentAt: input.now,
              geminiConsentRevokedAt: null,
              geminiConsentPolicyVersion: input.policyVersion,
            }
          : {
              geminiConsentRevokedAt: input.now,
              geminiConsentPolicyVersion:
                existing.gemini_consent_policy_version ?? input.policyVersion,
            },
      });

      return {
        workspaceId: updated.workspaceId,
        userId: updated.userId,
        granted: isConsentGranted(updated.geminiConsentAt, updated.geminiConsentRevokedAt),
        grantedAt: updated.geminiConsentAt,
        revokedAt: updated.geminiConsentRevokedAt,
        policyVersion: updated.geminiConsentPolicyVersion,
      };
    };

    try {
      if (tx) {
        return await runWork(resolvePrismaClient(this.prisma, tx));
      }
      return await this.prisma.$transaction((client) => runWork(client), DEFAULT_TX_OPTIONS);
    } catch (error) {
      if (isAppError(error)) {
        throw error;
      }
      throw mapPrismaErrorToAppError(error);
    }
  }
}

interface LockedBudgetPeriodRow {
  readonly id: string;
  readonly billing_project: string;
  readonly billing_month: Date;
  readonly budget_limit_microusd: bigint | string | number;
  readonly reserved_microusd: bigint | string | number;
  readonly actual_microusd: bigint | string | number;
  readonly status: string;
}

interface LockedDailyRateRow {
  readonly count: number | bigint;
  readonly expires_at: Date;
}

/**
 * Atomic PostgreSQL global budget ledger & daily paid-run cap (`CORE-08`, `ADR-009` `DG-CORE-08-A`).
 *
 * Guarantees (`GEMINI_BUDGET.md`, `CF09`):
 * - Row-level `SELECT ... FOR UPDATE` on `gemini_budget_periods` prevents concurrent over-reservation.
 * - Unknown usage / timeout records immutable `HOLD` and NEVER releases reserved micro-USD as 0.
 * - Daily 40-run cap uses serialized `rate_limits` row lock on UTC day boundary (0 DB migrations).
 * - Fails closed on any database error.
 */
export class PrismaAgentBudgetLedgerRepository implements AgentBudgetLedgerPort {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  public async consumeDailyPaidRunSlot(
    input: {
      readonly billingProject: string;
      readonly dailyCap: number;
      readonly now: Date;
    },
    tx?: TransactionScope,
  ): Promise<DailyPaidRunSlotResult> {
    const cap = Math.max(1, Math.trunc(input.dailyCap));
    const dayKey = formatUtcDayKey(input.now);
    const windowStart = new Date(`${dayKey}T00:00:00.000Z`);
    const expiresAt = new Date(windowStart.getTime() + 24 * 60 * 60 * 1000);
    const key = `gemini:daily:${input.billingProject}:${dayKey}`;

    const runWork = async (client: PrismaClientOrTransaction): Promise<DailyPaidRunSlotResult> => {
      await client.$executeRaw`
        INSERT INTO rate_limits (key, window_start, count, expires_at, updated_at)
        VALUES (${key}, ${windowStart}, 0, ${expiresAt}, ${input.now})
        ON CONFLICT (key, window_start) DO NOTHING
      `;

      const locked = await client.$queryRaw<LockedDailyRateRow[]>`
        SELECT count, expires_at
        FROM rate_limits
        WHERE key = ${key}
          AND window_start = ${windowStart}
        FOR UPDATE
      `;
      const row = locked[0];
      if (!row) {
        throw new AppError({
          code: "INTERNAL_ERROR",
          message: "Gagal membaca kuota harian Gemini.",
        });
      }

      const currentCount = Number(row.count);
      const effectiveExpiresAt =
        row.expires_at instanceof Date ? row.expires_at : new Date(row.expires_at);
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((effectiveExpiresAt.getTime() - input.now.getTime()) / 1000),
      );

      if (currentCount >= cap) {
        return {
          allowed: false,
          count: currentCount,
          limit: cap,
          retryAfterSeconds,
          dayKey,
        };
      }

      const nextCount = currentCount + 1;
      await client.rateLimit.update({
        where: {
          key_windowStart: {
            key,
            windowStart,
          },
        },
        data: {
          count: nextCount,
          updatedAt: input.now,
        },
      });

      return {
        allowed: true,
        count: nextCount,
        limit: cap,
        retryAfterSeconds: 0,
        dayKey,
      };
    };

    try {
      if (tx) {
        return await runWork(resolvePrismaClient(this.prisma, tx));
      }
      return await this.prisma.$transaction((client) => runWork(client), DEFAULT_TX_OPTIONS);
    } catch (error) {
      if (isAppError(error)) {
        throw error;
      }
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async reserveCallBudget(
    input: ReserveGeminiCallBudgetInput,
  ): Promise<ReserveGeminiCallBudgetResult> {
    if (input.reserveMicroUsd <= 0n) {
      throw new AppError({
        code: "INTERNAL_ERROR",
        message: "Nilai reservasi budget Gemini harus lebih besar dari nol.",
      });
    }

    try {
      return await this.prisma.$transaction(async (client) => {
        const existingEntry = await client.geminiBudgetLedger.findUnique({
          where: { idempotencyKey: input.idempotencyKey },
          include: { period: true },
        });
        if (existingEntry) {
          const committed =
            existingEntry.period.actualMicroUsd + existingEntry.period.reservedMicroUsd;
          return {
            periodId: existingEntry.periodId,
            ledgerEntryId: existingEntry.id,
            reservedMicroUsd: existingEntry.reservedMicroUsd,
            committedAfterReserveMicroUsd: committed,
            earlyWarningTriggered: committed >= input.earlyWarningMicroUsd,
          };
        }

        await client.$executeRaw`
          INSERT INTO gemini_budget_periods (
            billing_project,
            billing_month,
            budget_limit_microusd,
            reserved_microusd,
            actual_microusd,
            status,
            created_at,
            updated_at
          )
          VALUES (
            ${input.billingProject},
            ${input.billingMonth}::date,
            ${input.monthlyLimitMicroUsd},
            0,
            0,
            'OPEN'::budget_period_status,
            ${input.now},
            ${input.now}
          )
          ON CONFLICT (billing_project, billing_month) DO NOTHING
        `;

        const lockedRows = await client.$queryRaw<LockedBudgetPeriodRow[]>`
          SELECT
            id,
            billing_project,
            billing_month,
            budget_limit_microusd,
            reserved_microusd,
            actual_microusd,
            status::text AS status
          FROM gemini_budget_periods
          WHERE billing_project = ${input.billingProject}
            AND billing_month = ${input.billingMonth}::date
          FOR UPDATE
        `;
        const period = lockedRows[0];
        if (!period) {
          throw new AppError({
            code: "INTERNAL_ERROR",
            message: "Periode budget Gemini tidak dapat dikunci.",
          });
        }

        const effectiveCap =
          BigInt(period.budget_limit_microusd) < input.monthlyLimitMicroUsd
            ? BigInt(period.budget_limit_microusd)
            : input.monthlyLimitMicroUsd;
        const currentReserved = BigInt(period.reserved_microusd);
        const currentActual = BigInt(period.actual_microusd);
        const nextCommitted = currentActual + currentReserved + input.reserveMicroUsd;

        if (period.status !== "OPEN" || nextCommitted > effectiveCap) {
          throw new AppError({
            code: "BUDGET_LIMIT",
            message:
              "Batas anggaran penggunaan AI bulan ini telah tercapai. Kamu tetap bisa menggunakan analisis terpandu (Tanpa AI).",
          });
        }

        const nextReserved = currentReserved + input.reserveMicroUsd;
        await client.geminiBudgetPeriod.update({
          where: { id: period.id },
          data: {
            reservedMicroUsd: nextReserved,
            updatedAt: input.now,
          },
        });

        const ledgerEntry = await client.geminiBudgetLedger.create({
          data: {
            workspaceId: input.workspaceId,
            agentRunId: input.agentRunId,
            periodId: period.id,
            billingProject: input.billingProject,
            billingMonth: input.billingMonth,
            entryType: "RESERVE",
            reservedMicroUsd: input.reserveMicroUsd,
            actualMicroUsd: 0n,
            modelId: input.modelId,
            inputTokens: input.estimatedInputTokens,
            outputTokens: input.maxOutputTokens,
            usageMetadata: {
              pricingVersion: input.pricingVersion,
              estimatedUpperBound: true,
            } as Prisma.InputJsonValue,
            idempotencyKey: input.idempotencyKey,
            createdAt: input.now,
          },
        });

        return {
          periodId: period.id,
          ledgerEntryId: ledgerEntry.id,
          reservedMicroUsd: input.reserveMicroUsd,
          committedAfterReserveMicroUsd: nextCommitted,
          earlyWarningTriggered: nextCommitted >= input.earlyWarningMicroUsd,
        };
      }, DEFAULT_TX_OPTIONS);
    } catch (error) {
      if (isAppError(error)) {
        throw error;
      }
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async settleCallBudget(
    input: SettleGeminiCallBudgetInput,
  ): Promise<SettleGeminiCallBudgetResult> {
    try {
      return await this.prisma.$transaction(async (client) => {
        const existingSettle = await client.geminiBudgetLedger.findUnique({
          where: { idempotencyKey: input.settleIdempotencyKey },
          include: { period: true },
        });
        if (existingSettle) {
          const committed =
            existingSettle.period.actualMicroUsd + existingSettle.period.reservedMicroUsd;
          const released =
            input.reservedMicroUsd > existingSettle.actualMicroUsd
              ? input.reservedMicroUsd - existingSettle.actualMicroUsd
              : 0n;
          return {
            ledgerEntryId: existingSettle.id,
            actualMicroUsd: existingSettle.actualMicroUsd,
            releasedMicroUsd: released,
            committedAfterSettleMicroUsd: committed,
            earlyWarningTriggered: committed >= input.earlyWarningMicroUsd,
            hardStopReached: committed >= input.monthlyLimitMicroUsd,
          };
        }

        const lockedRows = await client.$queryRaw<LockedBudgetPeriodRow[]>`
          SELECT
            id,
            billing_project,
            billing_month,
            budget_limit_microusd,
            reserved_microusd,
            actual_microusd,
            status::text AS status
          FROM gemini_budget_periods
          WHERE billing_project = ${input.billingProject}
            AND billing_month = ${input.billingMonth}::date
          FOR UPDATE
        `;
        const period = lockedRows[0];
        if (!period) {
          throw new AppError({
            code: "INTERNAL_ERROR",
            message: "Periode budget Gemini tidak ditemukan saat settlement.",
          });
        }

        const currentReserved = BigInt(period.reserved_microusd);
        const currentActual = BigInt(period.actual_microusd);
        const effectiveCap =
          BigInt(period.budget_limit_microusd) < input.monthlyLimitMicroUsd
            ? BigInt(period.budget_limit_microusd)
            : input.monthlyLimitMicroUsd;

        const nextReserved =
          currentReserved >= input.reservedMicroUsd ? currentReserved - input.reservedMicroUsd : 0n;
        const nextActual = currentActual + input.actualMicroUsd;
        const nextCommitted = nextActual + nextReserved;
        const hardStopReached = nextCommitted >= effectiveCap;
        const releasedMicroUsd =
          input.reservedMicroUsd > input.actualMicroUsd
            ? input.reservedMicroUsd - input.actualMicroUsd
            : 0n;

        await client.geminiBudgetPeriod.update({
          where: { id: period.id },
          data: {
            reservedMicroUsd: nextReserved,
            actualMicroUsd: nextActual,
            ...(hardStopReached && period.status === "OPEN" ? { status: "EXCEEDED" } : {}),
            updatedAt: input.now,
          },
        });

        const settledEntry = await client.geminiBudgetLedger.create({
          data: {
            workspaceId: input.workspaceId,
            agentRunId: input.agentRunId,
            periodId: period.id,
            billingProject: input.billingProject,
            billingMonth: input.billingMonth,
            entryType: "SETTLE",
            reservedMicroUsd: 0n,
            actualMicroUsd: input.actualMicroUsd,
            modelId: input.modelId,
            inputTokens: input.actualInputTokens,
            outputTokens: input.actualOutputTokens,
            usageMetadata: {
              pricingVersion: input.pricingVersion,
              reserveIdempotencyKey: input.reserveIdempotencyKey,
              releasedMicroUsd: releasedMicroUsd.toString(10),
              thoughtsTokens: input.thoughtsTokens,
              providerRequestId: input.providerRequestId,
            } as Prisma.InputJsonValue,
            idempotencyKey: input.settleIdempotencyKey,
            createdAt: input.now,
          },
        });

        return {
          ledgerEntryId: settledEntry.id,
          actualMicroUsd: input.actualMicroUsd,
          releasedMicroUsd,
          committedAfterSettleMicroUsd: nextCommitted,
          earlyWarningTriggered: nextCommitted >= input.earlyWarningMicroUsd,
          hardStopReached,
        };
      }, DEFAULT_TX_OPTIONS);
    } catch (error) {
      if (isAppError(error)) {
        throw error;
      }
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async holdCallBudgetOnUnknownUsage(input: HoldGeminiCallBudgetInput): Promise<void> {
    try {
      await this.prisma.$transaction(async (client) => {
        const existingHold = await client.geminiBudgetLedger.findUnique({
          where: { idempotencyKey: input.holdIdempotencyKey },
        });
        if (existingHold) {
          return;
        }

        const lockedRows = await client.$queryRaw<LockedBudgetPeriodRow[]>`
          SELECT
            id,
            billing_project,
            billing_month,
            budget_limit_microusd,
            reserved_microusd,
            actual_microusd,
            status::text AS status
          FROM gemini_budget_periods
          WHERE billing_project = ${input.billingProject}
            AND billing_month = ${input.billingMonth}::date
          FOR UPDATE
        `;
        const period = lockedRows[0];
        if (!period) {
          throw new AppError({
            code: "INTERNAL_ERROR",
            message: "Periode budget Gemini tidak ditemukan saat pencatatan HOLD.",
          });
        }

        // CRITICAL (`GEMINI_BUDGET.md §6.6`, `CF09`): Do NOT decrement `reserved_microusd`!
        // Unknown usage is NOT zero; the reserve remains held until operator reconciliation.
        await client.geminiBudgetLedger.create({
          data: {
            workspaceId: input.workspaceId,
            agentRunId: input.agentRunId,
            periodId: period.id,
            billingProject: input.billingProject,
            billingMonth: input.billingMonth,
            entryType: "HOLD",
            reservedMicroUsd: input.heldMicroUsd,
            actualMicroUsd: 0n,
            modelId: input.modelId,
            usageMetadata: {
              pricingVersion: input.pricingVersion,
              reserveIdempotencyKey: input.reserveIdempotencyKey,
              holdReason: input.reason,
              requiresReconciliation: true,
            } as Prisma.InputJsonValue,
            idempotencyKey: input.holdIdempotencyKey,
            createdAt: input.now,
          },
        });
      }, DEFAULT_TX_OPTIONS);
    } catch (error) {
      if (isAppError(error)) {
        throw error;
      }
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async releasePreDispatchReservation(input: ReleaseGeminiCallBudgetInput): Promise<void> {
    try {
      await this.prisma.$transaction(async (client) => {
        const existingRelease = await client.geminiBudgetLedger.findUnique({
          where: { idempotencyKey: input.releaseIdempotencyKey },
        });
        if (existingRelease) {
          return;
        }

        const lockedRows = await client.$queryRaw<LockedBudgetPeriodRow[]>`
          SELECT
            id,
            billing_project,
            billing_month,
            budget_limit_microusd,
            reserved_microusd,
            actual_microusd,
            status::text AS status
          FROM gemini_budget_periods
          WHERE billing_project = ${input.billingProject}
            AND billing_month = ${input.billingMonth}::date
          FOR UPDATE
        `;
        const period = lockedRows[0];
        if (!period) {
          return;
        }

        const currentReserved = BigInt(period.reserved_microusd);
        const nextReserved =
          currentReserved >= input.reservedMicroUsd ? currentReserved - input.reservedMicroUsd : 0n;

        await client.geminiBudgetPeriod.update({
          where: { id: period.id },
          data: {
            reservedMicroUsd: nextReserved,
            updatedAt: input.now,
          },
        });

        await client.geminiBudgetLedger.create({
          data: {
            workspaceId: input.workspaceId,
            agentRunId: input.agentRunId,
            periodId: period.id,
            billingProject: input.billingProject,
            billingMonth: input.billingMonth,
            entryType: "RELEASE",
            reservedMicroUsd: input.reservedMicroUsd,
            actualMicroUsd: 0n,
            modelId: input.modelId,
            usageMetadata: {
              pricingVersion: input.pricingVersion,
              reserveIdempotencyKey: input.reserveIdempotencyKey,
              releaseReason: input.reason,
            } as Prisma.InputJsonValue,
            idempotencyKey: input.releaseIdempotencyKey,
            createdAt: input.now,
          },
        });
      }, DEFAULT_TX_OPTIONS);
    } catch (error) {
      if (isAppError(error)) {
        throw error;
      }
      throw mapPrismaErrorToAppError(error);
    }
  }
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Tenant-scoped read adapter for CORE-08 Agent tools (`get_sales_summary`, `get_cost_config`,
 * `propose_price_change` validation, `get_proposal_status`, and `get_activity`).
 */
export class PrismaAgentToolReadRepository
  implements
    AgentSalesReadPort,
    AgentCostConfigReadPort,
    AgentProposalReadPort,
    AgentActivityReadPort
{
  private readonly prisma: PrismaClient;
  private readonly activityRepo: PrismaActivityRepository;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
    this.activityRepo = new PrismaActivityRepository(prisma);
  }

  private async resolveConnectionFilterId(
    workspaceId: string,
    connectionFilter: string | undefined,
  ): Promise<string | undefined> {
    if (!connectionFilter) {
      return undefined;
    }
    if (UUID_REGEX.test(connectionFilter)) {
      const conn = await this.prisma.marketplaceConnection.findUnique({
        where: { workspaceId_id: { workspaceId, id: connectionFilter } },
        select: { id: true },
      });
      if (!conn) {
        throw new AppError({
          code: "NOT_FOUND",
          message: "Koneksi marketplace tidak ditemukan pada workspace ini.",
        });
      }
      return conn.id;
    }

    const byProvider = await this.prisma.marketplaceConnection.findFirst({
      where: {
        workspaceId,
        provider: connectionFilter,
      },
      orderBy: { createdAt: "asc" },
      select: { id: true },
    });
    if (!byProvider) {
      throw new AppError({
        code: "NOT_FOUND",
        message: "Koneksi marketplace tidak ditemukan pada workspace ini.",
      });
    }
    return byProvider.id;
  }

  public async getSalesSummary(
    workspaceId: string,
    input: {
      readonly period: "7d" | "30d";
      readonly connectionId?: string;
      readonly listingIds?: readonly string[];
    },
  ): Promise<SalesSummaryReadResult> {
    try {
      const resolvedConnId = await this.resolveConnectionFilterId(workspaceId, input.connectionId);

      const desiredPeriodTokens =
        input.period === "7d" ? ["7D", "WEEK", "7_DAYS"] : ["30D", "MONTH", "30_DAYS"];

      const listings = await this.prisma.marketplaceListing.findMany({
        where: {
          workspaceId,
          status: "ACTIVE",
          product: { status: "ACTIVE" },
          ...(resolvedConnId ? { connectionId: resolvedConnId } : {}),
          ...(input.listingIds ? { id: { in: [...input.listingIds] } } : {}),
        },
        include: {
          product: { select: { id: true, name: true } },
          connection: { select: { id: true, displayName: true, provider: true } },
          salesStats: {
            where: {
              periodType: {
                in: desiredPeriodTokens,
                mode: "insensitive",
              },
            },
            orderBy: [{ periodEnd: "desc" }, { createdAt: "desc" }],
            take: 5,
          },
        },
        orderBy: [{ productId: "asc" }, { id: "asc" }],
        take: 51,
      });

      const truncated = listings.length > 50;
      const boundedListings = truncated ? listings.slice(0, 50) : listings;

      if (input.listingIds && boundedListings.length !== input.listingIds.length) {
        throw new AppError({
          code: "NOT_FOUND",
          message: "Satu atau lebih listing penjualan tidak ditemukan pada workspace ini.",
        });
      }

      let withDataCount = 0;
      const items: ListingSalesSummaryItem[] = boundedListings.map((listing) => {
        let matchedStat: (typeof listing.salesStats)[number] | null = null;
        let formattedUnitsSold: string | null = null;

        for (const candidate of listing.salesStats) {
          if (!desiredPeriodTokens.includes(candidate.periodType.trim().toUpperCase())) {
            continue;
          }
          let unitsScaled: bigint;
          try {
            unitsScaled = parsePgNumericUnits(candidate.units);
          } catch {
            continue;
          }
          if (unitsScaled < 0n) {
            continue;
          }
          matchedStat = candidate;
          formattedUnitsSold = formatScaledSalesUnits(unitsScaled);
          break;
        }

        if (matchedStat && formattedUnitsSold !== null) {
          withDataCount += 1;
        }

        return {
          listingId: listing.id,
          productId: listing.product.id,
          productName: listing.product.name,
          variantLabel: listing.variantLabel,
          connectionId: listing.connection.id,
          connectionDisplayName: listing.connection.displayName,
          provider: listing.connection.provider,
          unitsSold: formattedUnitsSold,
          periodStart: matchedStat ? matchedStat.periodStart.toISOString().slice(0, 10) : null,
          periodEnd: matchedStat ? matchedStat.periodEnd.toISOString().slice(0, 10) : null,
          periodType: matchedStat ? matchedStat.periodType : null,
          source: matchedStat ? matchedStat.source : null,
          observedAt: matchedStat?.observedAt ? matchedStat.observedAt.toISOString() : null,
          freshness: listing.freshness,
          isEstimated: matchedStat
            ? matchedStat.source.trim().toUpperCase().includes("ESTIMATE")
            : false,
        };
      });

      const coverageStatus =
        items.length === 0 || withDataCount === 0
          ? "UNAVAILABLE"
          : withDataCount === items.length
            ? "COMPLETE"
            : "PARTIAL";

      return {
        period: input.period,
        coverageStatus,
        truncated,
        items,
      };
    } catch (error) {
      if (isAppError(error)) {
        throw error;
      }
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async getProductCostConfig(
    workspaceId: string,
    productId: string,
  ): Promise<CostConfigToolView | null> {
    try {
      const product = await this.prisma.product.findUnique({
        where: {
          workspaceId_id: { workspaceId, id: productId },
        },
        include: {
          costs: {
            orderBy: { version: "desc" },
            take: 1,
          },
          listings: {
            where: { status: "ACTIVE" },
            include: {
              connection: {
                select: {
                  id: true,
                  displayName: true,
                  provider: true,
                  feeRate: true,
                },
              },
            },
            orderBy: [{ connectionId: "asc" }, { id: "asc" }],
            take: 21,
          },
        },
      });

      if (!product || product.status !== "ACTIVE") {
        return null;
      }

      const hasMoreListings = product.listings.length > 20;
      const boundedProductListings = hasMoreListings
        ? product.listings.slice(0, 20)
        : product.listings;

      const latestCost = product.costs[0] ?? null;
      const missingRequiredFields: string[] = [];
      if (!latestCost || latestCost.cogs === null || latestCost.cogs <= 0n) {
        missingRequiredFields.push("cogs");
      }
      const assumptionsRecord: Record<string, string> = {};
      if (
        latestCost &&
        latestCost.assumptions !== null &&
        typeof latestCost.assumptions === "object" &&
        !Array.isArray(latestCost.assumptions)
      ) {
        for (const [k, v] of Object.entries(latestCost.assumptions as Record<string, unknown>)) {
          if (typeof v === "string") {
            const trimmed = v.trim();
            if (trimmed.length > 0) {
              assumptionsRecord[k] = trimmed;
            }
          } else if (Array.isArray(v)) {
            const joined = v
              .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
              .map((item) => item.trim())
              .join("; ");
            if (joined.length > 0) {
              assumptionsRecord[k] = joined;
            }
          } else if (typeof v === "number" || typeof v === "boolean") {
            assumptionsRecord[k] = String(v);
          }
        }
      }

      return {
        productId: product.id,
        productName: product.name,
        sku: product.sku,
        unit: product.unit,
        costCompleteness: latestCost ? latestCost.completeness : "INCOMPLETE",
        costVersion: latestCost ? latestCost.version : null,
        missingRequiredFields,
        hasMoreListings,
        cost: latestCost
          ? {
              cogs: formatNullableIdrToString(latestCost.cogs),
              packaging: formatNullableIdrToString(latestCost.packaging),
              sellerDiscount: formatNullableIdrToString(latestCost.sellerDiscount),
              adsPerUnit: formatNullableIdrToString(latestCost.adsPerUnit),
              returnsPerUnit: formatNullableIdrToString(latestCost.returnsPerUnit),
              otherFixedPerUnit: formatNullableIdrToString(latestCost.otherFixedPerUnit),
              source:
                typeof latestCost.source === "string"
                  ? latestCost.source
                  : JSON.stringify(latestCost.source ?? "MANUAL"),
              assumptions: assumptionsRecord,
              createdAt: latestCost.createdAt.toISOString(),
            }
          : null,
        listingConnections: boundedProductListings.map((l) => {
          let validatedFeeRate: string | null = null;
          if (l.connection.feeRate !== null) {
            const resolved = resolveAuthoritativeConnectionFeeRate(
              {
                id: l.connection.id,
                workspaceId,
                feeRate: parseDecimalRate(l.connection.feeRate.toFixed(6), "connection.feeRate"),
              },
              workspaceId,
            );
            validatedFeeRate = formatDecimalRate(resolved);
          }
          return {
            listingId: l.id,
            connectionId: l.connection.id,
            connectionDisplayName: l.connection.displayName,
            provider: l.connection.provider,
            feeRate: validatedFeeRate,
          };
        }),
      };
    } catch (error) {
      if (isAppError(error)) {
        throw error;
      }
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async findRecommendationsByIds(
    workspaceId: string,
    recommendationIds: readonly string[],
  ): Promise<readonly PriceRecommendationRecord[]> {
    if (recommendationIds.length === 0) {
      return [];
    }
    try {
      const rows = await this.prisma.priceRecommendation.findMany({
        where: {
          workspaceId,
          id: { in: [...recommendationIds] },
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      });
      return rows.map((row) => ({
        id: row.id,
        workspaceId: row.workspaceId,
        listingId: row.listingId,
        pricingMode: row.mode,
        status: row.status,
        expectedPrice: row.expectedPrice,
        targetPrice: row.targetPrice,
        effectiveFeeRate: parseDecimalRate(row.feeRate.toFixed(6), "feeRate"),
        currentMargin: parseDecimalRate(row.currentMargin.toFixed(6), "currentMargin"),
        targetMargin: parseDecimalRate(row.targetMargin.toFixed(6), "targetMargin"),
        costVersion: row.costVersion,
        snapshotVersion: row.snapshotVersion,
        costCompleteness: row.costCompleteness,
        expiresAt: row.expiresAt,
        createdAt: row.createdAt,
      }));
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async getProposalStatusView(
    workspaceId: string,
    proposalId: string,
    now: Date,
  ): Promise<ProposalStatusToolView | null> {
    try {
      const proposal = await this.prisma.proposal.findUnique({
        where: {
          workspaceId_id: { workspaceId, id: proposalId },
        },
        include: {
          items: {
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          },
          executions: {
            include: {
              listing: {
                select: { requiresReconciliation: true },
              },
            },
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          },
          workspace: {
            select: { resetEpoch: true },
          },
        },
      });

      if (!proposal) {
        return null;
      }

      const effectiveStatus = resolveEffectiveProposalStatus(
        proposal.status,
        proposal.expiresAt,
        now,
      );

      const executionDtos = proposal.executions.map((exec) => {
        const retryEligible =
          !exec.listing.requiresReconciliation &&
          computeExecutionCanRetry(
            {
              status: exec.status,
              canRetry: exec.canRetry,
              attempts: exec.attempts,
              maxAttempts: MAX_EXECUTION_ATTEMPTS,
              retryDisabledAt: exec.retryDisabledAt,
              executeBy: exec.executeBy,
            },
            exec.resetEpoch === proposal.workspace.resetEpoch,
            now,
          );

        return {
          executionId: exec.id,
          listingId: exec.listingId,
          status: exec.status,
          attempts: exec.attempts,
          canRetry: retryEligible,
          expectedPrice: formatIdrToString(exec.expectedPrice),
          targetPrice: formatIdrToString(exec.targetPrice),
          readBackPrice: formatNullableIdrToString(exec.readBackPrice),
          readBackAt: exec.readBackAt ? exec.readBackAt.toISOString() : null,
          lastErrorCode: exec.lastErrorCode,
          unknownAt: exec.unknownAt ? exec.unknownAt.toISOString() : null,
          verifyBy: exec.verifyBy ? exec.verifyBy.toISOString() : null,
          requiresReconciliation: exec.listing.requiresReconciliation,
        };
      });

      const derivedOutcome =
        proposal.executions.length > 0
          ? deriveProposalAggregateStatus(effectiveStatus, proposal.executions)
          : null;

      return {
        proposalId: proposal.id,
        version: proposal.version,
        status: effectiveStatus,
        expiresAt: proposal.expiresAt.toISOString(),
        itemCount: proposal.items.length,
        derivedExecutionOutcome: derivedOutcome,
        items: proposal.items.map((item) => ({
          proposalItemId: item.id,
          listingId: item.listingId,
          recommendationId: item.recommendationId,
          expectedPrice: formatIdrToString(item.expectedPrice),
          targetPrice: formatIdrToString(item.targetPrice),
          costVersion: item.costVersion,
        })),
        executions: executionDtos,
      };
    } catch (error) {
      if (isAppError(error)) {
        throw error;
      }
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async listSanitizedActivity(
    workspaceId: string,
    filter: {
      readonly proposalId?: string;
      readonly cursor?: string;
      readonly limit: number;
    },
  ): Promise<{
    readonly items: readonly SanitizedActivityItemDto[];
    readonly nextCursor: string | null;
    readonly hasMore: boolean;
  }> {
    const safeLimit = Math.min(Math.max(1, Math.trunc(filter.limit)), 50);
    const activityFilters: ActivityQueryFilters = {
      entityType: null,
      entityId: null,
      proposalId: filter.proposalId ?? null,
      executionId: null,
      agentRunId: null,
      resetEpoch: null,
    };
    const filterFingerprint = computeActivityFilterFingerprint(activityFilters);

    try {
      let parsedCursor: ActivityCursorData | null = null;
      if (filter.cursor) {
        if (UUID_REGEX.test(filter.cursor)) {
          // Backward-compatible legacy UUID cursor support, strictly tenant-scoped & filter-checked.
          const cursorRow = await this.prisma.auditLog.findUnique({
            where: { id: filter.cursor },
            select: { id: true, workspaceId: true, proposalId: true, createdAt: true },
          });
          if (
            !cursorRow ||
            cursorRow.workspaceId !== workspaceId ||
            (filter.proposalId && cursorRow.proposalId !== filter.proposalId)
          ) {
            throw new AppError({
              code: "VALIDATION_ERROR",
              message: "Cursor riwayat aktivitas tidak valid.",
              details: [{ field: "cursor", issue: "invalid_cursor" }],
            });
          }
          parsedCursor = {
            workspaceId,
            createdAt: cursorRow.createdAt,
            id: cursorRow.id,
            filterFingerprint,
          };
        } else {
          parsedCursor = decodeActivityCursor(filter.cursor, workspaceId, filterFingerprint);
        }
      }

      const page = await this.activityRepo.listActivity({
        workspaceId,
        filters: activityFilters,
        cursor: parsedCursor,
        limit: safeLimit,
      });

      const lastRow = page.rows[page.rows.length - 1];
      const nextCursor =
        page.hasMore && lastRow
          ? encodeActivityCursor({
              workspaceId,
              createdAt: lastRow.createdAt,
              id: lastRow.id,
              filterFingerprint,
            })
          : null;

      return {
        items: page.rows.map((row) => ({
          id: row.id,
          event: row.eventType,
          actorType: row.actorType,
          entityType: row.entityType,
          entityId: row.entityId,
          proposalId: row.links.proposalId,
          executionId: row.links.executionId,
          occurredAt: row.createdAt.toISOString(),
          summary: formatSanitizedActivitySummary({
            eventType: row.eventType,
            entityType: row.entityType,
            proposalVersion: row.links.proposalVersion,
            executionStatus: row.evidence?.executionStatus ?? null,
            attempts: row.attemptNumber,
            errorCode: row.evidence?.errorCode ?? null,
          }),
          attemptNumber: row.attemptNumber,
          resetEpoch: row.resetEpoch.toString(10),
          links: row.links,
          evidence: row.evidence
            ? {
                expectedPrice: row.evidence.expectedPrice,
                targetPrice: row.evidence.targetPrice,
                observedPrice: row.evidence.observedPrice,
                readBackAt: row.evidence.readBackAt ? row.evidence.readBackAt.toISOString() : null,
                providerRequestId: row.evidence.providerRequestId,
                executionStatus: row.evidence.executionStatus,
                attempts: row.evidence.attempts,
                errorCode: row.evidence.errorCode,
              }
            : null,
        })),
        nextCursor,
        hasMore: page.hasMore,
      };
    } catch (error) {
      if (isAppError(error)) {
        throw error;
      }
      throw mapPrismaErrorToAppError(error);
    }
  }
}
