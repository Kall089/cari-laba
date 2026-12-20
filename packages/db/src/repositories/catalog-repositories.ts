import type { Prisma, PrismaClient } from "@prisma/client";
import {
  AppError,
  parseNullableDecimalRate,
  providerCapabilitySchema,
  simulatorFailModeSchema,
  type CurrencyCode,
  type CursorPageRequest,
  type CursorPageResult,
  type MarketplaceConnectionRecord,
  type MarketplaceConnectionRepository,
  type MarketplaceListingRecord,
  type MarketplaceListingRepository,
  type ProductCostRecord,
  type ProductListFilter,
  type ProductRecord,
  type ProductRepository,
  type ProviderCapability,
  type SimulatorFailMode,
} from "@carilaba/domain";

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

function parseSimulatorFailMode(value: string | null): SimulatorFailMode | null {
  if (value === null) {
    return null;
  }
  const parsed = simulatorFailModeSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * Maps a PostgreSQL CHAR(3) currency_code column to the MVP Inti CurrencyCode ("IDR").
 * Handles SQL CHAR(n) trailing-space padding and fails closed with a safe persistence AppError
 * for any unsupported or malformed currency value (never coerces non-IDR into "IDR" and never
 * echoes raw database input in public error messages).
 */
export function toCurrencyCode(raw: string): CurrencyCode {
  if (typeof raw === "string" && raw.trimEnd() === "IDR") {
    return "IDR";
  }

  throw new AppError({
    code: "INTERNAL_ERROR",
    category: "PERSISTENCE",
    message: "Data mata uang pada penyimpanan tidak didukung.",
  });
}

function mapConnectionRow(row: {
  id: string;
  workspaceId: string;
  provider: string;
  displayName: string;
  isSimulator: boolean;
  status: MarketplaceConnectionRecord["status"];
  feeRate: Prisma.Decimal | null;
  capabilities: Prisma.JsonValue;
  simulatorFailMode: string | null;
  lastSyncedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}): MarketplaceConnectionRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    provider: row.provider,
    displayName: row.displayName,
    isSimulator: row.isSimulator,
    status: row.status,
    feeRate: row.feeRate === null ? null : parseNullableDecimalRate(row.feeRate.toFixed(6)),
    capabilities: parseCapabilities(row.capabilities),
    simulatorFailMode: parseSimulatorFailMode(row.simulatorFailMode),
    lastSyncedAt: row.lastSyncedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapProductRow(row: {
  id: string;
  workspaceId: string;
  sku: string | null;
  name: string;
  category: string | null;
  unit: string;
  status: ProductRecord["status"];
  attributes: Prisma.JsonValue;
  createdAt: Date;
  updatedAt: Date;
}): ProductRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    sku: row.sku,
    name: row.name,
    category: row.category,
    unit: row.unit,
    status: row.status,
    attributes: toRecordObject(row.attributes),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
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

function mapListingRow(row: {
  id: string;
  workspaceId: string;
  connectionId: string;
  productId: string;
  externalListingId: string;
  externalVariantId: string | null;
  variantLabel: string | null;
  providerSku: string | null;
  title: string | null;
  price: bigint | null;
  currencyCode: string;
  status: MarketplaceListingRecord["status"];
  version: number;
  freshness: MarketplaceListingRecord["freshness"];
  observedAt: Date | null;
  updatedAt: Date;
}): MarketplaceListingRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    connectionId: row.connectionId,
    productId: row.productId,
    externalListingId: row.externalListingId,
    externalVariantId: row.externalVariantId,
    variantLabel: row.variantLabel,
    providerSku: row.providerSku,
    title: row.title,
    price: row.price,
    currencyCode: toCurrencyCode(row.currencyCode),
    status: row.status,
    version: row.version,
    freshness: row.freshness,
    observedAt: row.observedAt,
    updatedAt: row.updatedAt,
  };
}

export class PrismaMarketplaceConnectionRepository implements MarketplaceConnectionRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  public async findById(
    workspaceId: string,
    connectionId: string,
  ): Promise<MarketplaceConnectionRecord | null> {
    const row = await this.prisma.marketplaceConnection.findUnique({
      where: {
        workspaceId_id: { workspaceId, id: connectionId },
      },
    });
    return row ? mapConnectionRow(row) : null;
  }

  public async listByWorkspace(
    workspaceId: string,
  ): Promise<readonly MarketplaceConnectionRecord[]> {
    const rows = await this.prisma.marketplaceConnection.findMany({
      where: { workspaceId },
      orderBy: [{ provider: "asc" }, { createdAt: "asc" }],
    });
    return rows.map(mapConnectionRow);
  }
}

export class PrismaProductRepository implements ProductRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  public async findById(workspaceId: string, productId: string): Promise<ProductRecord | null> {
    const row = await this.prisma.product.findUnique({
      where: {
        workspaceId_id: { workspaceId, id: productId },
      },
    });
    return row ? mapProductRow(row) : null;
  }

  public async list(
    workspaceId: string,
    filter: ProductListFilter,
    page: CursorPageRequest,
  ): Promise<CursorPageResult<ProductRecord>> {
    const limit = normalizePageLimit(page.limit);

    const where: Prisma.ProductWhereInput = {
      workspaceId,
      ...(filter.status ? { status: filter.status } : {}),
      ...(filter.search
        ? {
            OR: [
              { name: { contains: filter.search, mode: "insensitive" } },
              { sku: { contains: filter.search, mode: "insensitive" } },
            ],
          }
        : {}),
      ...(filter.connectionId
        ? {
            listings: {
              some: {
                workspaceId,
                connectionId: filter.connectionId,
              },
            },
          }
        : {}),
      ...(filter.completeness
        ? {
            costs: {
              some: {
                workspaceId,
                completeness: filter.completeness,
              },
            },
          }
        : {}),
    };

    const rows = await this.prisma.product.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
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
      items: sliced.map(mapProductRow),
      nextCursor,
      hasMore,
    };
  }

  public async findLatestCost(
    workspaceId: string,
    productId: string,
  ): Promise<ProductCostRecord | null> {
    const row = await this.prisma.productCost.findFirst({
      where: {
        workspaceId,
        productId,
      },
      orderBy: { version: "desc" },
    });
    return row ? mapProductCostRow(row) : null;
  }
}

export class PrismaMarketplaceListingRepository implements MarketplaceListingRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  public async findById(
    workspaceId: string,
    listingId: string,
  ): Promise<MarketplaceListingRecord | null> {
    const row = await this.prisma.marketplaceListing.findUnique({
      where: {
        workspaceId_id: { workspaceId, id: listingId },
      },
    });
    return row ? mapListingRow(row) : null;
  }

  public async findManyByIds(
    workspaceId: string,
    listingIds: readonly string[],
  ): Promise<readonly MarketplaceListingRecord[]> {
    if (listingIds.length === 0) {
      return [];
    }
    const rows = await this.prisma.marketplaceListing.findMany({
      where: {
        workspaceId,
        id: { in: [...listingIds] },
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    return rows.map(mapListingRow);
  }

  public async listByProduct(
    workspaceId: string,
    productId: string,
  ): Promise<readonly MarketplaceListingRecord[]> {
    const rows = await this.prisma.marketplaceListing.findMany({
      where: {
        workspaceId,
        productId,
      },
      orderBy: [{ connectionId: "asc" }, { externalListingId: "asc" }],
    });
    return rows.map(mapListingRow);
  }
}
