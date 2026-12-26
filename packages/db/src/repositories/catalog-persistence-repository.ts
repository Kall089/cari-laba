import { Prisma, type PrismaClient } from "@prisma/client";
import {
  AppError,
  DEFAULT_CATALOG_PAGE_LIMIT,
  formatDecimalRate,
  MAX_CATALOG_PAGE_LIMIT,
  MAX_NESTED_LISTINGS_PER_PRODUCT,
  parseCanonicalProvider,
  parseDecimalRate,
  providerCapabilitySchema,
  simulatorFailModeSchema,
  updateConnectionFaultModeResponseDtoSchema,
  type BoundedProductListingsSlice,
  type CatalogConnectionListFilter,
  type CatalogConnectionRecord,
  type CatalogNestedListingRecord,
  type CatalogPersistencePort,
  type CatalogProductListFilter,
  type CatalogProductSummaryRecord,
  type ConnectionStatus,
  type CostCompleteness,
  type CursorPageRequest,
  type CursorPageResult,
  type DataFreshness,
  type ExistingConnectionListingMapping,
  type ListingStatus,
  type ProductCostRecord,
  type ProductMatchCandidate,
  type ProductStatus,
  type ProviderCapability,
  type SimulatorFailMode,
  type SimulatorFaultPersistencePort,
  type StoredFaultIdempotencyHit,
  type SyncListingUpsertPlanItem,
  type TransactionScope,
  type UpdateConnectionFaultModeResponseDto,
} from "@carilaba/domain";

import { mapPrismaErrorToAppError } from "../errors/prisma-error-mapper";
import {
  DEFAULT_TX_OPTIONS,
  resolvePrismaClient,
  type PrismaClientOrTransaction,
} from "../unit-of-work";
import { toCurrencyCode } from "./catalog-repositories";
import { lockAndVerifyActiveWorkspaceForMutation } from "./workspace-fence";

function normalizeCatalogPageLimit(limit: number): number {
  if (!Number.isFinite(limit) || limit <= 0) {
    return DEFAULT_CATALOG_PAGE_LIMIT;
  }
  return Math.min(Math.trunc(limit), MAX_CATALOG_PAGE_LIMIT);
}

function toRecordObject(value: unknown): Readonly<Record<string, unknown>> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function parseCapabilities(value: Prisma.JsonValue): readonly ProviderCapability[] {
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

function toBigIntOrNull(value: bigint | number | string | null): bigint | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "bigint") {
    return value;
  }
  return BigInt(value);
}

function formatStockSnapshot(value: Prisma.Decimal | string | number | null): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const raw = typeof value === "string" ? value : value.toString();
  // Trim trailing fractional zeros cleanly while preserving integer value (e.g. "42.000" -> "42", "12.500" -> "12.5")
  if (raw.includes(".")) {
    return raw.replace(/\.?0+$/, "");
  }
  return raw;
}

interface RawProductSummaryRow {
  id: string;
  workspace_id: string;
  name: string;
  sku: string | null;
  category: string | null;
  unit: string;
  status: ProductStatus;
  created_at: Date;
}

interface RawProductCostRow {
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
  completeness: CostCompleteness;
  source: unknown;
  assumptions: unknown;
  currency_code: string;
  created_by: string | null;
  created_at: Date;
}

interface RawBoundedListingRow {
  id: string;
  workspace_id: string;
  connection_id: string;
  product_id: string;
  provider: string;
  external_listing_id: string;
  external_variant_id: string | null;
  variant_label: string | null;
  provider_sku: string | null;
  title: string | null;
  price: bigint | string | null;
  currency_code: string;
  stock_snapshot: Prisma.Decimal | string | null;
  status: ListingStatus;
  freshness: DataFreshness;
  observed_at: Date | null;
  requires_reconciliation: boolean;
}

function parseSimulatorFailMode(value: string | null | undefined): SimulatorFailMode | null {
  if (!value) {
    return null;
  }
  const parsed = simulatorFailModeSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function formatOptionalFeeRate(
  value: Prisma.Decimal | string | number | null | undefined,
): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  const raw =
    typeof value === "string"
      ? value
      : typeof value === "number"
        ? value.toFixed(6)
        : value.toFixed(6);
  try {
    return formatDecimalRate(parseDecimalRate(raw, "connection.feeRate"));
  } catch {
    return null;
  }
}

function mapConnectionRow(row: {
  id: string;
  workspaceId: string;
  provider: string;
  externalShopId: string | null;
  displayName: string;
  isSimulator: boolean;
  status: ConnectionStatus;
  feeRate?: Prisma.Decimal | string | number | null;
  capabilities: Prisma.JsonValue;
  simulatorFailMode?: string | null;
  simulatorFailListingId?: string | null;
  lastSyncedAt: Date | null;
  lastSyncErrorCode: string | null;
  createdAt: Date;
  updatedAt: Date;
}): CatalogConnectionRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    provider: parseCanonicalProvider(row.provider),
    externalShopId: row.externalShopId,
    displayName: row.displayName,
    isSimulator: row.isSimulator,
    status: row.status,
    feeRate: formatOptionalFeeRate(row.feeRate),
    capabilities: parseCapabilities(row.capabilities),
    simulatorFailMode: parseSimulatorFailMode(row.simulatorFailMode),
    simulatorFailListingId: row.simulatorFailListingId ?? null,
    lastSyncedAt: row.lastSyncedAt,
    lastSyncErrorCode: row.lastSyncErrorCode,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

const FAULT_CONTROL_IDEMPOTENCY_OPERATION = "PATCH_CONNECTION_FAULT_MODE";
const FAULT_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Tenant-scoped PostgreSQL/Prisma persistence adapter for CORE-03 catalog queries and sync upserts.
 *
 * Enforces:
 * - Server-derived `workspaceId` scoping on every query and cursor lookup.
 * - Latest-version `costCompleteness` filtering (never matches stale historical cost rows).
 * - Single batched `DISTINCT ON` cost lookup and `ROW_NUMBER() <= (N + 1)` bounded nested listings
 *   (zero N+1 queries, deterministic ordering `connection_id ASC, external_listing_id ASC, id ASC`).
 * - Idempotent listing upsert respecting ADR-003 nullable `external_variant_id` uniqueness.
 * - Fail-closed currency (`IDR`) and canonical provider (`simulator-a` | `simulator-b`) mapping.
 */
export class PrismaCatalogRepository
  implements CatalogPersistencePort, SimulatorFaultPersistencePort
{
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  public async listProducts(
    workspaceId: string,
    filter: CatalogProductListFilter,
    page: CursorPageRequest,
  ): Promise<CursorPageResult<CatalogProductSummaryRecord>> {
    const limit = normalizeCatalogPageLimit(page.limit);

    try {
      const conditions: Prisma.Sql[] = [Prisma.sql`p.workspace_id = ${workspaceId}::uuid`];

      if (filter.status) {
        conditions.push(Prisma.sql`p.status = ${filter.status}::product_status`);
      }

      if (filter.q) {
        const pattern = `%${filter.q}%`;
        conditions.push(
          Prisma.sql`(
            p.name ILIKE ${pattern}
            OR COALESCE(p.sku, '') ILIKE ${pattern}
            OR EXISTS (
              SELECT 1
              FROM marketplace_listings ml_search
              WHERE ml_search.workspace_id = p.workspace_id
                AND ml_search.product_id = p.id
                AND (
                  COALESCE(ml_search.title, '') ILIKE ${pattern}
                  OR COALESCE(ml_search.provider_sku, '') ILIKE ${pattern}
                )
            )
          )`,
        );
      }

      if (filter.category) {
        conditions.push(Prisma.sql`LOWER(COALESCE(p.category, '')) = LOWER(${filter.category})`);
      }

      if (filter.connectionId) {
        conditions.push(
          Prisma.sql`EXISTS (
            SELECT 1
            FROM marketplace_listings ml_conn
            WHERE ml_conn.workspace_id = p.workspace_id
              AND ml_conn.product_id = p.id
              AND ml_conn.connection_id = ${filter.connectionId}::uuid
          )`,
        );
      }

      if (filter.costCompleteness) {
        if (filter.costCompleteness === "INCOMPLETE") {
          conditions.push(
            Prisma.sql`(
              latest_cost.completeness IS NULL
              OR latest_cost.completeness = 'INCOMPLETE'::cost_completeness
            )`,
          );
        } else {
          conditions.push(
            Prisma.sql`latest_cost.completeness = ${filter.costCompleteness}::cost_completeness`,
          );
        }
      }

      if (page.cursor) {
        const cursorRow = await this.prisma.product.findUnique({
          where: {
            workspaceId_id: {
              workspaceId,
              id: page.cursor,
            },
          },
          select: {
            id: true,
            createdAt: true,
          },
        });

        if (!cursorRow) {
          throw new AppError({
            code: "VALIDATION_ERROR",
            message: "Cursor pagination tidak valid.",
            details: [{ field: "cursor", issue: "invalid_cursor" }],
          });
        }

        conditions.push(
          Prisma.sql`(p.created_at, p.id) < (${cursorRow.createdAt}, ${cursorRow.id}::uuid)`,
        );
      }

      const whereClause = Prisma.join(conditions, " AND ");
      const rows = await this.prisma.$queryRaw<RawProductSummaryRow[]>(Prisma.sql`
        SELECT
          p.id,
          p.workspace_id,
          p.name,
          p.sku,
          p.category,
          p.unit,
          p.status,
          p.created_at
        FROM products p
        LEFT JOIN LATERAL (
          SELECT pc.completeness
          FROM product_costs pc
          WHERE pc.workspace_id = p.workspace_id
            AND pc.product_id = p.id
          ORDER BY pc.version DESC
          LIMIT 1
        ) latest_cost ON TRUE
        WHERE ${whereClause}
        ORDER BY p.created_at DESC, p.id DESC
        LIMIT ${limit + 1}
      `);

      const hasMore = rows.length > limit;
      const sliced = hasMore ? rows.slice(0, limit) : rows;
      const nextCursor = hasMore ? (sliced[sliced.length - 1]?.id ?? null) : null;

      return {
        items: sliced.map((row) => ({
          id: row.id,
          workspaceId: row.workspace_id,
          name: row.name,
          sku: row.sku,
          category: row.category,
          unit: row.unit,
          status: row.status,
        })),
        nextCursor,
        hasMore,
      };
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async findLatestCostsByProductIds(
    workspaceId: string,
    productIds: readonly string[],
  ): Promise<ReadonlyMap<string, ProductCostRecord>> {
    const result = new Map<string, ProductCostRecord>();
    if (productIds.length === 0) {
      return result;
    }

    try {
      const uniqueIds = [...new Set(productIds)];
      const rows = await this.prisma.$queryRaw<RawProductCostRow[]>(Prisma.sql`
        SELECT DISTINCT ON (pc.product_id)
          pc.id,
          pc.workspace_id,
          pc.product_id,
          pc.version,
          pc.cogs,
          pc.packaging,
          pc.seller_discount,
          pc.ads_per_unit,
          pc.returns_per_unit,
          pc.other_fixed_per_unit,
          pc.completeness,
          pc.source,
          pc.assumptions,
          pc.currency_code,
          pc.created_by,
          pc.created_at
        FROM product_costs pc
        WHERE pc.workspace_id = ${workspaceId}::uuid
          AND pc.product_id = ANY(${uniqueIds}::uuid[])
        ORDER BY pc.product_id, pc.version DESC
      `);

      for (const row of rows) {
        result.set(row.product_id, {
          id: row.id,
          workspaceId: row.workspace_id,
          productId: row.product_id,
          version: Number(row.version),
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
          createdAt: new Date(row.created_at),
        });
      }

      return result;
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async listBoundedListingsByProductIds(
    workspaceId: string,
    productIds: readonly string[],
    options: { readonly maxPerProduct: number; readonly connectionId?: string },
  ): Promise<ReadonlyMap<string, BoundedProductListingsSlice>> {
    const result = new Map<string, BoundedProductListingsSlice>();
    if (productIds.length === 0) {
      return result;
    }

    const cap = Math.max(
      1,
      Math.min(Math.trunc(options.maxPerProduct), MAX_NESTED_LISTINGS_PER_PRODUCT),
    );
    const uniqueIds = [...new Set(productIds)];

    try {
      const connectionFilter = options.connectionId
        ? Prisma.sql`AND ml.connection_id = ${options.connectionId}::uuid`
        : Prisma.empty;

      const rows = await this.prisma.$queryRaw<RawBoundedListingRow[]>(Prisma.sql`
        SELECT
          ranked.id,
          ranked.workspace_id,
          ranked.connection_id,
          ranked.product_id,
          ranked.provider,
          ranked.external_listing_id,
          ranked.external_variant_id,
          ranked.variant_label,
          ranked.provider_sku,
          ranked.title,
          ranked.price,
          ranked.currency_code,
          ranked.stock_snapshot,
          ranked.status,
          ranked.freshness,
          ranked.observed_at,
          ranked.requires_reconciliation
        FROM (
          SELECT
            ml.id,
            ml.workspace_id,
            ml.connection_id,
            ml.product_id,
            mc.provider,
            ml.external_listing_id,
            ml.external_variant_id,
            ml.variant_label,
            ml.provider_sku,
            ml.title,
            ml.price,
            ml.currency_code,
            ml.stock_snapshot,
            ml.status,
            ml.freshness,
            ml.observed_at,
            ml.requires_reconciliation,
            ROW_NUMBER() OVER (
              PARTITION BY ml.product_id
              ORDER BY ml.connection_id ASC, ml.external_listing_id ASC, ml.id ASC
            ) AS rn
          FROM marketplace_listings ml
          INNER JOIN marketplace_connections mc
            ON mc.workspace_id = ml.workspace_id
            AND mc.id = ml.connection_id
          WHERE ml.workspace_id = ${workspaceId}::uuid
            AND ml.product_id = ANY(${uniqueIds}::uuid[])
            ${connectionFilter}
        ) ranked
        WHERE ranked.rn <= ${cap + 1}
        ORDER BY ranked.product_id ASC, ranked.rn ASC
      `);

      const grouped = new Map<string, CatalogNestedListingRecord[]>();
      for (const row of rows) {
        const list = grouped.get(row.product_id) ?? [];
        list.push({
          id: row.id,
          workspaceId: row.workspace_id,
          connectionId: row.connection_id,
          productId: row.product_id,
          provider: parseCanonicalProvider(row.provider),
          externalListingId: row.external_listing_id,
          externalVariantId: row.external_variant_id,
          variantLabel: row.variant_label,
          providerSku: row.provider_sku,
          title: row.title,
          price: toBigIntOrNull(row.price),
          currencyCode: toCurrencyCode(row.currency_code),
          stockSnapshot: formatStockSnapshot(row.stock_snapshot),
          status: row.status,
          freshness: row.freshness,
          observedAt: row.observed_at ? new Date(row.observed_at) : null,
          requiresReconciliation: Boolean(row.requires_reconciliation),
        });
        grouped.set(row.product_id, list);
      }

      for (const productId of uniqueIds) {
        const items = grouped.get(productId) ?? [];
        const hasMoreListings = items.length > cap;
        result.set(productId, {
          listings: hasMoreListings ? items.slice(0, cap) : items,
          hasMoreListings,
        });
      }

      return result;
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async findConnectionById(
    workspaceId: string,
    connectionId: string,
  ): Promise<CatalogConnectionRecord | null> {
    try {
      const row = await this.prisma.marketplaceConnection.findUnique({
        where: {
          workspaceId_id: {
            workspaceId,
            id: connectionId,
          },
        },
        select: {
          id: true,
          workspaceId: true,
          provider: true,
          externalShopId: true,
          displayName: true,
          isSimulator: true,
          status: true,
          feeRate: true,
          capabilities: true,
          simulatorFailMode: true,
          simulatorFailListingId: true,
          lastSyncedAt: true,
          lastSyncErrorCode: true,
          createdAt: true,
          updatedAt: true,
        },
      });
      return row ? mapConnectionRow(row) : null;
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async listConnections(
    workspaceId: string,
    filter: CatalogConnectionListFilter,
    page: CursorPageRequest,
  ): Promise<CursorPageResult<CatalogConnectionRecord>> {
    const limit = normalizeCatalogPageLimit(page.limit);

    try {
      if (page.cursor) {
        const cursorRow = await this.prisma.marketplaceConnection.findUnique({
          where: {
            workspaceId_id: {
              workspaceId,
              id: page.cursor,
            },
          },
          select: { id: true },
        });
        if (!cursorRow) {
          throw new AppError({
            code: "VALIDATION_ERROR",
            message: "Cursor pagination tidak valid.",
            details: [{ field: "cursor", issue: "invalid_cursor" }],
          });
        }
      }

      const rows = await this.prisma.marketplaceConnection.findMany({
        where: {
          workspaceId,
          ...(filter.provider ? { provider: filter.provider } : {}),
          ...(filter.status ? { status: filter.status } : {}),
        },
        select: {
          id: true,
          workspaceId: true,
          provider: true,
          externalShopId: true,
          displayName: true,
          isSimulator: true,
          status: true,
          feeRate: true,
          capabilities: true,
          simulatorFailMode: true,
          simulatorFailListingId: true,
          lastSyncedAt: true,
          lastSyncErrorCode: true,
          createdAt: true,
          updatedAt: true,
        },
        orderBy: [{ provider: "asc" }, { createdAt: "asc" }, { id: "asc" }],
        take: limit + 1,
        ...(page.cursor
          ? {
              cursor: { workspaceId_id: { workspaceId, id: page.cursor } },
              skip: 1,
            }
          : {}),
      });

      const hasMore = rows.length > limit;
      const sliced = hasMore ? rows.slice(0, limit) : rows;
      const nextCursor = hasMore ? (sliced[sliced.length - 1]?.id ?? null) : null;

      return {
        items: sliced.map(mapConnectionRow),
        nextCursor,
        hasMore,
      };
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async listProductsForMatching(
    workspaceId: string,
    tx?: TransactionScope,
  ): Promise<readonly ProductMatchCandidate[]> {
    const client = resolvePrismaClient(this.prisma, tx);
    try {
      return await client.product.findMany({
        where: { workspaceId },
        select: {
          id: true,
          sku: true,
          name: true,
          status: true,
        },
      });
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async listExistingListingsByConnection(
    workspaceId: string,
    connectionId: string,
    tx?: TransactionScope,
  ): Promise<readonly ExistingConnectionListingMapping[]> {
    const client = resolvePrismaClient(this.prisma, tx);
    try {
      return await client.marketplaceListing.findMany({
        where: {
          workspaceId,
          connectionId,
        },
        select: {
          id: true,
          productId: true,
          externalListingId: true,
          externalVariantId: true,
        },
      });
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async applySyncedListings(
    workspaceId: string,
    connectionId: string,
    plan: readonly SyncListingUpsertPlanItem[],
    syncedAt: Date,
    tx: TransactionScope,
    expectedResetEpoch?: bigint,
  ): Promise<{ readonly syncedCount: number }> {
    const client = resolvePrismaClient(this.prisma, tx);

    try {
      await lockAndVerifyActiveWorkspaceForMutation(client, workspaceId, expectedResetEpoch);

      const connection = await client.marketplaceConnection.findUnique({
        where: {
          workspaceId_id: {
            workspaceId,
            id: connectionId,
          },
        },
        select: { id: true },
      });

      if (!connection) {
        throw new AppError({
          code: "NOT_FOUND",
          message: "Koneksi toko tidak ditemukan pada workspace ini.",
        });
      }

      let syncedCount = 0;

      for (const item of plan) {
        let productId = item.targetProductId;

        if (productId !== null) {
          const ownedProduct = await client.product.findUnique({
            where: {
              workspaceId_id: {
                workspaceId,
                id: productId,
              },
            },
            select: { id: true },
          });
          if (!ownedProduct) {
            throw new AppError({
              code: "NOT_FOUND",
              message: "Produk tujuan tidak ditemukan pada workspace ini.",
            });
          }
        } else {
          const fallbackName =
            item.newProductName?.trim() ||
            item.listing.title?.trim() ||
            `Produk ${item.listing.externalListingId}`;
          const createdProduct = await client.product.create({
            data: {
              workspaceId,
              name: fallbackName.slice(0, 240),
              sku: item.newProductSku ? item.newProductSku.slice(0, 120) : null,
              unit: "pcs",
              attributes: {},
              version: 1,
              status: "ACTIVE",
            },
            select: { id: true },
          });
          productId = createdProduct.id;
        }

        const existingListing = await client.marketplaceListing.findFirst({
          where: {
            workspaceId,
            connectionId,
            externalListingId: item.listing.externalListingId,
            externalVariantId: item.listing.externalVariantId,
          },
          select: {
            id: true,
            version: true,
            price: true,
            stockSnapshot: true,
            status: true,
            title: true,
            providerSku: true,
            variantLabel: true,
          },
        });

        if (existingListing) {
          const existingStock = formatStockSnapshot(existingListing.stockSnapshot);
          const snapshotChanged =
            existingListing.price !== item.listing.price ||
            existingStock !== item.listing.stockSnapshot ||
            existingListing.status !== item.listing.status ||
            existingListing.title !== item.listing.title ||
            existingListing.providerSku !== item.listing.providerSku ||
            existingListing.variantLabel !== item.listing.variantLabel;

          await client.marketplaceListing.update({
            where: {
              workspaceId_id: {
                workspaceId,
                id: existingListing.id,
              },
            },
            data: {
              variantLabel: item.listing.variantLabel,
              providerSku: item.listing.providerSku,
              title: item.listing.title,
              price: item.listing.price,
              currencyCode: item.listing.currencyCode,
              stockSnapshot: item.listing.stockSnapshot,
              status: item.listing.status,
              version: snapshotChanged ? existingListing.version + 1 : existingListing.version,
              freshness: "FRESH",
              observedAt: item.listing.observedAt,
              syncedAt,
              lastSyncErrorCode: null,
            },
          });
        } else {
          await client.marketplaceListing.create({
            data: {
              workspaceId,
              connectionId,
              productId,
              externalListingId: item.listing.externalListingId,
              externalVariantId: item.listing.externalVariantId,
              variantLabel: item.listing.variantLabel,
              providerSku: item.listing.providerSku,
              title: item.listing.title,
              price: item.listing.price,
              currencyCode: item.listing.currencyCode,
              stockSnapshot: item.listing.stockSnapshot,
              status: item.listing.status,
              version: 1,
              freshness: "FRESH",
              observedAt: item.listing.observedAt,
              syncedAt,
              lastSyncErrorCode: null,
            },
          });
        }

        syncedCount += 1;
      }

      return { syncedCount };
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async markConnectionSyncSucceeded(
    workspaceId: string,
    connectionId: string,
    syncedAt: Date,
    tx: TransactionScope,
  ): Promise<void> {
    const client = resolvePrismaClient(this.prisma, tx);
    try {
      await client.marketplaceConnection.update({
        where: {
          workspaceId_id: {
            workspaceId,
            id: connectionId,
          },
        },
        data: {
          lastSyncedAt: syncedAt,
          lastSyncErrorCode: null,
          lastSyncErrorAt: null,
        },
      });
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async markConnectionSyncFailed(
    workspaceId: string,
    connectionId: string,
    errorCode: string,
    failedAt: Date,
    tx?: TransactionScope,
    expectedResetEpoch?: bigint,
  ): Promise<void> {
    const runWork = async (client: PrismaClientOrTransaction): Promise<void> => {
      if (expectedResetEpoch !== undefined) {
        const wsRows = await client.$queryRaw<
          readonly { readonly reset_state: string; readonly reset_epoch: bigint | string }[]
        >(Prisma.sql`
          SELECT reset_state::text AS reset_state, reset_epoch
          FROM workspaces
          WHERE id = ${workspaceId}::uuid
          FOR SHARE
        `);
        const ws = wsRows[0];
        if (!ws || ws.reset_state !== "ACTIVE" || BigInt(ws.reset_epoch) !== expectedResetEpoch) {
          return;
        }
      }

      await client.marketplaceConnection.update({
        where: {
          workspaceId_id: {
            workspaceId,
            id: connectionId,
          },
        },
        data: {
          lastSyncErrorCode: errorCode.slice(0, 80),
          lastSyncErrorAt: failedAt,
        },
      });
    };

    try {
      if (tx) {
        await runWork(resolvePrismaClient(this.prisma, tx));
      } else {
        await this.prisma.$transaction(runWork, DEFAULT_TX_OPTIONS);
      }
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async updateConnectionSimulatorFaultConfig(
    workspaceId: string,
    connectionId: string,
    failMode: SimulatorFailMode,
    failListingId: string | null,
    updatedAt: Date,
    tx: TransactionScope,
    expectedResetEpoch?: bigint,
  ): Promise<void> {
    const client = resolvePrismaClient(this.prisma, tx);
    try {
      await lockAndVerifyActiveWorkspaceForMutation(client, workspaceId, expectedResetEpoch);

      await client.marketplaceConnection.update({
        where: {
          workspaceId_id: {
            workspaceId,
            id: connectionId,
          },
        },
        data: {
          simulatorFailMode: failMode,
          simulatorFailListingId: failMode === "NORMAL" ? null : failListingId,
          updatedAt,
        },
      });
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async findFaultControlIdempotency(
    workspaceId: string,
    idempotencyKey: string,
  ): Promise<StoredFaultIdempotencyHit | null> {
    try {
      const row = await this.prisma.idempotencyRecord.findUnique({
        where: {
          workspaceId_operation_idempotencyKey: {
            workspaceId,
            operation: FAULT_CONTROL_IDEMPOTENCY_OPERATION,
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

      const parsed = updateConnectionFaultModeResponseDtoSchema.safeParse(row.responseSnapshot);
      return {
        requestHash: row.requestHash,
        status: row.status,
        responseSnapshot: parsed.success ? parsed.data : null,
      };
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async saveFaultControlIdempotency(
    input: {
      readonly workspaceId: string;
      readonly actorId: string;
      readonly connectionId: string;
      readonly idempotencyKey: string;
      readonly requestHash: string;
      readonly responseSnapshot: UpdateConnectionFaultModeResponseDto;
      readonly completedAt: Date;
    },
    tx: TransactionScope,
  ): Promise<void> {
    const client = resolvePrismaClient(this.prisma, tx);
    try {
      await client.idempotencyRecord.upsert({
        where: {
          workspaceId_operation_idempotencyKey: {
            workspaceId: input.workspaceId,
            operation: FAULT_CONTROL_IDEMPOTENCY_OPERATION,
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
          operation: FAULT_CONTROL_IDEMPOTENCY_OPERATION,
          idempotencyKey: input.idempotencyKey,
          requestHash: input.requestHash,
          status: "COMPLETED",
          resourceType: "MarketplaceConnection",
          resourceId: input.connectionId,
          responseSnapshot: input.responseSnapshot as unknown as Prisma.InputJsonValue,
          createdAt: input.completedAt,
          expiresAt: new Date(input.completedAt.getTime() + FAULT_IDEMPOTENCY_TTL_MS),
          completedAt: input.completedAt,
        },
      });
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }
}
