import { Prisma, type PrismaClient } from "@prisma/client";
import {
  AppError,
  formatDecimalRate,
  parseDecimalRate,
  patchProductCostResponseDtoSchema,
  validateConnectionFeeRateValue,
  type ConnectionFeePersistencePort,
  type CreateProductCostVersionInput,
  type DecimalRate,
  type LockedProductForCostUpdate,
  type LockedProposalApprovalSnapshotContext,
  type ProductCostPersistencePort,
  type ProductCostRecord,
  type ProductStatus,
  type ProposalApprovalItemSnapshotContext,
  type ProposalSnapshotLoaderPort,
  type ProposalStatus,
  type SaveProductCostIdempotencyInput,
  type StoredProductCostIdempotencyHit,
  type TransactionScope,
  type UpdateConnectionFeeRateInput,
  type UpdateConnectionFeeRateResult,
} from "@carilaba/domain";

import { mapPrismaErrorToAppError } from "../errors/prisma-error-mapper";
import { resolvePrismaClient } from "../unit-of-work";
import { toCurrencyCode } from "./catalog-repositories";
import { lockAndVerifyActiveWorkspaceForMutation } from "./workspace-fence";

const COST_UPDATE_IDEMPOTENCY_OPERATION = "PATCH_PRODUCT_COST";
const COST_UPDATE_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

function toRecordObject(value: Prisma.JsonValue): Readonly<Record<string, unknown>> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function mapProductCostRow(row: {
  id: string;
  workspaceId: string;
  productId: string;
  version: number;
  cogs: bigint | null;
  packaging: bigint | null;
  sellerDiscount: bigint | null;
  adsPerUnit: bigint | null;
  returnsPerUnit: bigint | null;
  otherFixedPerUnit: bigint | null;
  completeness: ProductCostRecord["completeness"];
  source: Prisma.JsonValue;
  assumptions: Prisma.JsonValue;
  currencyCode: string;
  createdBy: string | null;
  createdAt: Date;
}): ProductCostRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    productId: row.productId,
    version: row.version,
    cogs: row.cogs,
    packaging: row.packaging,
    sellerDiscount: row.sellerDiscount,
    adsPerUnit: row.adsPerUnit,
    returnsPerUnit: row.returnsPerUnit,
    otherFixedPerUnit: row.otherFixedPerUnit,
    completeness: row.completeness,
    source: toRecordObject(row.source),
    assumptions: toRecordObject(row.assumptions),
    currencyCode: toCurrencyCode(row.currencyCode),
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  };
}

interface LockedProductRow {
  id: string;
  workspace_id: string;
  status: ProductStatus;
}

interface LockedConnectionFeeRow {
  id: string;
  workspace_id: string;
  fee_rate: Prisma.Decimal | string | null;
}

interface LockedProposalRow {
  id: string;
  workspace_id: string;
  version: number;
  status: ProposalStatus;
  reset_epoch: bigint | string;
  expires_at: Date;
}

function parseRawDecimalRate(
  raw: Prisma.Decimal | string | null,
  fieldName: string,
): DecimalRate | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  const serialized = typeof raw === "string" ? raw : raw.toFixed(6);
  return parseDecimalRate(serialized, fieldName);
}

/**
 * Tenant-scoped PostgreSQL/Prisma adapter for CORE-05 immutable ProductCost versioning,
 * `DG-CORE-05-FEE` atomic connection fee invalidation, and CORE-10 approval-time
 * TOCTOU-proof proposal snapshot locking (`ADR-007`).
 */
export class PrismaProductCostRepository
  implements ProductCostPersistencePort, ConnectionFeePersistencePort, ProposalSnapshotLoaderPort
{
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  public async lockProductForCostUpdate(
    workspaceId: string,
    productId: string,
    tx: TransactionScope,
    expectedResetEpoch?: bigint,
  ): Promise<LockedProductForCostUpdate | null> {
    const client = resolvePrismaClient(this.prisma, tx);
    try {
      await lockAndVerifyActiveWorkspaceForMutation(client, workspaceId, expectedResetEpoch);

      const rows = await client.$queryRaw<LockedProductRow[]>(Prisma.sql`
        SELECT id, workspace_id, status
        FROM products
        WHERE workspace_id = ${workspaceId}::uuid
          AND id = ${productId}::uuid
        FOR UPDATE
      `);

      const row = rows[0];
      if (!row) {
        return null;
      }

      return {
        id: row.id,
        workspaceId: row.workspace_id,
        status: row.status,
      };
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async findLatestProductCost(
    workspaceId: string,
    productId: string,
    tx?: TransactionScope,
  ): Promise<ProductCostRecord | null> {
    const client = resolvePrismaClient(this.prisma, tx);
    try {
      const row = await client.productCost.findFirst({
        where: {
          workspaceId,
          productId,
        },
        orderBy: {
          version: "desc",
        },
      });
      return row ? mapProductCostRow(row) : null;
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async createProductCostVersion(
    input: CreateProductCostVersionInput,
    tx: TransactionScope,
  ): Promise<ProductCostRecord> {
    const client = resolvePrismaClient(this.prisma, tx);
    try {
      const row = await client.productCost.create({
        data: {
          workspaceId: input.workspaceId,
          productId: input.productId,
          version: input.version,
          cogs: input.cogs,
          packaging: input.packaging,
          sellerDiscount: input.sellerDiscount,
          adsPerUnit: input.adsPerUnit,
          returnsPerUnit: input.returnsPerUnit,
          otherFixedPerUnit: input.otherFixedPerUnit,
          completeness: input.completeness,
          source: input.source as Prisma.InputJsonValue,
          assumptions: input.assumptions as Prisma.InputJsonValue,
          currencyCode: input.currencyCode,
          createdBy: input.createdBy,
        },
      });
      return mapProductCostRow(row);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw new AppError({
          code: "VERSION_CONFLICT",
          message:
            "Versi biaya produk telah berubah oleh permintaan lain. Muat ulang data terbaru.",
        });
      }
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async markReadyRecommendationsStaleForProduct(
    workspaceId: string,
    productId: string,
    newCostVersion: number,
    tx: TransactionScope,
  ): Promise<number> {
    const client = resolvePrismaClient(this.prisma, tx);
    try {
      const result = await client.priceRecommendation.updateMany({
        where: {
          workspaceId,
          productId,
          status: "READY",
          costVersion: {
            lt: newCostVersion,
          },
        },
        data: {
          status: "STALE",
        },
      });
      return result.count;
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async findCostUpdateIdempotency(
    workspaceId: string,
    idempotencyKey: string,
    tx?: TransactionScope,
  ): Promise<StoredProductCostIdempotencyHit | null> {
    const client = resolvePrismaClient(this.prisma, tx);
    try {
      const row = await client.idempotencyRecord.findUnique({
        where: {
          workspaceId_operation_idempotencyKey: {
            workspaceId,
            operation: COST_UPDATE_IDEMPOTENCY_OPERATION,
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

      const parsed = patchProductCostResponseDtoSchema.safeParse(row.responseSnapshot);
      return {
        requestHash: row.requestHash,
        status: row.status,
        responseSnapshot: parsed.success ? parsed.data : null,
      };
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async saveCostUpdateIdempotency(
    input: SaveProductCostIdempotencyInput,
    tx: TransactionScope,
  ): Promise<void> {
    const client = resolvePrismaClient(this.prisma, tx);
    try {
      await client.idempotencyRecord.upsert({
        where: {
          workspaceId_operation_idempotencyKey: {
            workspaceId: input.workspaceId,
            operation: COST_UPDATE_IDEMPOTENCY_OPERATION,
            idempotencyKey: input.idempotencyKey,
          },
        },
        update: {
          status: "COMPLETED",
          responseSnapshot: input.responseSnapshot as unknown as Prisma.InputJsonValue,
          completedAt: input.completedAt,
        },
        create: {
          workspaceId: input.workspaceId,
          actorId: input.actorId,
          operation: COST_UPDATE_IDEMPOTENCY_OPERATION,
          idempotencyKey: input.idempotencyKey,
          requestHash: input.requestHash,
          status: "COMPLETED",
          resourceType: "ProductCost",
          resourceId: input.productId,
          responseSnapshot: input.responseSnapshot as unknown as Prisma.InputJsonValue,
          createdAt: input.completedAt,
          expiresAt: new Date(input.completedAt.getTime() + COST_UPDATE_IDEMPOTENCY_TTL_MS),
          completedAt: input.completedAt,
        },
      });
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  /**
   * Atomically updates `marketplace_connections.fee_rate` (`DG-CORE-05-FEE` Option A)
   * and marks all `READY` `price_recommendations` belonging to listings of that connection
   * as `STALE` in the same PostgreSQL transaction.
   *
   * Historical snapshots (`price_recommendations.fee_rate`, `proposal_items.effective_fee_rate`)
   * are NEVER mutated. Cross-workspace connections fail closed with `404 NOT_FOUND`.
   */
  public async updateConnectionFeeRateAndInvalidateRecommendations(
    input: UpdateConnectionFeeRateInput,
    tx: TransactionScope,
  ): Promise<UpdateConnectionFeeRateResult> {
    const validatedFeeRate = validateConnectionFeeRateValue(input.feeRate, "feeRate");
    const client = resolvePrismaClient(this.prisma, tx);

    try {
      await lockAndVerifyActiveWorkspaceForMutation(
        client,
        input.workspaceId,
        input.expectedResetEpoch,
      );

      const lockedRows = await client.$queryRaw<LockedConnectionFeeRow[]>(Prisma.sql`
        SELECT id, workspace_id, fee_rate
        FROM marketplace_connections
        WHERE workspace_id = ${input.workspaceId}::uuid
          AND id = ${input.connectionId}::uuid
        FOR UPDATE
      `);

      const locked = lockedRows[0];
      if (!locked) {
        throw new AppError({
          code: "NOT_FOUND",
          message: "Koneksi marketplace tidak ditemukan pada workspace ini.",
        });
      }

      const previousFeeRate = parseRawDecimalRate(locked.fee_rate, "connection.feeRate");
      if (previousFeeRate !== null && previousFeeRate.scaled === validatedFeeRate.scaled) {
        return {
          connectionId: locked.id,
          previousFeeRate,
          currentFeeRate: validatedFeeRate,
          invalidatedRecommendationCount: 0,
        };
      }

      const feeRateDecimal = formatDecimalRate(validatedFeeRate, {
        minDecimals: 6,
        trimTrailingZeros: false,
      });

      await client.marketplaceConnection.update({
        where: {
          workspaceId_id: {
            workspaceId: input.workspaceId,
            id: input.connectionId,
          },
        },
        data: {
          feeRate: feeRateDecimal,
          updatedAt: input.updatedAt,
        },
      });

      const invalidatedCount = await client.$executeRaw(Prisma.sql`
        UPDATE price_recommendations AS pr
        SET status = 'STALE'::recommendation_status
        FROM marketplace_listings AS ml
        WHERE pr.workspace_id = ${input.workspaceId}::uuid
          AND ml.workspace_id = pr.workspace_id
          AND ml.id = pr.listing_id
          AND ml.connection_id = ${input.connectionId}::uuid
          AND pr.status = 'READY'::recommendation_status
      `);

      return {
        connectionId: locked.id,
        previousFeeRate,
        currentFeeRate: validatedFeeRate,
        invalidatedRecommendationCount: Number(invalidatedCount),
      };
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      throw mapPrismaErrorToAppError(error);
    }
  }

  /**
   * Loads and locks (`FOR UPDATE`) the proposal header, selected proposal items, and all
   * authoritative referenced rows (`products`, `marketplace_connections`, `marketplace_listings`,
   * latest `product_costs`, `price_recommendations`) inside `tx` in deterministic UUID order
   * (`proposals` -> `products` -> `marketplace_connections` -> `marketplace_listings`).
   *
   * Prevents TOCTOU races between CORE-10 approval validation and concurrent cost/fee updates.
   */
  public async loadLockedProposalSnapshotContextForApproval(
    workspaceId: string,
    proposalId: string,
    selectedListingIds: readonly string[],
    tx: TransactionScope,
  ): Promise<LockedProposalApprovalSnapshotContext | null> {
    if (selectedListingIds.length === 0) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "Minimal satu listing pada usulan harus dipilih untuk disetujui.",
        details: [{ field: "selectedListingIds", issue: "empty_selection" }],
      });
    }

    const uniqueListingIds = Array.from(new Set(selectedListingIds));
    if (uniqueListingIds.length !== selectedListingIds.length) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "Daftar listing terpilih mengandung duplikat.",
        details: [{ field: "selectedListingIds", issue: "duplicate_listing_id" }],
      });
    }

    const client = resolvePrismaClient(this.prisma, tx);

    try {
      await lockAndVerifyActiveWorkspaceForMutation(client, workspaceId);

      const proposalRows = await client.$queryRaw<LockedProposalRow[]>(Prisma.sql`
        SELECT id, workspace_id, version, status, reset_epoch, expires_at
        FROM proposals
        WHERE workspace_id = ${workspaceId}::uuid
          AND id = ${proposalId}::uuid
        FOR UPDATE
      `);

      const proposalRow = proposalRows[0];
      if (!proposalRow) {
        return null;
      }

      const itemRows = await client.proposalItem.findMany({
        where: {
          workspaceId,
          proposalId,
          listingId: {
            in: uniqueListingIds,
          },
        },
        orderBy: [{ listingId: "asc" }],
      });

      if (itemRows.length !== uniqueListingIds.length) {
        throw new AppError({
          code: "NOT_FOUND",
          message: "Sebagian listing terpilih tidak ditemukan pada usulan workspace ini.",
        });
      }

      // Discover referenced product/connection IDs from tenant-scoped listings first
      const initialListings = await client.marketplaceListing.findMany({
        where: {
          workspaceId,
          id: { in: uniqueListingIds },
        },
        select: {
          id: true,
          productId: true,
          connectionId: true,
        },
      });

      const sortedProductIds = Array.from(new Set(initialListings.map((l) => l.productId))).sort();
      const sortedConnectionIds = Array.from(
        new Set(initialListings.map((l) => l.connectionId)),
      ).sort();
      const sortedListingIds = [...uniqueListingIds].sort();

      // Deterministic deadlock-free lock order:
      // proposals (locked above) -> products -> marketplace_connections -> marketplace_listings
      if (sortedProductIds.length > 0) {
        const productIdList = Prisma.join(sortedProductIds.map((id) => Prisma.sql`${id}::uuid`));
        await client.$queryRaw(Prisma.sql`
          SELECT id
          FROM products
          WHERE workspace_id = ${workspaceId}::uuid
            AND id IN (${productIdList})
          ORDER BY id ASC
          FOR UPDATE
        `);
      }

      if (sortedConnectionIds.length > 0) {
        const connIdList = Prisma.join(sortedConnectionIds.map((id) => Prisma.sql`${id}::uuid`));
        await client.$queryRaw(Prisma.sql`
          SELECT id
          FROM marketplace_connections
          WHERE workspace_id = ${workspaceId}::uuid
            AND id IN (${connIdList})
          ORDER BY id ASC
          FOR UPDATE
        `);
      }

      if (sortedListingIds.length > 0) {
        const listingIdList = Prisma.join(sortedListingIds.map((id) => Prisma.sql`${id}::uuid`));
        await client.$queryRaw(Prisma.sql`
          SELECT id
          FROM marketplace_listings
          WHERE workspace_id = ${workspaceId}::uuid
            AND id IN (${listingIdList})
          ORDER BY id ASC
          FOR UPDATE
        `);
      }

      // Re-read authoritative post-lock snapshots inside the same transaction
      const [products, listings, connections, recommendations, latestCostRows] = await Promise.all([
        sortedProductIds.length > 0
          ? client.product.findMany({
              where: {
                workspaceId,
                id: { in: sortedProductIds },
              },
              select: {
                id: true,
                status: true,
              },
            })
          : Promise.resolve([]),
        client.marketplaceListing.findMany({
          where: {
            workspaceId,
            id: { in: sortedListingIds },
          },
        }),
        sortedConnectionIds.length > 0
          ? client.marketplaceConnection.findMany({
              where: {
                workspaceId,
                id: { in: sortedConnectionIds },
              },
            })
          : Promise.resolve([]),
        client.priceRecommendation.findMany({
          where: {
            workspaceId,
            id: { in: itemRows.map((item) => item.recommendationId) },
          },
        }),
        sortedProductIds.length > 0
          ? client.$queryRaw<
              Array<{
                workspace_id: string;
                product_id: string;
                version: number;
                completeness: ProductCostRecord["completeness"];
                cogs: bigint | null;
              }>
            >(Prisma.sql`
              SELECT DISTINCT ON (product_id)
                workspace_id,
                product_id,
                version,
                completeness,
                cogs
              FROM product_costs
              WHERE workspace_id = ${workspaceId}::uuid
                AND product_id IN (${Prisma.join(sortedProductIds.map((id) => Prisma.sql`${id}::uuid`))})
              ORDER BY product_id ASC, version DESC
            `)
          : Promise.resolve([]),
      ]);

      const productById = new Map(products.map((row) => [row.id, row]));
      const listingById = new Map(listings.map((row) => [row.id, row]));
      const connectionById = new Map(connections.map((row) => [row.id, row]));
      const recById = new Map(recommendations.map((row) => [row.id, row]));
      const costByProductId = new Map(latestCostRows.map((row) => [row.product_id, row]));

      const selectedItems: ProposalApprovalItemSnapshotContext[] = itemRows.map((item) => {
        const listingRow = listingById.get(item.listingId) ?? null;
        const productRow = listingRow ? (productById.get(listingRow.productId) ?? null) : null;
        const connRow = listingRow ? (connectionById.get(listingRow.connectionId) ?? null) : null;
        const recRow = recById.get(item.recommendationId) ?? null;
        const costRow = listingRow ? (costByProductId.get(listingRow.productId) ?? null) : null;

        return {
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
            effectiveFeeRate: parseDecimalRate(
              item.effectiveFeeRate.toFixed(6),
              "effectiveFeeRate",
            ),
            createdAt: item.createdAt,
          },
          recommendation: recRow
            ? {
                id: recRow.id,
                workspaceId: recRow.workspaceId,
                listingId: recRow.listingId,
                status: recRow.status,
                costVersion: recRow.costVersion,
                snapshotVersion: recRow.snapshotVersion,
                effectiveFeeRate: parseDecimalRate(recRow.feeRate.toFixed(6), "feeRate"),
                expiresAt: recRow.expiresAt,
              }
            : null,
          listing: listingRow
            ? {
                id: listingRow.id,
                workspaceId: listingRow.workspaceId,
                connectionId: listingRow.connectionId,
                productId: listingRow.productId,
                price: listingRow.price,
                version: listingRow.version,
                status: listingRow.status,
                freshness: listingRow.freshness,
              }
            : null,
          productStatus: productRow?.status ?? null,
          latestCost: costRow
            ? {
                workspaceId: costRow.workspace_id,
                productId: costRow.product_id,
                version: costRow.version,
                completeness: costRow.completeness,
                cogs: costRow.cogs,
              }
            : null,
          connection: connRow
            ? {
                id: connRow.id,
                workspaceId: connRow.workspaceId,
                status: connRow.status,
                feeRate:
                  connRow.feeRate === null
                    ? null
                    : parseDecimalRate(connRow.feeRate.toFixed(6), "connection.feeRate"),
              }
            : null,
        };
      });

      return {
        proposal: {
          id: proposalRow.id,
          workspaceId: proposalRow.workspace_id,
          version: proposalRow.version,
          status: proposalRow.status,
          resetEpoch:
            typeof proposalRow.reset_epoch === "bigint"
              ? proposalRow.reset_epoch
              : BigInt(proposalRow.reset_epoch),
          expiresAt: proposalRow.expires_at,
        },
        selectedItems,
      };
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      throw mapPrismaErrorToAppError(error);
    }
  }
}
