import { Prisma, type PrismaClient } from "@prisma/client";
import {
  AppError,
  patchProductCostResponseDtoSchema,
  type CreateProductCostVersionInput,
  type LockedProductForCostUpdate,
  type ProductCostPersistencePort,
  type ProductCostRecord,
  type ProductStatus,
  type SaveProductCostIdempotencyInput,
  type StoredProductCostIdempotencyHit,
  type TransactionScope,
} from "@carilaba/domain";

import { mapPrismaErrorToAppError } from "../errors/prisma-error-mapper";
import { resolvePrismaClient } from "../unit-of-work";
import { toCurrencyCode } from "./catalog-repositories";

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

/**
 * Tenant-scoped PostgreSQL/Prisma adapter for CORE-05 immutable ProductCost versioning.
 *
 * Concurrency & integrity guarantees:
 * - Serializes concurrent updates per `(workspace_id, product_id)` via `SELECT ... FOR UPDATE`
 *   on `products` so initial version `0 -> 1` and subsequent `V -> V + 1` updates cannot race.
 * - Strictly append-only inserts into `product_costs` (historical versions are never mutated).
 * - Atomic `READY -> STALE` invalidation on `price_recommendations` within the same transaction.
 * - Transactional idempotency lookup and persistence in `idempotency_records`.
 */
export class PrismaProductCostRepository implements ProductCostPersistencePort {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  public async lockProductForCostUpdate(
    workspaceId: string,
    productId: string,
    tx: TransactionScope,
  ): Promise<LockedProductForCostUpdate | null> {
    const client = resolvePrismaClient(this.prisma, tx);
    try {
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
          expiresAt: new Date(input.completedAt.getTime() + COST_UPDATE_IDEMPOTENCY_TTL_MS),
          completedAt: input.completedAt,
        },
      });
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }
}
