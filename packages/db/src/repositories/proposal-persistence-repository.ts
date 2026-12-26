import { randomUUID } from "node:crypto";

import { Prisma, type PrismaClient } from "@prisma/client";
import {
  AppError,
  assertProposalItemsSnapshotsCurrent,
  computeExecutionCanRetry,
  DECIMAL_RATE_SCALE,
  deriveAggregateWorkspaceFreshness,
  deriveProposalAggregateStatus,
  evaluateListingProfitability,
  formatDecimalRate,
  formatIdrToString,
  formatScaledSalesUnits,
  isAppError,
  isMarginBelowThreshold,
  LOW_MARGIN_THRESHOLD_SCALED,
  MAX_EXECUTION_ATTEMPTS,
  MAX_PROPOSAL_ITEMS,
  MIN_PROPOSAL_ITEMS,
  parseCanonicalProvider,
  parseDecimalRate,
  parseProposalSource,
  PROPOSAL_MUTATION_IDEMPOTENCY_TTL_MS,
  PROPOSAL_REJECT_IDEMPOTENCY_OPERATION,
  PROPOSAL_REVISE_IDEMPOTENCY_OPERATION,
  PROPOSAL_TTL_MS,
  providerCapabilitySchema,
  rejectProposalResponseDtoSchema,
  resolveAuthoritativeConnectionFeeRate,
  resolveEffectiveProposalStatus,
  reviseProposalResponseDtoSchema,
  RISK_SENSITIVITY_DISCLAIMER,
  sumNullableMonthlyDeltas,
  type CommitRevisedProposalPersistenceInput,
  type CreatePriceRecommendationPersistenceInput,
  type CreateProposalFromRecommendationsInput,
  type CreateProposalFromRecommendationsResult,
  type DataFreshness,
  type DecimalRate,
  type ExecutionStatus,
  type IdrAmount,
  type ProductCostRecord,
  type ProposalDetailExecutionDto,
  type ProposalDetailItemDto,
  type ProposalDetailResponseDto,
  type ProposalListCursorData,
  type ProposalListItemRow,
  type ProposalPersistencePort,
  type ProposalPreReviseSnapshot,
  type ProposalSource,
  type ProposalStatus,
  type ProposalSummaryGroupVersionData,
  type ProviderCapability,
  type RejectProposalPersistenceInput,
  type RejectProposalResponseDto,
  type ReviseProposalResponseDto,
  type ReviseProposalResponseItemDto,
  type StoredProposalIdempotencyHit,
  type SummaryPersistenceData,
  type TransactionScope,
} from "@carilaba/domain";
import type { z } from "zod";

import { mapPrismaErrorToAppError } from "../errors/prisma-error-mapper";
import {
  DEFAULT_TX_OPTIONS,
  resolvePrismaClient,
  type PrismaClientOrTransaction,
} from "../unit-of-work";
import { toCurrencyCode } from "./catalog-repositories";
import {
  parsePgNumericUnits,
  PrismaPriceRecommendationRepository,
} from "./recommendation-persistence-repository";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function toNullableAuditUuid(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }
  return UUID_PATTERN.test(value) ? value : null;
}

function toRecordObject(value: Prisma.JsonValue | unknown): Record<string, unknown> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function toRecordArray(value: Prisma.JsonValue | unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter(
    (item): item is Record<string, unknown> =>
      item !== null && typeof item === "object" && !Array.isArray(item),
  );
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

function toBigIntOrNull(value: bigint | number | string | null | undefined): bigint | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "bigint") {
    return value;
  }
  return BigInt(value);
}

function formatNumeric9_6(rate: DecimalRate): string {
  return formatDecimalRate(rate, { minDecimals: 6, trimTrailingZeros: false });
}

function parseRawDecimalRate(
  raw: Prisma.Decimal | string | number | null | undefined,
  field: string,
): DecimalRate | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (Prisma.Decimal.isDecimal(raw)) {
    return parseDecimalRate(raw.toFixed(6), field);
  }
  return parseDecimalRate(String(raw), field);
}

function sortedUnique(ids: readonly string[]): string[] {
  return Array.from(new Set(ids)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

interface RawWorkspaceFenceRow {
  id: string;
  reset_state: string;
  reset_epoch: bigint | string;
}

interface RawLatestProductCostRow {
  id: string;
  workspace_id: string;
  product_id: string;
  version: number;
  cogs: bigint | string | null;
  packaging: bigint | string | null;
  seller_discount: bigint | string | null;
  ads_per_unit: bigint | string | null;
  returns_per_unit: bigint | string | null;
  other_fixed_per_unit: bigint | string | null;
  completeness: ProductCostRecord["completeness"];
  source: unknown;
  assumptions: unknown;
  currency_code: string;
  created_by: string | null;
  created_at: Date;
}

interface RawActiveReservationRow {
  id: string;
  listing_id: string;
  holder_type: "PROPOSAL" | "EXECUTION";
  proposal_id: string | null;
  execution_id: string | null;
  reason: string;
}

interface RawLockedProposalRow {
  id: string;
  workspace_id: string;
  proposal_group_id: string;
  version: number;
  status: ProposalStatus;
  source: string;
  created_by: string | null;
  agent_run_id: string | null;
  supersedes_id: string | null;
  expires_at: Date;
  reset_epoch: bigint | string;
}

interface RawLockedAgentRunRow {
  id: string;
  mode: "FIXED" | "AGENT";
  status: string;
}

function mapRawCostRow(row: RawLatestProductCostRow): ProductCostRecord {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    productId: row.product_id,
    version: row.version,
    cogs: toBigIntOrNull(row.cogs),
    packaging: toBigIntOrNull(row.packaging),
    sellerDiscount: toBigIntOrNull(row.seller_discount),
    adsPerUnit: toBigIntOrNull(row.ads_per_unit),
    returnsPerUnit: toBigIntOrNull(row.returns_per_unit),
    otherFixedPerUnit: toBigIntOrNull(row.other_fixed_per_unit),
    completeness: row.completeness,
    source: toRecordObject(row.source),
    assumptions: toRecordObject(row.assumptions),
    currencyCode: toCurrencyCode(row.currency_code),
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

/**
 * Tenant-scoped PostgreSQL/Prisma persistence repository for CORE-09 proposal lifecycle,
 * atomic multi-listing revise, reject, active listing reservations, and summary reads
 * (`ADR-010`, `DG-2.3`, `DG-2.4`).
 */
export class PrismaProposalLifecycleRepository implements ProposalPersistencePort {
  private readonly prisma: PrismaClient;
  private readonly recommendationRepo: PrismaPriceRecommendationRepository;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
    this.recommendationRepo = new PrismaPriceRecommendationRepository(prisma);
  }

  private async lockAndVerifyActiveWorkspace(
    client: PrismaClientOrTransaction,
    workspaceId: string,
    expectedResetEpoch: bigint,
  ): Promise<void> {
    const rows = await client.$queryRaw<RawWorkspaceFenceRow[]>(Prisma.sql`
      SELECT id, reset_state::text AS reset_state, reset_epoch
      FROM workspaces
      WHERE id = ${workspaceId}::uuid
      FOR SHARE
    `);

    const ws = rows[0];
    if (!ws) {
      throw new AppError({
        code: "NOT_FOUND",
        message: "Workspace tidak ditemukan.",
      });
    }

    if (ws.reset_state === "RESET_FAILED") {
      throw new AppError({
        code: "RESET_FAILED",
        message:
          "Workspace berada dalam status RESET_FAILED. Selesaikan pemulihan reset terlebih dahulu.",
      });
    }

    if (ws.reset_state !== "ACTIVE") {
      throw new AppError({
        code: "RESET_BUSY",
        message: "Workspace sedang dalam proses reset. Mutasi bisnis sementara diblokir.",
      });
    }

    if (BigInt(ws.reset_epoch) !== expectedResetEpoch) {
      throw new AppError({
        code: "RESET_EPOCH_MISMATCH",
        message: "Sesi data workspace telah diperbarui oleh reset. Muat ulang data terbaru.",
      });
    }
  }

  private async loadLatestProductCostsMap(
    client: PrismaClientOrTransaction,
    workspaceId: string,
    productIds: readonly string[],
    options: { readonly skipInvalidCurrency?: boolean } = {},
  ): Promise<Map<string, ProductCostRecord>> {
    const map = new Map<string, ProductCostRecord>();
    if (productIds.length === 0) {
      return map;
    }

    const sortedProductIds = sortedUnique(productIds);
    const rows = await client.$queryRaw<RawLatestProductCostRow[]>(Prisma.sql`
      SELECT DISTINCT ON (product_id)
        id,
        workspace_id,
        product_id,
        version,
        cogs,
        packaging,
        seller_discount,
        ads_per_unit,
        returns_per_unit,
        other_fixed_per_unit,
        completeness,
        source,
        assumptions,
        currency_code,
        created_by,
        created_at
      FROM product_costs
      WHERE workspace_id = ${workspaceId}::uuid
        AND product_id IN (${Prisma.join(sortedProductIds.map((id) => Prisma.sql`${id}::uuid`))})
      ORDER BY product_id ASC, version DESC
    `);

    for (const row of rows) {
      if (options.skipInvalidCurrency) {
        try {
          map.set(row.product_id, mapRawCostRow(row));
        } catch {
          // Corrupted non-IDR cost row skipped safely in summary read counters
        }
      } else {
        map.set(row.product_id, mapRawCostRow(row));
      }
    }
    return map;
  }

  private async appendAuditLog(
    client: PrismaClientOrTransaction,
    input: {
      readonly workspaceId: string;
      readonly actorType: "USER" | "SYSTEM";
      readonly actorId: string | null;
      readonly event: string;
      readonly entityType: string;
      readonly entityId: string;
      readonly proposalId: string | null;
      readonly version: number | null;
      readonly correlationId: string;
      readonly resetEpoch: bigint;
      readonly payloadRedacted: Record<string, unknown>;
    },
  ): Promise<void> {
    await client.auditLog.create({
      data: {
        workspaceId: input.workspaceId,
        actorType: input.actorType,
        actorId: input.actorId,
        event: input.event,
        entityType: input.entityType,
        entityId: input.entityId,
        proposalId: input.proposalId,
        executionId: null,
        version: input.version,
        correlationId: toNullableAuditUuid(input.correlationId),
        resetEpoch: input.resetEpoch,
        payloadRedacted: input.payloadRedacted as Prisma.InputJsonValue,
      },
    });
  }

  public async findIdempotencyRecord<TResponse>(
    workspaceId: string,
    operation: string,
    idempotencyKey: string,
    schema: z.ZodType<TResponse>,
    tx?: TransactionScope,
  ): Promise<StoredProposalIdempotencyHit<TResponse> | null> {
    const client = resolvePrismaClient(this.prisma, tx);
    try {
      const row = await client.idempotencyRecord.findUnique({
        where: {
          workspaceId_operation_idempotencyKey: {
            workspaceId,
            operation,
            idempotencyKey,
          },
        },
        select: {
          requestHash: true,
          status: true,
          responseSnapshot: true,
        },
      });

      if (!row) {
        return null;
      }

      const parsed = schema.safeParse(row.responseSnapshot);
      const normalizedStatus: StoredProposalIdempotencyHit<TResponse>["status"] =
        row.status === "COMPLETED"
          ? "COMPLETED"
          : row.status === "IN_PROGRESS"
            ? "IN_PROGRESS"
            : "FAILED";
      return {
        requestHash: row.requestHash,
        status: normalizedStatus,
        responseSnapshot: parsed.success ? parsed.data : null,
      };
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  private async saveIdempotencyRecord(
    client: PrismaClientOrTransaction,
    input: {
      readonly workspaceId: string;
      readonly actorId: string;
      readonly operation: string;
      readonly idempotencyKey: string;
      readonly requestHash: string;
      readonly resourceId: string;
      readonly responseSnapshot: unknown;
      readonly completedAt: Date;
    },
  ): Promise<void> {
    try {
      await client.idempotencyRecord.create({
        data: {
          workspaceId: input.workspaceId,
          actorId: input.actorId,
          operation: input.operation,
          idempotencyKey: input.idempotencyKey,
          requestHash: input.requestHash,
          status: "COMPLETED",
          resourceType: "Proposal",
          resourceId: input.resourceId,
          responseSnapshot: input.responseSnapshot as Prisma.InputJsonValue,
          createdAt: input.completedAt,
          expiresAt: new Date(input.completedAt.getTime() + PROPOSAL_MUTATION_IDEMPOTENCY_TTL_MS),
          completedAt: input.completedAt,
        },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw new AppError({
          code: "IDEMPOTENCY_CONFLICT",
          message: "Idempotency-Key telah digunakan oleh permintaan lain secara bersamaan.",
        });
      }
      throw error;
    }
  }

  public async expireProposalIfPastDeadline(
    workspaceId: string,
    proposalId: string,
    actorId: string,
    expectedResetEpoch: bigint,
    correlationId: string,
    now: Date,
  ): Promise<{ readonly found: boolean; readonly isExpired: boolean }> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.lockAndVerifyActiveWorkspace(tx, workspaceId, expectedResetEpoch);

        const rows = await tx.$queryRaw<RawLockedProposalRow[]>(Prisma.sql`
          SELECT
            id,
            workspace_id,
            proposal_group_id,
            version,
            status,
            source,
            created_by,
            agent_run_id,
            supersedes_id,
            expires_at,
            reset_epoch
          FROM proposals
          WHERE workspace_id = ${workspaceId}::uuid
            AND id = ${proposalId}::uuid
          FOR UPDATE
        `);

        const proposal = rows[0];
        if (!proposal) {
          return { found: false, isExpired: false };
        }

        if (BigInt(proposal.reset_epoch) !== expectedResetEpoch) {
          return { found: true, isExpired: false };
        }

        if (proposal.status === "EXPIRED") {
          return { found: true, isExpired: true };
        }

        if (proposal.status === "PENDING" && proposal.expires_at.getTime() <= now.getTime()) {
          await tx.proposal.update({
            where: {
              workspaceId_id: { workspaceId, id: proposalId },
            },
            data: {
              status: "EXPIRED",
              updatedAt: now,
            },
          });

          await tx.listingReservation.updateMany({
            where: {
              workspaceId,
              holderType: "PROPOSAL",
              proposalId,
              releasedAt: null,
            },
            data: {
              releasedAt: now,
              releaseReason: "EXPIRED",
            },
          });

          await this.appendAuditLog(tx, {
            workspaceId,
            actorType: "SYSTEM",
            actorId: null,
            event: "PROPOSAL_EXPIRED",
            entityType: "Proposal",
            entityId: proposalId,
            proposalId,
            version: proposal.version,
            correlationId,
            resetEpoch: expectedResetEpoch,
            payloadRedacted: {
              triggeredByActorId: actorId,
              expiresAt: proposal.expires_at.toISOString(),
              expiredAt: now.toISOString(),
            },
          });

          return { found: true, isExpired: true };
        }

        return { found: true, isExpired: false };
      }, DEFAULT_TX_OPTIONS);
    } catch (error) {
      if (isAppError(error)) {
        throw error;
      }
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async createProposalFromRecommendations(
    input: CreateProposalFromRecommendationsInput,
    tx: TransactionScope,
  ): Promise<CreateProposalFromRecommendationsResult> {
    const client = resolvePrismaClient(this.prisma, tx);

    if (
      input.recommendationIds.length < MIN_PROPOSAL_ITEMS ||
      input.recommendationIds.length > MAX_PROPOSAL_ITEMS
    ) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: `Usulan harus memuat antara ${MIN_PROPOSAL_ITEMS} hingga ${MAX_PROPOSAL_ITEMS} rekomendasi.`,
        details: [{ field: "recommendationIds", issue: "invalid_item_count" }],
      });
    }

    const uniqueRecIds = sortedUnique(input.recommendationIds);
    if (uniqueRecIds.length !== input.recommendationIds.length) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "Daftar recommendationIds tidak boleh mengandung duplikat.",
        details: [{ field: "recommendationIds", issue: "duplicate_recommendation_id" }],
      });
    }

    try {
      await this.lockAndVerifyActiveWorkspace(client, input.workspaceId, input.expectedResetEpoch);

      let resolvedSource: ProposalSource = input.source ?? "FORM";

      if (input.agentRunId !== null) {
        const runRows = await client.$queryRaw<RawLockedAgentRunRow[]>(Prisma.sql`
          SELECT id, mode, status::text AS status
          FROM agent_runs
          WHERE workspace_id = ${input.workspaceId}::uuid
            AND id = ${input.agentRunId}::uuid
          FOR UPDATE
        `);
        const runRow = runRows[0];
        if (!runRow) {
          throw new AppError({
            code: "NOT_FOUND",
            message: "Agent run terkait usulan tidak ditemukan pada workspace ini.",
          });
        }
        if (runRow.status !== "RUNNING") {
          throw new AppError({
            code: "VERSION_CONFLICT",
            message:
              "Agent run sudah tidak berada dalam status aktif (RUNNING); pembuatan draf usulan dibatalkan.",
          });
        }
        if (input.source === null) {
          resolvedSource = runRow.mode === "AGENT" ? "AGENT" : "FIXED_FLOW";
        }
      }

      // Unlocked discovery read first so we acquire locks strictly in canonical deadlock-free order:
      // workspaces (FOR SHARE) -> agent_runs -> proposals -> products -> marketplace_connections
      // -> marketplace_listings -> price_recommendations -> listing_reservations (`PHE-A01`).
      const discoveredRecs = await client.priceRecommendation.findMany({
        where: {
          workspaceId: input.workspaceId,
          id: { in: uniqueRecIds },
        },
        select: {
          id: true,
          listingId: true,
          productId: true,
        },
      });

      if (discoveredRecs.length !== uniqueRecIds.length) {
        throw new AppError({
          code: "NOT_FOUND",
          message: "Sebagian atau seluruh rekomendasi tidak ditemukan pada workspace ini.",
        });
      }

      const targetListingIds = sortedUnique(discoveredRecs.map((r) => r.listingId));
      const targetProductIds = sortedUnique(discoveredRecs.map((r) => r.productId));

      const discoveredReservations = await client.listingReservation.findMany({
        where: {
          workspaceId: input.workspaceId,
          listingId: { in: targetListingIds },
          releasedAt: null,
        },
        select: {
          holderType: true,
          proposalId: true,
        },
      });

      const discoveredCompetingProposalIds = sortedUnique(
        discoveredReservations
          .filter((r) => r.holderType === "PROPOSAL" && r.proposalId !== null)
          .map((r) => r.proposalId as string),
      );

      // Step 1 of canonical lock order: lock competing proposals BEFORE products/connections/listings/reservations
      const lockedCompetingProposalsById = new Map<string, RawLockedProposalRow>();
      let competingProposalListingIds: string[] = [];
      if (discoveredCompetingProposalIds.length > 0) {
        const competingProposals = await client.$queryRaw<RawLockedProposalRow[]>(Prisma.sql`
          SELECT
            id,
            workspace_id,
            proposal_group_id,
            version,
            status,
            source,
            created_by,
            agent_run_id,
            supersedes_id,
            expires_at,
            reset_epoch
          FROM proposals
          WHERE workspace_id = ${input.workspaceId}::uuid
            AND id IN (${Prisma.join(discoveredCompetingProposalIds.map((id) => Prisma.sql`${id}::uuid`))})
          ORDER BY id ASC
          FOR UPDATE
        `);
        for (const holder of competingProposals) {
          lockedCompetingProposalsById.set(holder.id, holder);
        }

        const competingReservations = await client.listingReservation.findMany({
          where: {
            workspaceId: input.workspaceId,
            holderType: "PROPOSAL",
            proposalId: { in: discoveredCompetingProposalIds },
            releasedAt: null,
          },
          select: { listingId: true },
        });
        competingProposalListingIds = sortedUnique(competingReservations.map((r) => r.listingId));
      }

      // Step 2: lock products -> connections -> listings -> price_recommendations in deterministic order
      await client.$queryRaw(Prisma.sql`
        SELECT id
        FROM products
        WHERE workspace_id = ${input.workspaceId}::uuid
          AND id IN (${Prisma.join(targetProductIds.map((id) => Prisma.sql`${id}::uuid`))})
        ORDER BY id ASC
        FOR UPDATE
      `);

      const preListings = await client.marketplaceListing.findMany({
        where: {
          workspaceId: input.workspaceId,
          id: { in: targetListingIds },
        },
        select: { id: true, connectionId: true },
      });

      if (preListings.length !== targetListingIds.length) {
        throw new AppError({
          code: "NOT_FOUND",
          message: "Listing target tidak ditemukan pada workspace ini.",
        });
      }

      const targetConnectionIds = sortedUnique(preListings.map((l) => l.connectionId));
      await client.$queryRaw(Prisma.sql`
        SELECT id
        FROM marketplace_connections
        WHERE workspace_id = ${input.workspaceId}::uuid
          AND id IN (${Prisma.join(targetConnectionIds.map((id) => Prisma.sql`${id}::uuid`))})
        ORDER BY id ASC
        FOR UPDATE
      `);

      await client.$queryRaw(Prisma.sql`
        SELECT id
        FROM marketplace_listings
        WHERE workspace_id = ${input.workspaceId}::uuid
          AND id IN (${Prisma.join(targetListingIds.map((id) => Prisma.sql`${id}::uuid`))})
        ORDER BY id ASC
        FOR UPDATE
      `);

      await client.$queryRaw(Prisma.sql`
        SELECT id
        FROM price_recommendations
        WHERE workspace_id = ${input.workspaceId}::uuid
          AND id IN (${Prisma.join(uniqueRecIds.map((id) => Prisma.sql`${id}::uuid`))})
        ORDER BY id ASC
        FOR UPDATE
      `);

      const [
        recommendations,
        existingProposalItems,
        products,
        connections,
        listings,
        latestCostByProductId,
      ] = await Promise.all([
        client.priceRecommendation.findMany({
          where: {
            workspaceId: input.workspaceId,
            id: { in: uniqueRecIds },
          },
        }),
        // Enforce DG-2.4 UNIQUE (workspace_id, recommendation_id) cleanly with domain error
        client.proposalItem.findMany({
          where: {
            workspaceId: input.workspaceId,
            recommendationId: { in: uniqueRecIds },
          },
          select: { recommendationId: true },
        }),
        client.product.findMany({
          where: { workspaceId: input.workspaceId, id: { in: targetProductIds } },
        }),
        client.marketplaceConnection.findMany({
          where: { workspaceId: input.workspaceId, id: { in: targetConnectionIds } },
        }),
        client.marketplaceListing.findMany({
          where: { workspaceId: input.workspaceId, id: { in: targetListingIds } },
        }),
        this.loadLatestProductCostsMap(client, input.workspaceId, targetProductIds),
      ]);

      if (recommendations.length !== uniqueRecIds.length) {
        throw new AppError({
          code: "NOT_FOUND",
          message: "Sebagian atau seluruh rekomendasi tidak ditemukan pada workspace ini.",
        });
      }

      const recById = new Map(recommendations.map((r) => [r.id, r]));
      const orderedRecs = input.recommendationIds.map((id) => recById.get(id)!);

      // Verify post-lock recommendation invariants before touching any competing proposal
      const seenListingIds = new Set<string>();
      for (const rec of orderedRecs) {
        if (input.agentRunId !== null && rec.agentRunId !== input.agentRunId) {
          throw new AppError({
            code: "STALE_DATA",
            message: "Rekomendasi tidak berasal dari Agent run yang sedang aktif.",
            details: [{ field: "recommendationIds", issue: "recommendation_run_mismatch" }],
          });
        }
        if (seenListingIds.has(rec.listingId)) {
          throw new AppError({
            code: "VALIDATION_ERROR",
            message: "Satu usulan tidak boleh memuat dua rekomendasi untuk listing yang sama.",
            details: [{ field: "recommendationIds", issue: "duplicate_listing_id" }],
          });
        }
        seenListingIds.add(rec.listingId);

        if (rec.expiresAt !== null && rec.expiresAt.getTime() <= input.now.getTime()) {
          throw new AppError({
            code: "EXPIRED",
            message: "Rekomendasi telah kedaluwarsa. Hitung ulang rekomendasi terlebih dahulu.",
          });
        }
        if (rec.status !== "READY") {
          throw new AppError({
            code: "STALE_DATA",
            message: "Rekomendasi sudah tidak berlaku (stale). Hitung ulang rekomendasi terbaru.",
            details: [{ field: "recommendationIds", issue: "recommendation_not_ready" }],
          });
        }
        if (rec.expectedPrice === rec.targetPrice) {
          throw new AppError({
            code: "VALIDATION_ERROR",
            message:
              "Harga target sama dengan harga listing saat ini; tidak ada perubahan harga untuk diusulkan.",
            details: [{ field: "recommendationIds", issue: "noop_price_change" }],
          });
        }

        // Defense-in-depth resetEpoch provenance fence (`PHE-A09`)
        if (
          rec.inputProvenance !== null &&
          typeof rec.inputProvenance === "object" &&
          !Array.isArray(rec.inputProvenance) &&
          "resetEpoch" in rec.inputProvenance
        ) {
          const rawEpoch = (rec.inputProvenance as Record<string, unknown>).resetEpoch;
          if (rawEpoch !== undefined && rawEpoch !== null) {
            let parsedEpoch: bigint;
            try {
              parsedEpoch = BigInt(
                typeof rawEpoch === "bigint" ||
                  typeof rawEpoch === "number" ||
                  typeof rawEpoch === "string"
                  ? rawEpoch
                  : "invalid",
              );
            } catch {
              throw new AppError({
                code: "RESET_EPOCH_MISMATCH",
                message:
                  "Rekomendasi memiliki metadata reset epoch tidak valid. Hitung ulang rekomendasi dari data terbaru.",
              });
            }
            if (parsedEpoch !== input.expectedResetEpoch) {
              throw new AppError({
                code: "RESET_EPOCH_MISMATCH",
                message:
                  "Rekomendasi berasal dari sesi data sebelum reset. Hitung ulang rekomendasi dari data terbaru.",
              });
            }
          }
        }
      }

      if (existingProposalItems.length > 0) {
        throw new AppError({
          code: "VERSION_CONFLICT",
          message:
            "Rekomendasi sudah pernah digunakan pada usulan lain. Hitung rekomendasi baru terlebih dahulu.",
        });
      }

      const productById = new Map(products.map((p) => [p.id, p]));
      const connectionById = new Map(connections.map((c) => [c.id, c]));
      const listingById = new Map(listings.map((l) => [l.id, l]));

      // Validate live snapshot freshness, capability, and reconciliation quarantine
      for (const rec of orderedRecs) {
        const product = productById.get(rec.productId);
        const listing = listingById.get(rec.listingId);
        if (!product || product.status !== "ACTIVE" || !listing) {
          throw new AppError({
            code: "STALE_DATA",
            message: "Produk atau listing terkait rekomendasi sudah tidak aktif.",
          });
        }
        if (listing.productId !== rec.productId) {
          throw new AppError({
            code: "STALE_DATA",
            message: "Relasi produk pada listing tidak lagi cocok dengan rekomendasi.",
            details: [{ field: "recommendationIds", issue: "listing_product_mismatch" }],
          });
        }

        const connection = connectionById.get(listing.connectionId);
        if (!connection || connection.status !== "CONNECTED") {
          throw new AppError({
            code: "CAPABILITY_UNAVAILABLE",
            message: "Koneksi marketplace tidak aktif untuk membuat usulan perubahan harga.",
          });
        }

        const capabilities = parseCapabilities(connection.capabilities);
        if (!capabilities.includes("UPDATE_PRICE") || !capabilities.includes("GET_PRICE")) {
          throw new AppError({
            code: "CAPABILITY_UNAVAILABLE",
            message:
              "Koneksi marketplace harus mendukung capability UPDATE_PRICE dan GET_PRICE untuk membuat usulan perubahan harga.",
          });
        }

        const latestCost = latestCostByProductId.get(product.id) ?? null;
        if (!latestCost || latestCost.completeness === "INCOMPLETE" || latestCost.cogs === null) {
          throw new AppError({
            code: "COST_INCOMPLETE",
            message:
              "Konfigurasi biaya produk belum lengkap. Lengkapi biaya sebelum membuat usulan.",
          });
        }
        if (latestCost.version !== rec.costVersion) {
          throw new AppError({
            code: "STALE_DATA",
            message:
              "Versi biaya produk telah berubah sejak rekomendasi dibuat. Hitung ulang rekomendasi.",
          });
        }

        const connFeeRate = parseRawDecimalRate(connection.feeRate, "connection.feeRate");
        const authoritativeFee = resolveAuthoritativeConnectionFeeRate(
          {
            id: connection.id,
            workspaceId: connection.workspaceId,
            feeRate: connFeeRate,
          },
          input.workspaceId,
        );
        const recFeeRate = parseDecimalRate(rec.feeRate.toFixed(6), "recommendation.feeRate");
        if (authoritativeFee.scaled !== recFeeRate.scaled) {
          throw new AppError({
            code: "STALE_DATA",
            message:
              "Fee rate koneksi telah berubah sejak rekomendasi dibuat. Hitung ulang rekomendasi.",
          });
        }

        if (listing.requiresReconciliation) {
          throw new AppError({
            code: "LISTING_BUSY",
            message:
              "Listing sedang dikarantina menunggu rekonsiliasi status eksekusi sebelumnya dan tidak dapat diusulkan.",
          });
        }
        if (
          listing.status !== "ACTIVE" ||
          listing.price === null ||
          listing.freshness !== "FRESH"
        ) {
          throw new AppError({
            code: "STALE_DATA",
            message:
              "Snapshot listing tidak aktif atau tidak FRESH. Sinkronkan ulang sebelum membuat usulan.",
          });
        }
        if (listing.version !== rec.snapshotVersion) {
          throw new AppError({
            code: "STALE_DATA",
            message:
              "Versi snapshot listing telah berubah sejak rekomendasi dibuat. Hitung ulang rekomendasi.",
          });
        }
        if (listing.price !== rec.expectedPrice) {
          throw new AppError({
            code: "STALE_PRICE",
            message:
              "Harga listing saat ini telah berubah sejak rekomendasi dibuat. Hitung ulang rekomendasi.",
          });
        }
      }

      // Lock active listing reservations across union of target + competing proposals' listings (`DG-2.3` / `R05` / `PHE-A01`)
      const allReservationLockListingIds = sortedUnique([
        ...targetListingIds,
        ...competingProposalListingIds,
      ]);
      const targetListingIdSet = new Set(targetListingIds);
      const activeReservations = await client.$queryRaw<RawActiveReservationRow[]>(Prisma.sql`
        SELECT id, listing_id, holder_type, proposal_id, execution_id, reason::text AS reason
        FROM listing_reservations
        WHERE workspace_id = ${input.workspaceId}::uuid
          AND listing_id IN (${Prisma.join(allReservationLockListingIds.map((id) => Prisma.sql`${id}::uuid`))})
          AND released_at IS NULL
        ORDER BY listing_id ASC
        FOR UPDATE
      `);

      const competingProposalIdsToSupersede = new Set<string>();
      for (const res of activeReservations) {
        if (!targetListingIdSet.has(res.listing_id)) {
          continue;
        }
        if (res.holder_type === "EXECUTION") {
          throw new AppError({
            code: "LISTING_BUSY",
            message:
              "Listing sedang memiliki eksekusi aktif, retry eligible, atau karantina rekonsiliasi. Tunggu hingga selesai sebelum membuat usulan baru.",
          });
        }
        if (res.holder_type === "PROPOSAL" && res.proposal_id) {
          // If a brand-new competing proposal raced in AFTER our canonical `proposals` lock phase,
          // NEVER acquire an out-of-order `proposals` lock; fail cleanly with 409 LISTING_BUSY (`PHE-A01`).
          if (!lockedCompetingProposalsById.has(res.proposal_id)) {
            throw new AppError({
              code: "LISTING_BUSY",
              message:
                "Listing sedang diproses oleh usulan lain secara bersamaan. Muat ulang lalu coba lagi.",
            });
          }
          competingProposalIdsToSupersede.add(res.proposal_id);
        }
      }

      // All validations passed! Now supersede/expire ALREADY-LOCKED competing PENDING proposals
      // and release ALL their reservations (already locked in ascending listing_id order).
      const supersededProposalIds: string[] = [];
      if (competingProposalIdsToSupersede.size > 0) {
        const sortedCompetingIds = sortedUnique(Array.from(competingProposalIdsToSupersede));
        for (const competingId of sortedCompetingIds) {
          const holder = lockedCompetingProposalsById.get(competingId);
          if (!holder) {
            continue;
          }
          if (holder.status !== "PENDING") {
            // Release any stale reservation pointing to a non-PENDING proposal defensively
            await client.listingReservation.updateMany({
              where: {
                workspaceId: input.workspaceId,
                holderType: "PROPOSAL",
                proposalId: holder.id,
                releasedAt: null,
              },
              data: {
                releasedAt: input.now,
                releaseReason: holder.status === "EXPIRED" ? "EXPIRED" : "SUPERSEDED",
              },
            });
            continue;
          }

          const isHolderExpired = holder.expires_at.getTime() <= input.now.getTime();
          const nextStatus: ProposalStatus = isHolderExpired ? "EXPIRED" : "SUPERSEDED";
          const releaseReason = isHolderExpired ? "EXPIRED" : "SUPERSEDED";

          await client.proposal.update({
            where: {
              workspaceId_id: { workspaceId: input.workspaceId, id: holder.id },
            },
            data: {
              status: nextStatus,
              updatedAt: input.now,
            },
          });

          // Release ALL active reservations of the superseded/expired proposal so no non-overlapping listing is orphaned
          await client.listingReservation.updateMany({
            where: {
              workspaceId: input.workspaceId,
              holderType: "PROPOSAL",
              proposalId: holder.id,
              releasedAt: null,
            },
            data: {
              releasedAt: input.now,
              releaseReason,
            },
          });

          if (!isHolderExpired) {
            supersededProposalIds.push(holder.id);
          }

          await this.appendAuditLog(client, {
            workspaceId: input.workspaceId,
            actorType: isHolderExpired ? "SYSTEM" : "USER",
            actorId: isHolderExpired ? null : input.actorId,
            event: isHolderExpired ? "PROPOSAL_EXPIRED" : "PROPOSAL_SUPERSEDED",
            entityType: "Proposal",
            entityId: holder.id,
            proposalId: holder.id,
            version: holder.version,
            correlationId: input.correlationId,
            resetEpoch: input.expectedResetEpoch,
            payloadRedacted: {
              reason: isHolderExpired ? "EXPIRED_ON_NEW_PROPOSAL" : "SUPERSEDED_BY_NEW_PROPOSAL",
            },
          });
        }
      }

      const proposalId = randomUUID();
      const proposalGroupId = randomUUID();
      const expiresAt = new Date(input.now.getTime() + PROPOSAL_TTL_MS);
      const impactSummary = sumNullableMonthlyDeltas(
        orderedRecs.map((rec) => ({ monthlyDelta: rec.monthlyDelta })),
      );

      await client.proposal.create({
        data: {
          id: proposalId,
          workspaceId: input.workspaceId,
          proposalGroupId,
          version: 1,
          status: "PENDING",
          source: resolvedSource,
          createdBy: input.actorId,
          agentRunId: input.agentRunId,
          supersedesId: null,
          expiresAt,
          resetEpoch: input.expectedResetEpoch,
          summary: {
            potentialMonthlyDelta: impactSummary.sum,
            excludedWithoutValidVolumeCount: impactSummary.excludedWithoutValidVolumeCount,
            currencyCode: "IDR",
          },
          createdAt: input.now,
          updatedAt: input.now,
        },
      });

      for (const rec of orderedRecs) {
        const proposalItemId = randomUUID();
        await client.proposalItem.create({
          data: {
            id: proposalItemId,
            workspaceId: input.workspaceId,
            proposalId,
            recommendationId: rec.id,
            listingId: rec.listingId,
            expectedPrice: rec.expectedPrice,
            targetPrice: rec.targetPrice,
            costVersion: rec.costVersion,
            snapshotVersion: rec.snapshotVersion,
            effectiveFeeRate: rec.feeRate,
            createdAt: input.now,
          },
        });

        await client.listingReservation.create({
          data: {
            workspaceId: input.workspaceId,
            listingId: rec.listingId,
            holderType: "PROPOSAL",
            proposalId,
            proposalItemId,
            executionId: null,
            reason: "PENDING_PROPOSAL",
            resetEpoch: input.expectedResetEpoch,
            acquiredAt: input.now,
          },
        });
      }

      await this.appendAuditLog(client, {
        workspaceId: input.workspaceId,
        actorType: "USER",
        actorId: input.actorId,
        event: "PROPOSAL_CREATED",
        entityType: "Proposal",
        entityId: proposalId,
        proposalId,
        version: 1,
        correlationId: input.correlationId,
        resetEpoch: input.expectedResetEpoch,
        payloadRedacted: {
          proposalGroupId,
          source: resolvedSource,
          agentRunId: input.agentRunId,
          itemCount: orderedRecs.length,
          expiresAt: expiresAt.toISOString(),
          supersededProposalIds,
          externalWritesTriggered: 0,
        },
      });

      return {
        proposalId,
        proposalGroupId,
        version: 1,
        itemCount: orderedRecs.length,
        expiresAt,
        status: "PENDING",
        supersededProposalIds,
      };
    } catch (error) {
      if (isAppError(error)) {
        throw error;
      }
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async rejectProposal(
    input: RejectProposalPersistenceInput,
    tx: TransactionScope,
  ): Promise<RejectProposalResponseDto> {
    const client = resolvePrismaClient(this.prisma, tx);

    try {
      if (input.idempotencyKey && input.requestHash) {
        const existing = await this.findIdempotencyRecord(
          input.workspaceId,
          PROPOSAL_REJECT_IDEMPOTENCY_OPERATION,
          input.idempotencyKey,
          rejectProposalResponseDtoSchema,
          tx,
        );
        if (existing) {
          if (existing.requestHash !== input.requestHash) {
            throw new AppError({
              code: "IDEMPOTENCY_CONFLICT",
              message: "Idempotency-Key telah digunakan untuk permintaan penolakan yang berbeda.",
            });
          }
          if (existing.status === "COMPLETED" && existing.responseSnapshot) {
            return existing.responseSnapshot;
          }
        }
      }

      await this.lockAndVerifyActiveWorkspace(client, input.workspaceId, input.expectedResetEpoch);

      const rows = await client.$queryRaw<RawLockedProposalRow[]>(Prisma.sql`
        SELECT
          id,
          workspace_id,
          proposal_group_id,
          version,
          status,
          source,
          created_by,
          agent_run_id,
          supersedes_id,
          expires_at,
          reset_epoch
        FROM proposals
        WHERE workspace_id = ${input.workspaceId}::uuid
          AND id = ${input.proposalId}::uuid
        FOR UPDATE
      `);

      const proposal = rows[0];
      if (!proposal) {
        throw new AppError({
          code: "NOT_FOUND",
          message: "Usulan tidak ditemukan pada workspace ini.",
        });
      }

      // Re-check idempotency AFTER acquiring row lock so concurrent identical retries replay cleanly
      if (input.idempotencyKey && input.requestHash) {
        const existingAfterLock = await this.findIdempotencyRecord(
          input.workspaceId,
          PROPOSAL_REJECT_IDEMPOTENCY_OPERATION,
          input.idempotencyKey,
          rejectProposalResponseDtoSchema,
          tx,
        );
        if (existingAfterLock) {
          if (existingAfterLock.requestHash !== input.requestHash) {
            throw new AppError({
              code: "IDEMPOTENCY_CONFLICT",
              message: "Idempotency-Key telah digunakan untuk permintaan penolakan yang berbeda.",
            });
          }
          if (existingAfterLock.status === "COMPLETED" && existingAfterLock.responseSnapshot) {
            return existingAfterLock.responseSnapshot;
          }
        }
      }

      if (BigInt(proposal.reset_epoch) !== input.expectedResetEpoch) {
        throw new AppError({
          code: "RESET_EPOCH_MISMATCH",
          message: "Usulan berasal dari sesi data sebelum reset dan tidak dapat ditolak.",
        });
      }

      if (proposal.version !== input.version) {
        throw new AppError({
          code: "VERSION_CONFLICT",
          message: "Versi usulan tidak cocok. Muat ulang usulan terbaru terlebih dahulu.",
        });
      }

      if (
        proposal.status === "EXPIRED" ||
        (proposal.status === "PENDING" && proposal.expires_at.getTime() <= input.now.getTime())
      ) {
        throw new AppError({
          code: "EXPIRED",
          message: "Masa berlaku usulan telah habis.",
        });
      }

      if (proposal.status !== "PENDING") {
        throw new AppError({
          code: "VERSION_CONFLICT",
          message: "Usulan sudah diputuskan dan tidak lagi berstatus PENDING.",
        });
      }

      await client.proposal.update({
        where: {
          workspaceId_id: { workspaceId: input.workspaceId, id: proposal.id },
        },
        data: {
          status: "REJECTED",
          updatedAt: input.now,
        },
      });

      await client.listingReservation.updateMany({
        where: {
          workspaceId: input.workspaceId,
          holderType: "PROPOSAL",
          proposalId: proposal.id,
          releasedAt: null,
        },
        data: {
          releasedAt: input.now,
          releaseReason: "REJECTED",
        },
      });

      const response: RejectProposalResponseDto = {
        proposalId: proposal.id,
        version: proposal.version,
        status: "REJECTED",
        rejectedAt: input.now.toISOString(),
      };

      await this.appendAuditLog(client, {
        workspaceId: input.workspaceId,
        actorType: "USER",
        actorId: input.actorId,
        event: "PROPOSAL_REJECTED",
        entityType: "Proposal",
        entityId: proposal.id,
        proposalId: proposal.id,
        version: proposal.version,
        correlationId: input.correlationId,
        resetEpoch: input.expectedResetEpoch,
        payloadRedacted: {
          proposalGroupId: proposal.proposal_group_id,
          rejectedAt: response.rejectedAt,
          externalWritesTriggered: 0,
        },
      });

      if (input.idempotencyKey && input.requestHash) {
        await this.saveIdempotencyRecord(client, {
          workspaceId: input.workspaceId,
          actorId: input.actorId,
          operation: PROPOSAL_REJECT_IDEMPOTENCY_OPERATION,
          idempotencyKey: input.idempotencyKey,
          requestHash: input.requestHash,
          resourceId: proposal.id,
          responseSnapshot: response,
          completedAt: input.now,
        });
      }

      return response;
    } catch (error) {
      if (isAppError(error)) {
        throw error;
      }
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async loadPreReviseSnapshot(
    workspaceId: string,
    proposalId: string,
  ): Promise<ProposalPreReviseSnapshot | null> {
    try {
      const proposal = await this.prisma.proposal.findUnique({
        where: {
          workspaceId_id: { workspaceId, id: proposalId },
        },
        include: {
          items: {
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          },
        },
      });

      if (!proposal) {
        return null;
      }

      const listingIds = proposal.items.map((item) => item.listingId);
      const contexts = await this.recommendationRepo.loadListingContextsForRecommendation(
        workspaceId,
        listingIds,
      );

      return {
        proposal: {
          id: proposal.id,
          workspaceId: proposal.workspaceId,
          proposalGroupId: proposal.proposalGroupId,
          version: proposal.version,
          status: proposal.status,
          source: parseProposalSource(proposal.source),
          agentRunId: proposal.agentRunId,
          expiresAt: proposal.expiresAt,
          resetEpoch: proposal.resetEpoch,
        },
        items: proposal.items.map((item) => ({
          proposalItemId: item.id,
          listingId: item.listingId,
          recommendationId: item.recommendationId,
          expectedPrice: item.expectedPrice,
          targetPrice: item.targetPrice,
          costVersion: item.costVersion,
          snapshotVersion: item.snapshotVersion,
          effectiveFeeRate: parseDecimalRate(
            item.effectiveFeeRate.toFixed(6),
            "proposalItem.effectiveFeeRate",
          ),
          context: contexts.get(item.listingId) ?? null,
        })),
      };
    } catch (error) {
      if (isAppError(error)) {
        throw error;
      }
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async commitRevisedProposal(
    input: CommitRevisedProposalPersistenceInput,
    tx: TransactionScope,
  ): Promise<ReviseProposalResponseDto> {
    const client = resolvePrismaClient(this.prisma, tx);

    try {
      if (input.idempotencyKey && input.requestHash) {
        const existing = await this.findIdempotencyRecord(
          input.workspaceId,
          PROPOSAL_REVISE_IDEMPOTENCY_OPERATION,
          input.idempotencyKey,
          reviseProposalResponseDtoSchema,
          tx,
        );
        if (existing) {
          if (existing.requestHash !== input.requestHash) {
            throw new AppError({
              code: "IDEMPOTENCY_CONFLICT",
              message: "Idempotency-Key telah digunakan untuk permintaan revisi yang berbeda.",
            });
          }
          if (existing.status === "COMPLETED" && existing.responseSnapshot) {
            return existing.responseSnapshot;
          }
        }
      }

      await this.lockAndVerifyActiveWorkspace(client, input.workspaceId, input.expectedResetEpoch);

      // Lock old proposal header FOR UPDATE
      const proposalRows = await client.$queryRaw<RawLockedProposalRow[]>(Prisma.sql`
        SELECT
          id,
          workspace_id,
          proposal_group_id,
          version,
          status,
          source,
          created_by,
          agent_run_id,
          supersedes_id,
          expires_at,
          reset_epoch
        FROM proposals
        WHERE workspace_id = ${input.workspaceId}::uuid
          AND id = ${input.oldProposalId}::uuid
        FOR UPDATE
      `);

      const oldProposal = proposalRows[0];
      if (!oldProposal) {
        throw new AppError({
          code: "NOT_FOUND",
          message: "Usulan yang akan direvisi tidak ditemukan pada workspace ini.",
        });
      }

      // Re-check idempotency AFTER acquiring row lock so concurrent identical retries replay cleanly
      if (input.idempotencyKey && input.requestHash) {
        const existingAfterLock = await this.findIdempotencyRecord(
          input.workspaceId,
          PROPOSAL_REVISE_IDEMPOTENCY_OPERATION,
          input.idempotencyKey,
          reviseProposalResponseDtoSchema,
          tx,
        );
        if (existingAfterLock) {
          if (existingAfterLock.requestHash !== input.requestHash) {
            throw new AppError({
              code: "IDEMPOTENCY_CONFLICT",
              message: "Idempotency-Key telah digunakan untuk permintaan revisi yang berbeda.",
            });
          }
          if (existingAfterLock.status === "COMPLETED" && existingAfterLock.responseSnapshot) {
            return existingAfterLock.responseSnapshot;
          }
        }
      }

      if (BigInt(oldProposal.reset_epoch) !== input.expectedResetEpoch) {
        throw new AppError({
          code: "RESET_EPOCH_MISMATCH",
          message: "Usulan berasal dari sesi data sebelum reset dan tidak dapat direvisi.",
        });
      }

      if (oldProposal.version !== input.expectedVersion) {
        throw new AppError({
          code: "VERSION_CONFLICT",
          message: "Versi usulan tidak cocok. Muat ulang versi usulan terbaru sebelum merevisi.",
        });
      }

      if (
        oldProposal.status === "EXPIRED" ||
        (oldProposal.status === "PENDING" &&
          oldProposal.expires_at.getTime() <= input.now.getTime())
      ) {
        throw new AppError({
          code: "EXPIRED",
          message: "Masa berlaku usulan telah habis dan tidak dapat direvisi.",
        });
      }

      if (oldProposal.status !== "PENDING") {
        throw new AppError({
          code: "VERSION_CONFLICT",
          message: "Usulan sudah tidak berstatus PENDING sehingga tidak dapat direvisi.",
        });
      }

      const oldItems = await client.proposalItem.findMany({
        where: {
          workspaceId: input.workspaceId,
          proposalId: oldProposal.id,
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      });

      if (oldItems.length === 0) {
        throw new AppError({
          code: "VALIDATION_ERROR",
          message: "Usulan tidak memiliki item untuk direvisi.",
        });
      }

      const oldListingIdSet = new Set(oldItems.map((i) => i.listingId));
      for (const changedListingId of input.changedListingIds) {
        if (!oldListingIdSet.has(changedListingId)) {
          throw new AppError({
            code: "VALIDATION_ERROR",
            message:
              "Salah satu listingId pada perubahan tidak termasuk dalam usulan yang direvisi.",
            details: [{ field: "changes", issue: "listing_not_in_proposal" }],
          });
        }
      }

      const targetListingIds = sortedUnique(oldItems.map((i) => i.listingId));
      const preListings = await client.marketplaceListing.findMany({
        where: {
          workspaceId: input.workspaceId,
          id: { in: targetListingIds },
        },
        select: { id: true, productId: true, connectionId: true, requiresReconciliation: true },
      });

      if (preListings.length !== targetListingIds.length) {
        throw new AppError({
          code: "NOT_FOUND",
          message: "Sebagian listing pada usulan tidak lagi ditemukan pada workspace ini.",
        });
      }

      const targetProductIds = sortedUnique(preListings.map((l) => l.productId));
      const targetConnectionIds = sortedUnique(preListings.map((l) => l.connectionId));

      // Lock products -> connections -> listings -> active reservations in deterministic order
      await client.$queryRaw(Prisma.sql`
        SELECT id
        FROM products
        WHERE workspace_id = ${input.workspaceId}::uuid
          AND id IN (${Prisma.join(targetProductIds.map((id) => Prisma.sql`${id}::uuid`))})
        ORDER BY id ASC
        FOR UPDATE
      `);

      await client.$queryRaw(Prisma.sql`
        SELECT id
        FROM marketplace_connections
        WHERE workspace_id = ${input.workspaceId}::uuid
          AND id IN (${Prisma.join(targetConnectionIds.map((id) => Prisma.sql`${id}::uuid`))})
        ORDER BY id ASC
        FOR UPDATE
      `);

      await client.$queryRaw(Prisma.sql`
        SELECT id
        FROM marketplace_listings
        WHERE workspace_id = ${input.workspaceId}::uuid
          AND id IN (${Prisma.join(targetListingIds.map((id) => Prisma.sql`${id}::uuid`))})
        ORDER BY id ASC
        FOR UPDATE
      `);

      const activeReservations = await client.$queryRaw<RawActiveReservationRow[]>(Prisma.sql`
        SELECT id, listing_id, holder_type, proposal_id, execution_id, reason::text AS reason
        FROM listing_reservations
        WHERE workspace_id = ${input.workspaceId}::uuid
          AND listing_id IN (${Prisma.join(targetListingIds.map((id) => Prisma.sql`${id}::uuid`))})
          AND released_at IS NULL
        ORDER BY listing_id ASC
        FOR UPDATE
      `);

      const lockedListings = await client.marketplaceListing.findMany({
        where: {
          workspaceId: input.workspaceId,
          id: { in: targetListingIds },
        },
        select: { id: true, requiresReconciliation: true },
      });
      for (const l of lockedListings) {
        if (l.requiresReconciliation) {
          throw new AppError({
            code: "LISTING_BUSY",
            message:
              "Listing sedang dikarantina menunggu rekonsiliasi sehingga usulan tidak dapat direvisi.",
          });
        }
      }

      for (const res of activeReservations) {
        if (res.holder_type !== "PROPOSAL" || res.proposal_id !== oldProposal.id) {
          throw new AppError({
            code: "LISTING_BUSY",
            message:
              "Listing sedang direservasi oleh eksekusi atau usulan aktif lain sehingga revisi dibatalkan.",
          });
        }
      }

      // Load locked live RecommendationListingContexts inside tx
      const liveContexts = await this.recommendationRepo.loadListingContextsForRecommendation(
        input.workspaceId,
        targetListingIds,
        tx,
      );

      // Evaluate ALL items (changed + carried-forward) all-or-nothing BEFORE any DB write!
      const newRecInputs: CreatePriceRecommendationPersistenceInput[] = [];
      const evaluatedItems: Array<{
        readonly listingId: string;
        readonly responseItem: Omit<ReviseProposalResponseItemDto, "recommendationId">;
        readonly monthlyDelta: IdrAmount | null;
      }> = [];

      for (const oldItem of oldItems) {
        const baseCtx = liveContexts.get(oldItem.listingId);
        if (!baseCtx) {
          throw new AppError({
            code: "STALE_DATA",
            message: "Konteks listing tidak lagi tersedia untuk validasi revisi.",
          });
        }

        const providerConstraints =
          input.providerConstraintsByListingId.get(oldItem.listingId) ?? null;
        const enrichedCtx = providerConstraints ? { ...baseCtx, providerConstraints } : baseCtx;

        const isChanged = input.changedListingIds.has(oldItem.listingId);
        const requestedPrice =
          input.targetPriceByListingId.get(oldItem.listingId) ?? oldItem.targetPrice;

        const evaluated = input.evaluateItem({
          listingId: oldItem.listingId,
          context: enrichedCtx,
          requestedPrice,
          isChanged,
        });

        newRecInputs.push(evaluated.persistenceInput);
        evaluatedItems.push({
          listingId: oldItem.listingId,
          responseItem: evaluated.responseItem,
          monthlyDelta: evaluated.monthlyDelta,
        });
      }

      // Persist fresh PriceRecommendation rows (agentRunId: null -> satisfies DG-2.4 & CP06-F05!)
      const persistedRecs = await this.recommendationRepo.createRecommendations(newRecInputs, tx);
      if (persistedRecs.length !== evaluatedItems.length) {
        throw new AppError({
          code: "INTERNAL_ERROR",
          message: "Jumlah snapshot rekomendasi hasil revisi tidak sesuai.",
        });
      }

      const newProposalId = randomUUID();
      const nextVersion = oldProposal.version + 1;
      const newExpiresAt = new Date(input.now.getTime() + PROPOSAL_TTL_MS);
      const impactSummary = sumNullableMonthlyDeltas(
        evaluatedItems.map((entry) => ({ monthlyDelta: entry.monthlyDelta })),
      );

      // Mark old proposal SUPERSEDED and release old reservations BEFORE inserting new active reservations
      await client.proposal.update({
        where: {
          workspaceId_id: { workspaceId: input.workspaceId, id: oldProposal.id },
        },
        data: {
          status: "SUPERSEDED",
          updatedAt: input.now,
        },
      });

      await client.listingReservation.updateMany({
        where: {
          workspaceId: input.workspaceId,
          holderType: "PROPOSAL",
          proposalId: oldProposal.id,
          releasedAt: null,
        },
        data: {
          releasedAt: input.now,
          releaseReason: "SUPERSEDED",
        },
      });

      await client.proposal.create({
        data: {
          id: newProposalId,
          workspaceId: input.workspaceId,
          proposalGroupId: oldProposal.proposal_group_id,
          version: nextVersion,
          status: "PENDING",
          source: oldProposal.source,
          createdBy: input.actorId,
          agentRunId: oldProposal.agent_run_id,
          supersedesId: oldProposal.id,
          expiresAt: newExpiresAt,
          resetEpoch: input.expectedResetEpoch,
          summary: {
            potentialMonthlyDelta: impactSummary.sum,
            excludedWithoutValidVolumeCount: impactSummary.excludedWithoutValidVolumeCount,
            currencyCode: "IDR",
          },
          createdAt: input.now,
          updatedAt: input.now,
        },
      });

      const responseItems: ReviseProposalResponseItemDto[] = [];
      for (let i = 0; i < persistedRecs.length; i += 1) {
        const rec = persistedRecs[i]!;
        const evalEntry = evaluatedItems[i]!;
        const proposalItemId = randomUUID();

        await client.proposalItem.create({
          data: {
            id: proposalItemId,
            workspaceId: input.workspaceId,
            proposalId: newProposalId,
            recommendationId: rec.id,
            listingId: rec.listingId,
            expectedPrice: rec.expectedPrice,
            targetPrice: rec.targetPrice,
            costVersion: rec.costVersion,
            snapshotVersion: rec.snapshotVersion,
            effectiveFeeRate: formatNumeric9_6(rec.feeRate),
            createdAt: input.now,
          },
        });

        await client.listingReservation.create({
          data: {
            workspaceId: input.workspaceId,
            listingId: rec.listingId,
            holderType: "PROPOSAL",
            proposalId: newProposalId,
            proposalItemId,
            executionId: null,
            reason: "PENDING_PROPOSAL",
            resetEpoch: input.expectedResetEpoch,
            acquiredAt: input.now,
          },
        });

        responseItems.push({
          ...evalEntry.responseItem,
          recommendationId: rec.id,
        });
      }

      const response: ReviseProposalResponseDto = {
        oldProposalId: oldProposal.id,
        newProposalId,
        proposalGroupId: oldProposal.proposal_group_id,
        version: nextVersion,
        status: "PENDING",
        items: responseItems,
        summary: {
          potentialMonthlyDelta: impactSummary.sum,
          currencyCode: "IDR",
        },
        expiresAt: newExpiresAt.toISOString(),
      };

      await this.appendAuditLog(client, {
        workspaceId: input.workspaceId,
        actorType: "USER",
        actorId: input.actorId,
        event: "PROPOSAL_SUPERSEDED",
        entityType: "Proposal",
        entityId: oldProposal.id,
        proposalId: oldProposal.id,
        version: oldProposal.version,
        correlationId: input.correlationId,
        resetEpoch: input.expectedResetEpoch,
        payloadRedacted: {
          proposalGroupId: oldProposal.proposal_group_id,
          supersededByProposalId: newProposalId,
          supersededByVersion: nextVersion,
        },
      });

      await this.appendAuditLog(client, {
        workspaceId: input.workspaceId,
        actorType: "USER",
        actorId: input.actorId,
        event: "PROPOSAL_REVISED",
        entityType: "Proposal",
        entityId: newProposalId,
        proposalId: newProposalId,
        version: nextVersion,
        correlationId: input.correlationId,
        resetEpoch: input.expectedResetEpoch,
        payloadRedacted: {
          proposalGroupId: oldProposal.proposal_group_id,
          oldProposalId: oldProposal.id,
          changedListingCount: input.changedListingIds.size,
          totalItemCount: responseItems.length,
          expiresAt: newExpiresAt.toISOString(),
          externalWritesTriggered: 0,
        },
      });

      if (input.idempotencyKey && input.requestHash) {
        await this.saveIdempotencyRecord(client, {
          workspaceId: input.workspaceId,
          actorId: input.actorId,
          operation: PROPOSAL_REVISE_IDEMPOTENCY_OPERATION,
          idempotencyKey: input.idempotencyKey,
          requestHash: input.requestHash,
          resourceId: newProposalId,
          responseSnapshot: response,
          completedAt: input.now,
        });
      }

      return response;
    } catch (error) {
      if (isAppError(error)) {
        throw error;
      }
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async listProposals(params: {
    readonly workspaceId: string;
    readonly currentResetEpoch: bigint;
    readonly statusFilter: ProposalStatus | null;
    readonly cursor: ProposalListCursorData | null;
    readonly limit: number;
    readonly now: Date;
  }): Promise<{ readonly rows: readonly ProposalListItemRow[]; readonly hasMore: boolean }> {
    try {
      const andClauses: Prisma.ProposalWhereInput[] = [
        { workspaceId: params.workspaceId },
        { resetEpoch: params.currentResetEpoch },
      ];

      if (params.statusFilter === "PENDING") {
        andClauses.push({
          status: "PENDING",
          expiresAt: { gt: params.now },
        });
      } else if (params.statusFilter === "EXPIRED") {
        andClauses.push({
          OR: [{ status: "EXPIRED" }, { status: "PENDING", expiresAt: { lte: params.now } }],
        });
      } else if (params.statusFilter !== null) {
        andClauses.push({ status: params.statusFilter });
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

      const rawProposals = await this.prisma.proposal.findMany({
        where: { AND: andClauses },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: params.limit + 1,
        include: {
          items: {
            select: {
              recommendation: {
                select: {
                  monthlyDelta: true,
                },
              },
            },
          },
          executions: {
            select: {
              status: true,
            },
          },
        },
      });

      const hasMore = rawProposals.length > params.limit;
      const sliced = hasMore ? rawProposals.slice(0, params.limit) : rawProposals;

      const rows: ProposalListItemRow[] = sliced.map((p) => {
        const agg = sumNullableMonthlyDeltas(
          p.items.map((item) => ({ monthlyDelta: item.recommendation.monthlyDelta })),
        );
        return {
          id: p.id,
          proposalGroupId: p.proposalGroupId,
          version: p.version,
          status: resolveEffectiveProposalStatus(p.status, p.expiresAt, params.now),
          source: parseProposalSource(p.source),
          agentRunId: p.agentRunId,
          createdAt: p.createdAt,
          expiresAt: p.expiresAt,
          itemCount: p.items.length,
          potentialMonthlyDelta: agg.sum,
          executionStatuses: p.executions.map((e) => e.status),
        };
      });

      return { rows, hasMore };
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async getProposalDetail(params: {
    readonly workspaceId: string;
    readonly currentResetEpoch: bigint;
    readonly proposalId: string;
    readonly now: Date;
  }): Promise<ProposalDetailResponseDto | null> {
    try {
      const proposal = await this.prisma.proposal.findUnique({
        where: {
          workspaceId_id: {
            workspaceId: params.workspaceId,
            id: params.proposalId,
          },
        },
        include: {
          items: {
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
            include: {
              recommendation: true,
              listing: {
                include: {
                  product: true,
                  connection: true,
                },
              },
            },
          },
          approval: {
            include: {
              items: {
                orderBy: [{ createdAt: "asc" }, { id: "asc" }],
              },
            },
          },
          executions: {
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          },
        },
      });

      if (!proposal) {
        return null;
      }

      const productIds = sortedUnique(proposal.items.map((i) => i.listing.productId));
      const latestCostByProductId = await this.loadLatestProductCostsMap(
        this.prisma,
        params.workspaceId,
        productIds,
      );

      const effectiveStatus = resolveEffectiveProposalStatus(
        proposal.status,
        proposal.expiresAt,
        params.now,
      );
      const resetEpochMatches = proposal.resetEpoch === params.currentResetEpoch;

      const detailItems: ProposalDetailItemDto[] = proposal.items.map((item) => {
        const rec = item.recommendation;
        const listing = item.listing;
        const connection = listing.connection;
        const product = listing.product;
        const latestCost = latestCostByProductId.get(product.id) ?? null;

        const effectiveFeeRate = parseDecimalRate(
          item.effectiveFeeRate.toFixed(6),
          "proposalItem.effectiveFeeRate",
        );
        const recFeeRate = parseDecimalRate(rec.feeRate.toFixed(6), "recommendation.feeRate");
        const connFeeRate = parseRawDecimalRate(connection.feeRate, "connection.feeRate");

        // Compute stale / staleReasons non-mutatingly using authoritative CORE-05 snapshot guard
        const staleReasons: string[] = [];
        let stale = false;

        if (!resetEpochMatches) {
          stale = true;
          staleReasons.push("reset_epoch_mismatch");
        }
        if (effectiveStatus === "EXPIRED") {
          stale = true;
          staleReasons.push("proposal_expired");
        }

        if (effectiveStatus === "PENDING" && resetEpochMatches) {
          try {
            assertProposalItemsSnapshotsCurrent({
              workspaceId: params.workspaceId,
              proposal: {
                id: proposal.id,
                workspaceId: proposal.workspaceId,
                version: proposal.version,
                status: effectiveStatus,
                resetEpoch: proposal.resetEpoch,
                expiresAt: proposal.expiresAt,
              },
              expectedProposalVersion: proposal.version,
              currentWorkspaceResetEpoch: params.currentResetEpoch,
              selectedItems: [
                {
                  item: {
                    id: item.id,
                    workspaceId: item.workspaceId,
                    proposalId: item.proposalId,
                    recommendationId: item.recommendationId,
                    listingId: item.listingId,
                    expectedPrice: item.expectedPrice,
                    targetPrice: item.targetPrice,
                    costVersion: item.costVersion,
                    snapshotVersion: item.snapshotVersion,
                    effectiveFeeRate,
                    createdAt: item.createdAt,
                  },
                  recommendation: {
                    id: rec.id,
                    workspaceId: rec.workspaceId,
                    listingId: rec.listingId,
                    status: rec.status,
                    costVersion: rec.costVersion,
                    snapshotVersion: rec.snapshotVersion,
                    effectiveFeeRate: recFeeRate,
                    expiresAt: rec.expiresAt,
                  },
                  listing: {
                    id: listing.id,
                    workspaceId: listing.workspaceId,
                    connectionId: listing.connectionId,
                    productId: listing.productId,
                    price: listing.price,
                    version: listing.version,
                    status: listing.status,
                    freshness: listing.freshness,
                  },
                  productStatus: product.status,
                  latestCost,
                  connection: {
                    id: connection.id,
                    workspaceId: connection.workspaceId,
                    status: connection.status,
                    feeRate: connFeeRate,
                  },
                },
              ],
              now: params.now,
            });
          } catch (err) {
            stale = true;
            if (isAppError(err)) {
              const issue = err.details?.[0]?.issue ?? err.code.toLowerCase();
              staleReasons.push(issue);
            } else {
              staleReasons.push("snapshot_invalid");
            }
          }
        }

        const capabilities = parseCapabilities(connection.capabilities);
        const hasUpdatePriceCapability = capabilities.includes("UPDATE_PRICE");
        const hasGetPriceCapability = capabilities.includes("GET_PRICE");
        if (!hasUpdatePriceCapability) {
          staleReasons.push("update_price_capability_unavailable");
        }
        if (!hasGetPriceCapability) {
          staleReasons.push("get_price_capability_unavailable");
        }
        if (listing.requiresReconciliation) {
          staleReasons.push("listing_requires_reconciliation");
        }

        const canApprove =
          effectiveStatus === "PENDING" &&
          resetEpochMatches &&
          !stale &&
          hasUpdatePriceCapability &&
          hasGetPriceCapability &&
          !listing.requiresReconciliation;

        const currentMargin = parseDecimalRate(
          rec.currentMargin.toFixed(6),
          "recommendation.currentMargin",
        );
        const targetMargin = parseDecimalRate(
          rec.targetMargin.toFixed(6),
          "recommendation.targetMargin",
        );

        return {
          id: item.id,
          listingId: item.listingId,
          product: {
            id: product.id,
            name: product.name,
          },
          connection: {
            id: connection.id,
            displayName: connection.displayName,
            provider: parseCanonicalProvider(connection.provider),
          },
          recommendationId: item.recommendationId,
          mode: rec.mode,
          expectedPrice: formatIdrToString(item.expectedPrice),
          targetPrice: formatIdrToString(item.targetPrice),
          costVersion: item.costVersion,
          snapshotVersion: item.snapshotVersion,
          effectiveFeeRate: formatDecimalRate(effectiveFeeRate),
          currentMargin: formatDecimalRate(currentMargin),
          targetMargin: formatDecimalRate(targetMargin),
          currentContribution: formatIdrToString(rec.currentContribution),
          targetContribution: formatIdrToString(rec.targetContribution),
          monthlyUnits:
            rec.monthlyUnits === null
              ? null
              : formatScaledSalesUnits(parsePgNumericUnits(rec.monthlyUnits)),
          monthlyDelta: rec.monthlyDelta === null ? null : formatIdrToString(rec.monthlyDelta),
          costCompleteness: rec.costCompleteness,
          assumptions: toRecordObject(rec.assumptions),
          riskScenarios: toRecordArray(rec.riskScenarios),
          canApprove,
          stale,
          staleReasons,
        };
      });

      const approvalDto = proposal.approval
        ? {
            id: proposal.approval.id,
            proposalId: proposal.approval.proposalId,
            proposalVersion: proposal.approval.proposalVersion,
            approvedBy: proposal.approval.actorId,
            approvedAt: proposal.approval.decidedAt.toISOString(),
            selectedListingIds: proposal.approval.items.map((a) => a.listingId),
          }
        : null;

      const listingRequiresReconciliationById = new Map(
        proposal.items.map((item) => [item.listingId, item.listing.requiresReconciliation]),
      );

      const executionDtos: ProposalDetailExecutionDto[] = proposal.executions.map((exec) => ({
        id: exec.id,
        listingId: exec.listingId,
        status: exec.status,
        expectedPrice: formatIdrToString(exec.expectedPrice),
        targetPrice: formatIdrToString(exec.targetPrice),
        observedPrice: exec.readBackPrice === null ? null : formatIdrToString(exec.readBackPrice),
        attempts: exec.attempts,
        maxAttempts: MAX_EXECUTION_ATTEMPTS,
        canRetry: computeExecutionCanRetry(
          {
            status: exec.status,
            canRetry: exec.canRetry,
            attempts: exec.attempts,
            maxAttempts: MAX_EXECUTION_ATTEMPTS,
            retryDisabledAt: exec.retryDisabledAt,
            executeBy: exec.executeBy,
          },
          resetEpochMatches,
          params.now,
        ),
        retryDisabledAt: exec.retryDisabledAt ? exec.retryDisabledAt.toISOString() : null,
        executeBy: exec.executeBy.toISOString(),
        startedAt: exec.startedAt ? exec.startedAt.toISOString() : null,
        finishedAt: exec.finishedAt ? exec.finishedAt.toISOString() : null,
        verifiedAt:
          exec.status === "VERIFIED"
            ? ((exec.readBackAt ?? exec.finishedAt)?.toISOString() ?? null)
            : null,
        unknownAt: exec.unknownAt ? exec.unknownAt.toISOString() : null,
        verifyBy: exec.verifyBy ? exec.verifyBy.toISOString() : null,
        requiresReconciliation: listingRequiresReconciliationById.get(exec.listingId) ?? false,
        lastErrorCode: exec.lastErrorCode,
      }));

      const itemDeltaByProposalItemId = new Map(
        proposal.items.map((i) => [i.id, i.recommendation.monthlyDelta]),
      );

      const potentialAgg = sumNullableMonthlyDeltas(
        proposal.items.map((i) => ({ monthlyDelta: i.recommendation.monthlyDelta })),
      );

      const approvedItemsForDelta = proposal.approval
        ? proposal.approval.items.map((ai) => ({
            monthlyDelta: itemDeltaByProposalItemId.get(ai.proposalItemId) ?? null,
          }))
        : [];
      const approvedAgg = sumNullableMonthlyDeltas(approvedItemsForDelta);

      const verifiedItemsForDelta = proposal.executions
        .filter((exec) => exec.status === "VERIFIED")
        .map((exec) => ({
          monthlyDelta: itemDeltaByProposalItemId.get(exec.proposalItemId) ?? null,
        }));
      const verifiedAgg = sumNullableMonthlyDeltas(verifiedItemsForDelta);

      const aggregateStatus = deriveProposalAggregateStatus(
        effectiveStatus,
        proposal.executions.map((e) => ({ status: e.status })),
      );

      return {
        proposal: {
          id: proposal.id,
          proposalGroupId: proposal.proposalGroupId,
          version: proposal.version,
          status: effectiveStatus,
          source: parseProposalSource(proposal.source),
          agentRunId: proposal.agentRunId,
          supersedesId: proposal.supersedesId,
          createdAt: proposal.createdAt.toISOString(),
          expiresAt: proposal.expiresAt.toISOString(),
          resetEpoch: Number(proposal.resetEpoch),
        },
        items: detailItems,
        approval: approvalDto,
        executions: executionDtos,
        summary: {
          potentialMonthlyDelta: potentialAgg.sum,
          approvedMonthlyDelta: approvedAgg.sum,
          verifiedMonthlyDelta: verifiedAgg.sum,
          excludedWithoutValidVolumeCount: potentialAgg.excludedWithoutValidVolumeCount,
          currencyCode: "IDR",
          aggregateStatus,
          isSensitivitySimulation: true,
          disclaimer: RISK_SENSITIVITY_DISCLAIMER,
        },
      };
    } catch (error) {
      if (isAppError(error)) {
        throw error;
      }
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async loadSummaryData(params: {
    readonly workspaceId: string;
    readonly currentResetEpoch: bigint;
    readonly runId: string | null;
    readonly now: Date;
  }): Promise<SummaryPersistenceData> {
    try {
      let initialRunRecommendations: SummaryPersistenceData["initialRunRecommendations"] = [];

      if (params.runId !== null) {
        const run = await this.prisma.agentRun.findUnique({
          where: {
            workspaceId_id: {
              workspaceId: params.workspaceId,
              id: params.runId,
            },
          },
          select: {
            id: true,
            sanitizedContext: true,
          },
        });

        if (!run) {
          throw new AppError({
            code: "NOT_FOUND",
            message: "Agent run tidak ditemukan pada workspace ini.",
          });
        }

        // Enforce active resetEpoch boundary if run recorded resetEpoch in sanitizedContext
        const ctxObj = toRecordObject(run.sanitizedContext);
        if (
          ctxObj.resetEpoch !== undefined &&
          ctxObj.resetEpoch !== null &&
          String(ctxObj.resetEpoch) !== params.currentResetEpoch.toString(10)
        ) {
          throw new AppError({
            code: "NOT_FOUND",
            message: "Agent run tidak berada pada sesi reset aktif workspace ini.",
          });
        }

        // Also reject if any proposal linked to this run belongs exclusively to a different epoch
        const otherEpochProposalCount = await this.prisma.proposal.count({
          where: {
            workspaceId: params.workspaceId,
            agentRunId: params.runId,
            resetEpoch: { not: params.currentResetEpoch },
          },
        });
        const currentEpochProposalCount = await this.prisma.proposal.count({
          where: {
            workspaceId: params.workspaceId,
            agentRunId: params.runId,
            resetEpoch: params.currentResetEpoch,
          },
        });
        if (otherEpochProposalCount > 0 && currentEpochProposalCount === 0) {
          throw new AppError({
            code: "NOT_FOUND",
            message: "Agent run tidak berada pada sesi reset aktif workspace ini.",
          });
        }

        const runRecs = await this.prisma.priceRecommendation.findMany({
          where: {
            workspaceId: params.workspaceId,
            agentRunId: params.runId,
          },
          orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          select: {
            listingId: true,
            expectedPrice: true,
            targetPrice: true,
            status: true,
            expiresAt: true,
            monthlyDelta: true,
            inputProvenance: true,
          },
        });

        // PHC-08: Also enforce resetEpoch fencing on RECOMMEND-only runs via inputProvenance.resetEpoch
        const currentEpochStr = params.currentResetEpoch.toString(10);
        let otherEpochRecCount = 0;
        const activeEpochRunRecs: SummaryPersistenceData["initialRunRecommendations"][number][] =
          [];
        for (const rec of runRecs) {
          const prov = toRecordObject(rec.inputProvenance);
          const recordedEpoch =
            prov.resetEpoch !== undefined && prov.resetEpoch !== null
              ? String(prov.resetEpoch)
              : null;
          if (recordedEpoch !== null && recordedEpoch !== currentEpochStr) {
            otherEpochRecCount += 1;
            continue;
          }
          activeEpochRunRecs.push({
            listingId: rec.listingId,
            expectedPrice: rec.expectedPrice,
            targetPrice: rec.targetPrice,
            status: rec.status,
            expiresAt: rec.expiresAt,
            monthlyDelta: rec.monthlyDelta,
          });
        }

        if (
          otherEpochRecCount > 0 &&
          activeEpochRunRecs.length === 0 &&
          currentEpochProposalCount === 0
        ) {
          throw new AppError({
            code: "NOT_FOUND",
            message: "Agent run tidak berada pada sesi reset aktif workspace ini.",
          });
        }

        initialRunRecommendations = activeEpochRunRecs;
      }

      const proposals = await this.prisma.proposal.findMany({
        where: {
          workspaceId: params.workspaceId,
          resetEpoch: params.currentResetEpoch,
          ...(params.runId !== null ? { agentRunId: params.runId } : {}),
        },
        orderBy: [{ version: "asc" }, { createdAt: "asc" }],
        include: {
          items: {
            include: {
              recommendation: {
                select: { monthlyDelta: true },
              },
            },
          },
          approval: {
            include: {
              items: {
                include: {
                  proposalItem: {
                    include: {
                      recommendation: {
                        select: { monthlyDelta: true },
                      },
                    },
                  },
                  execution: {
                    select: { status: true },
                  },
                },
              },
            },
          },
        },
      });

      const proposalVersions: ProposalSummaryGroupVersionData[] = proposals.map((p) => ({
        proposalId: p.id,
        proposalGroupId: p.proposalGroupId,
        version: p.version,
        status: p.status,
        expiresAt: p.expiresAt,
        agentRunId: p.agentRunId,
        items: p.items.map((item) => ({
          listingId: item.listingId,
          monthlyDelta: item.recommendation.monthlyDelta,
        })),
        approvalItems: p.approval
          ? p.approval.items.map((ai) => ({
              listingId: ai.listingId,
              monthlyDelta: ai.proposalItem.recommendation.monthlyDelta,
              executionStatus: (ai.execution?.status ?? null) as ExecutionStatus | null,
            }))
          : [],
      }));

      // Workspace operational counters (`FR-CORE-005`) computed in batched queries (zero N+1)
      const [pendingProposalCount, activeProducts, activeListings] = await Promise.all([
        this.prisma.proposal.count({
          where: {
            workspaceId: params.workspaceId,
            resetEpoch: params.currentResetEpoch,
            status: "PENDING",
            expiresAt: { gt: params.now },
          },
        }),
        this.prisma.product.findMany({
          where: {
            workspaceId: params.workspaceId,
            status: "ACTIVE",
          },
          select: { id: true },
        }),
        this.prisma.marketplaceListing.findMany({
          where: {
            workspaceId: params.workspaceId,
            status: "ACTIVE",
            product: { status: "ACTIVE" },
          },
          select: {
            id: true,
            productId: true,
            price: true,
            currencyCode: true,
            freshness: true,
            product: {
              select: {
                unit: true,
              },
            },
            connection: {
              select: {
                id: true,
                workspaceId: true,
                status: true,
                feeRate: true,
              },
            },
          },
        }),
      ]);

      const activeProductIds = activeProducts.map((p) => p.id);
      const latestCostByProductId = await this.loadLatestProductCostsMap(
        this.prisma,
        params.workspaceId,
        activeProductIds,
        { skipInvalidCurrency: true },
      );

      let incompleteCostCount = 0;
      for (const product of activeProducts) {
        const cost = latestCostByProductId.get(product.id);
        if (!cost || cost.completeness === "INCOMPLETE" || cost.cogs === null) {
          incompleteCostCount += 1;
        }
      }

      const lowMarginThresholdRate: DecimalRate = {
        scaled: LOW_MARGIN_THRESHOLD_SCALED,
        scale: DECIMAL_RATE_SCALE,
      };
      let lowMarginListingCount = 0;
      const listingFreshnesses: DataFreshness[] = [];
      for (const listing of activeListings) {
        listingFreshnesses.push(listing.freshness);
        if (
          listing.connection.status !== "CONNECTED" ||
          listing.price === null ||
          listing.price <= 0n ||
          listing.connection.feeRate === null
        ) {
          continue;
        }
        const cost = latestCostByProductId.get(listing.productId);
        if (!cost || cost.completeness === "INCOMPLETE" || cost.cogs === null) {
          continue;
        }
        try {
          const parsedFeeRate = parseDecimalRate(
            listing.connection.feeRate.toFixed(6),
            "connection.feeRate",
          );
          const feeRate = resolveAuthoritativeConnectionFeeRate(
            {
              id: listing.connection.id,
              workspaceId: listing.connection.workspaceId,
              feeRate: parsedFeeRate,
            },
            params.workspaceId,
          );
          const evaluation = evaluateListingProfitability({
            sellingPrice: listing.price,
            costRecord: cost,
            effectiveFeeRate: feeRate,
            listingCurrencyCode: toCurrencyCode(listing.currencyCode),
            productUnit: listing.product.unit,
          });
          if (
            isMarginBelowThreshold(
              evaluation.current.exactContributionScaled,
              evaluation.current.sellingPrice,
              lowMarginThresholdRate,
            )
          ) {
            lowMarginListingCount += 1;
          }
        } catch {
          // Invalid cost/fee/currency rows are never fabricated into low-margin counts
        }
      }

      return {
        runId: params.runId,
        initialRunRecommendations,
        proposalVersions,
        counters: {
          pendingProposalCount,
          incompleteCostCount,
          lowMarginListingCount,
          freshness: deriveAggregateWorkspaceFreshness(listingFreshnesses),
        },
      };
    } catch (error) {
      if (isAppError(error)) {
        throw error;
      }
      throw mapPrismaErrorToAppError(error);
    }
  }
}
