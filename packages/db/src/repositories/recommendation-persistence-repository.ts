import { Prisma, type PrismaClient } from "@prisma/client";
import {
  AppError,
  formatDecimalRate,
  parseCanonicalProvider,
  parseDecimalRate,
  parseSalesUnitsToScaled,
  providerCapabilitySchema,
  VOLUME_UNITS_SCALE,
  VOLUME_UNITS_SCALE_FACTOR,
  type CreatePriceRecommendationPersistenceInput,
  type DecimalRate,
  type ListingSalesStatSnapshot,
  type PersistedPriceRecommendationRecord,
  type ProductCostRecord,
  type ProviderCapability,
  type RecommendationListingContext,
  type RecommendationPersistencePort,
  type TransactionScope,
} from "@carilaba/domain";

import { mapPrismaErrorToAppError } from "../errors/prisma-error-mapper";
import { DEFAULT_TX_OPTIONS, resolvePrismaClient } from "../unit-of-work";
import { toCurrencyCode } from "./catalog-repositories";
import { lockAndVerifyActiveWorkspaceForMutation } from "./workspace-fence";

function toRecordObject(value: Prisma.JsonValue | unknown): Readonly<Record<string, unknown>> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function toRecordArray(
  value: Prisma.JsonValue | unknown,
): readonly Readonly<Record<string, unknown>>[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter(
    (item): item is Record<string, unknown> =>
      item !== null && typeof item === "object" && !Array.isArray(item),
  );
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

function formatNumeric9_6(rate: DecimalRate): string {
  return formatDecimalRate(rate, { minDecimals: 6, trimTrailingZeros: false });
}

function formatNumeric18_3FromScaled(unitsScaled: bigint): string {
  const isNegative = unitsScaled < 0n;
  const abs = isNegative ? -unitsScaled : unitsScaled;
  const intPart = (abs / VOLUME_UNITS_SCALE_FACTOR).toString(10);
  const fracPart = (abs % VOLUME_UNITS_SCALE_FACTOR).toString(10).padStart(VOLUME_UNITS_SCALE, "0");
  return isNegative ? `-${intPart}.${fracPart}` : `${intPart}.${fracPart}`;
}

function formatDateOnlyUtc(value: Date | string): string {
  if (typeof value === "string") {
    return value.slice(0, 10);
  }
  return value.toISOString().slice(0, 10);
}

export function parsePgNumericUnits(raw: Prisma.Decimal | string): bigint {
  if (typeof raw === "string") {
    return parseSalesUnitsToScaled(raw.trim(), "units");
  }

  if (Prisma.Decimal.isDecimal(raw)) {
    if (!raw.isFinite()) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "Nilai volume units harus berupa angka desimal terbatas yang valid.",
        details: [{ field: "units", issue: "invalid_volume_units" }],
      });
    }
    if (raw.decimalPlaces() > VOLUME_UNITS_SCALE) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "Nilai volume units melebihi presisi maksimal 3 angka di belakang koma.",
        details: [{ field: "units", issue: "invalid_volume_precision" }],
      });
    }
    return parseSalesUnitsToScaled(raw.toFixed(VOLUME_UNITS_SCALE), "units");
  }

  throw new AppError({
    code: "VALIDATION_ERROR",
    message: "Nilai volume units tidak memiliki tipe NUMERIC(18,3) yang valid.",
    details: [{ field: "units", issue: "invalid_volume_units" }],
  });
}

function isEstimatedSalesSource(source: string): boolean {
  return source.trim().toUpperCase().includes("ESTIMATE");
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

interface RawLatestSalesStatRow {
  id: string;
  workspace_id: string;
  listing_id: string;
  period_start: Date | string;
  period_end: Date | string;
  period_type: string;
  units: Prisma.Decimal | string;
  source: string;
  source_reference: string | null;
  observed_at: Date | null;
}

function mapPersistedRecommendationRow(row: {
  id: string;
  workspaceId: string;
  listingId: string;
  productId: string;
  agentRunId: string | null;
  mode: PersistedPriceRecommendationRecord["mode"];
  targetMarginPct: Prisma.Decimal | null;
  explicitPrice: bigint | null;
  relativePricePct: Prisma.Decimal | null;
  expectedPrice: bigint;
  targetPrice: bigint;
  feeRate: Prisma.Decimal;
  unitCost: bigint;
  currentContribution: bigint;
  targetContribution: bigint;
  currentMargin: Prisma.Decimal;
  targetMargin: Prisma.Decimal;
  monthlyUnits: Prisma.Decimal | null;
  monthlyDelta: bigint | null;
  costVersion: number;
  snapshotVersion: number;
  costCompleteness: PersistedPriceRecommendationRecord["costCompleteness"];
  currencyCode: string;
  assumptions: Prisma.JsonValue;
  riskScenarios: Prisma.JsonValue;
  inputProvenance: Prisma.JsonValue;
  status: PersistedPriceRecommendationRecord["status"];
  expiresAt: Date | null;
  createdAt: Date;
}): PersistedPriceRecommendationRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    listingId: row.listingId,
    productId: row.productId,
    agentRunId: row.agentRunId,
    mode: row.mode,
    targetMarginPct:
      row.targetMarginPct === null
        ? null
        : parseDecimalRate(row.targetMarginPct.toFixed(6), "targetMarginPct"),
    explicitPrice: row.explicitPrice,
    relativePricePct:
      row.relativePricePct === null
        ? null
        : parseDecimalRate(row.relativePricePct.toFixed(6), "relativePricePct"),
    expectedPrice: row.expectedPrice,
    targetPrice: row.targetPrice,
    feeRate: parseDecimalRate(row.feeRate.toFixed(6), "feeRate"),
    unitCost: row.unitCost,
    currentContribution: row.currentContribution,
    targetContribution: row.targetContribution,
    currentMargin: parseDecimalRate(row.currentMargin.toFixed(6), "currentMargin"),
    targetMargin: parseDecimalRate(row.targetMargin.toFixed(6), "targetMargin"),
    monthlyUnitsScaled: row.monthlyUnits === null ? null : parsePgNumericUnits(row.monthlyUnits),
    monthlyDelta: row.monthlyDelta,
    costVersion: row.costVersion,
    snapshotVersion: row.snapshotVersion,
    costCompleteness: row.costCompleteness,
    currencyCode: toCurrencyCode(row.currencyCode),
    assumptions: toRecordObject(row.assumptions),
    riskScenarios: toRecordArray(row.riskScenarios),
    inputProvenance: toRecordObject(row.inputProvenance),
    status: row.status,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
  };
}

/**
 * Tenant-scoped PostgreSQL/Prisma persistence adapter for CORE-06 deterministic
 * `price_recommendations` snapshots.
 *
 * Guarantees:
 * - Zero N+1 queries via batched loading (`DISTINCT ON` for latest costs and monthly sales stats).
 * - Strict `workspaceId` scoping on every read and write.
 * - Immutable financial calculation fields after insert; status transitions (`READY -> STALE/EXPIRED`)
 *   never alter stored calculation values.
 * - Nullable `expires_at` preserved (never fabricates a 15-minute proposal expiry).
 */
export class PrismaPriceRecommendationRepository implements RecommendationPersistencePort {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  public async loadListingContextsForRecommendation(
    workspaceId: string,
    listingIds: readonly string[],
    tx?: TransactionScope,
  ): Promise<ReadonlyMap<string, RecommendationListingContext>> {
    const result = new Map<string, RecommendationListingContext>();
    if (listingIds.length === 0) {
      return result;
    }

    const uniqueListingIds = Array.from(new Set(listingIds));
    const client = resolvePrismaClient(this.prisma, tx);

    try {
      const listings = await client.marketplaceListing.findMany({
        where: {
          workspaceId,
          id: { in: uniqueListingIds },
        },
      });

      if (listings.length === 0) {
        return result;
      }

      const productIds = Array.from(new Set(listings.map((l) => l.productId)));
      const connectionIds = Array.from(new Set(listings.map((l) => l.connectionId)));
      const foundListingIds = listings.map((l) => l.id);

      const [products, connections, latestCostRows, latestSalesRows, activeExecReservations] =
        await Promise.all([
          client.product.findMany({
            where: {
              workspaceId,
              id: { in: productIds },
            },
          }),
          client.marketplaceConnection.findMany({
            where: {
              workspaceId,
              id: { in: connectionIds },
            },
          }),
          client.$queryRaw<RawLatestProductCostRow[]>(Prisma.sql`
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
            AND product_id IN (${Prisma.join(productIds.map((id) => Prisma.sql`${id}::uuid`))})
          ORDER BY product_id ASC, version DESC
        `),
          client.$queryRaw<RawLatestSalesStatRow[]>(Prisma.sql`
          SELECT DISTINCT ON (listing_id)
            id,
            workspace_id,
            listing_id,
            period_start,
            period_end,
            period_type,
            units,
            source,
            source_reference,
            observed_at
          FROM listing_sales_stats
          WHERE workspace_id = ${workspaceId}::uuid
            AND listing_id IN (${Prisma.join(foundListingIds.map((id) => Prisma.sql`${id}::uuid`))})
            AND UPPER(BTRIM(period_type)) = 'MONTH'
          ORDER BY listing_id ASC, period_end DESC, period_start DESC, observed_at DESC NULLS LAST, created_at DESC, id DESC
        `),
          client.listingReservation.findMany({
            where: {
              workspaceId,
              listingId: { in: foundListingIds },
              holderType: "EXECUTION",
              releasedAt: null,
            },
            select: {
              listingId: true,
              reason: true,
              executionId: true,
            },
          }),
        ]);

      const productById = new Map(products.map((p) => [p.id, p]));
      const connectionById = new Map(connections.map((c) => [c.id, c]));
      const costByProductId = new Map<string, ProductCostRecord>();

      for (const row of latestCostRows) {
        costByProductId.set(row.product_id, {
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
        });
      }

      const salesByListingId = new Map<string, ListingSalesStatSnapshot>();
      for (const row of latestSalesRows) {
        salesByListingId.set(row.listing_id, {
          id: row.id,
          workspaceId: row.workspace_id,
          listingId: row.listing_id,
          periodStart: formatDateOnlyUtc(row.period_start),
          periodEnd: formatDateOnlyUtc(row.period_end),
          periodType: row.period_type,
          unitsScaled: parsePgNumericUnits(row.units),
          source: row.source,
          sourceReference: row.source_reference,
          observedAt: row.observed_at,
          isEstimated: isEstimatedSalesSource(row.source),
        });
      }

      const execReservationByListingId = new Map(
        activeExecReservations.map((r) => [
          r.listingId,
          { reason: r.reason, executionId: r.executionId },
        ]),
      );

      for (const listing of listings) {
        const product = productById.get(listing.productId);
        const connection = connectionById.get(listing.connectionId);
        if (!product || !connection) {
          continue;
        }

        result.set(listing.id, {
          listing: {
            id: listing.id,
            workspaceId: listing.workspaceId,
            connectionId: listing.connectionId,
            productId: listing.productId,
            externalListingId: listing.externalListingId,
            externalVariantId: listing.externalVariantId,
            variantLabel: listing.variantLabel,
            title: listing.title,
            price: listing.price,
            currencyCode: toCurrencyCode(listing.currencyCode),
            status: listing.status,
            version: listing.version,
            freshness: listing.freshness,
            observedAt: listing.observedAt,
            requiresReconciliation: listing.requiresReconciliation,
          },
          product: {
            id: product.id,
            workspaceId: product.workspaceId,
            name: product.name,
            unit: product.unit,
            status: product.status,
          },
          connection: {
            id: connection.id,
            workspaceId: connection.workspaceId,
            provider: parseCanonicalProvider(connection.provider),
            displayName: connection.displayName,
            isSimulator: connection.isSimulator,
            status: connection.status,
            feeRate:
              connection.feeRate === null
                ? null
                : parseDecimalRate(connection.feeRate.toFixed(6), "connection.feeRate"),
            capabilities: parseCapabilities(connection.capabilities),
          },
          latestCost: costByProductId.get(product.id) ?? null,
          latestMonthlySalesStat: salesByListingId.get(listing.id) ?? null,
          activeExecutionReservation: execReservationByListingId.get(listing.id) ?? null,
        });
      }

      return result;
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async createRecommendations(
    inputs: readonly CreatePriceRecommendationPersistenceInput[],
    tx: TransactionScope,
    options?: { readonly expectedResetEpoch?: bigint },
  ): Promise<readonly PersistedPriceRecommendationRecord[]> {
    if (inputs.length === 0) {
      return [];
    }

    const client = resolvePrismaClient(this.prisma, tx);
    const created: PersistedPriceRecommendationRecord[] = [];

    try {
      const workspaceIds = Array.from(new Set(inputs.map((i) => i.workspaceId))).sort((a, b) =>
        a < b ? -1 : a > b ? 1 : 0,
      );
      for (const workspaceId of workspaceIds) {
        await lockAndVerifyActiveWorkspaceForMutation(
          client,
          workspaceId,
          options?.expectedResetEpoch,
        );
      }

      // CP06-F05 Transactional execution fencing: when recommendations belong to an AgentRun,
      // lock the referenced `agent_runs` row FOR UPDATE and require `status = 'RUNNING'` inside
      // the same transaction so timed-out/failed runs can never commit late recommendations.
      const fencedRuns = new Map<
        string,
        { readonly workspaceId: string; readonly runId: string }
      >();
      for (const input of inputs) {
        if (input.agentRunId !== null) {
          fencedRuns.set(`${input.workspaceId}:${input.agentRunId}`, {
            workspaceId: input.workspaceId,
            runId: input.agentRunId,
          });
        }
      }

      for (const fence of fencedRuns.values()) {
        const rows = await client.$queryRaw<Array<{ readonly status: string }>>`
          SELECT status::text AS status
          FROM agent_runs
          WHERE workspace_id = ${fence.workspaceId}::uuid
            AND id = ${fence.runId}::uuid
          FOR UPDATE
        `;
        const runRow = rows[0];
        if (!runRow || runRow.status !== "RUNNING") {
          throw new AppError({
            code: "VERSION_CONFLICT",
            message:
              "Agent run sudah tidak berada dalam status aktif (RUNNING); penyimpanan rekomendasi dibatalkan.",
          });
        }
      }

      for (const input of inputs) {
        const row = await client.priceRecommendation.create({
          data: {
            workspaceId: input.workspaceId,
            listingId: input.listingId,
            productId: input.productId,
            agentRunId: input.agentRunId,
            mode: input.mode,
            targetMarginPct:
              input.targetMarginPct === null ? null : formatNumeric9_6(input.targetMarginPct),
            explicitPrice: input.explicitPrice,
            relativePricePct:
              input.relativePricePct === null ? null : formatNumeric9_6(input.relativePricePct),
            expectedPrice: input.expectedPrice,
            targetPrice: input.targetPrice,
            feeRate: formatNumeric9_6(input.feeRate),
            unitCost: input.unitCost,
            currentContribution: input.currentContribution,
            targetContribution: input.targetContribution,
            currentMargin: formatNumeric9_6(input.currentMargin),
            targetMargin: formatNumeric9_6(input.targetMargin),
            monthlyUnits:
              input.monthlyUnitsScaled === null
                ? null
                : formatNumeric18_3FromScaled(input.monthlyUnitsScaled),
            monthlyDelta: input.monthlyDelta,
            costVersion: input.costVersion,
            snapshotVersion: input.snapshotVersion,
            costCompleteness: input.costCompleteness,
            currencyCode: input.currencyCode,
            assumptions: input.assumptions as Prisma.InputJsonValue,
            riskScenarios: input.riskScenarios as unknown as Prisma.InputJsonValue,
            inputProvenance: input.inputProvenance as Prisma.InputJsonValue,
            status: "READY",
            expiresAt: input.expiresAt,
          },
        });
        created.push(mapPersistedRecommendationRow(row));
      }

      return created;
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async findRecommendationById(
    workspaceId: string,
    recommendationId: string,
    tx?: TransactionScope,
  ): Promise<PersistedPriceRecommendationRecord | null> {
    const client = resolvePrismaClient(this.prisma, tx);
    try {
      const row = await client.priceRecommendation.findUnique({
        where: {
          workspaceId_id: {
            workspaceId,
            id: recommendationId,
          },
        },
      });
      return row ? mapPersistedRecommendationRow(row) : null;
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async findRecommendationsByIds(
    workspaceId: string,
    recommendationIds: readonly string[],
    tx?: TransactionScope,
  ): Promise<readonly PersistedPriceRecommendationRecord[]> {
    if (recommendationIds.length === 0) {
      return [];
    }
    const client = resolvePrismaClient(this.prisma, tx);
    try {
      const rows = await client.priceRecommendation.findMany({
        where: {
          workspaceId,
          id: { in: [...recommendationIds] },
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      });
      return rows.map(mapPersistedRecommendationRow);
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async markRecommendationStatus(
    workspaceId: string,
    recommendationId: string,
    status: "STALE" | "EXPIRED",
    tx?: TransactionScope,
    options?: { readonly expectedResetEpoch?: bigint },
  ): Promise<boolean> {
    const run = async (client: ReturnType<typeof resolvePrismaClient>) => {
      if (options?.expectedResetEpoch !== undefined) {
        await lockAndVerifyActiveWorkspaceForMutation(
          client,
          workspaceId,
          options.expectedResetEpoch,
        );
      }
      const updated = await client.priceRecommendation.updateMany({
        where: {
          workspaceId,
          id: recommendationId,
          status: "READY",
        },
        data: {
          status,
        },
      });
      return updated.count > 0;
    };

    try {
      if (tx) {
        return await run(resolvePrismaClient(this.prisma, tx));
      }
      return await this.prisma.$transaction(async (innerTx) => run(innerTx), DEFAULT_TX_OPTIONS);
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }
}
