import { z } from "zod";

import {
  connectionStatusSchema,
  costCompletenessSchema,
  dataFreshnessSchema,
  listingStatusSchema,
  productStatusSchema,
  simulatorFailModeSchema,
  type ConnectionStatus,
  type CostCompleteness,
  type DataFreshness,
  type ListingStatus,
  type ProductStatus,
  type ProviderCapability,
  type SimulatorFailMode,
} from "../enums/domain-enums";
import { AppError } from "../errors/app-error";
import { evaluateListingProfitability } from "../finance/profitability";
import {
  formatDecimalRate,
  nullableDecimalRateStringSchema,
  nullableNonNegativeDecimalRateStringSchema,
  parseDecimalRate,
} from "../money/decimal-rate";
import {
  formatIdrToString,
  formatNullableIdrToString,
  nullableIdrStringSchema,
  nullablePositiveIdrStringSchema,
  type CurrencyCode,
  type IdrAmount,
} from "../money/money-idr";
import type { CursorPageRequest, CursorPageResult, TransactionScope } from "../ports/repositories";
import { productCostDtoSchema, toProductCostDto, type ProductCostRecord } from "./cost-dto";

/**
 * Canonical provider identifiers ratified by DG-3.2 (APPROVED 2026-12-20).
 * Lowercase kebab-case across domain, database, seed, application, and public API.
 * Internal simulator wire segments (`sim-a` / `sim-b`, ADR-005) stay encapsulated in `packages/integrations`.
 */
export const CANONICAL_PROVIDERS = ["simulator-a", "simulator-b"] as const;
export type ProviderCode = (typeof CANONICAL_PROVIDERS)[number];
export const providerCodeSchema = z.enum(CANONICAL_PROVIDERS);

/**
 * Nested listing response cap ratified by DG-3.4 (APPROVED 2026-12-20).
 * Bounds response size independently per Product without limiting DB storage.
 */
export const MAX_NESTED_LISTINGS_PER_PRODUCT = 10;

/**
 * Bounded manual catalog sync cap per All Frames baseline & DG-3.3.
 */
export const MAX_SYNC_LISTINGS_PER_REQUEST = 200;

export const DEFAULT_CATALOG_PAGE_LIMIT = 50;
export const MAX_CATALOG_PAGE_LIMIT = 100;

const STOCK_SNAPSHOT_PATTERN = /^(?:0|[1-9]\d*)(?:\.\d{1,3})?$/;

/**
 * Parses a canonical provider identifier strictly (DG-3.2).
 * Rejects uppercase or unknown provider strings fail-closed without echoing raw input.
 */
export function parseCanonicalProvider(raw: string): ProviderCode {
  if (typeof raw === "string") {
    for (const allowed of CANONICAL_PROVIDERS) {
      if (raw === allowed) {
        return allowed;
      }
    }
  }

  throw new AppError({
    code: "INTERNAL_ERROR",
    category: "PERSISTENCE",
    message: "Identitas provider pada penyimpanan tidak didukung.",
  });
}

/**
 * Public API boolean capabilities DTO for GET /api/connections (DG-3.1, APPROVED 2026-12-20).
 * Capabilities express provider operational support only — NEVER user authorization.
 */
export const connectionCapabilitiesDtoSchema = z
  .object({
    readProducts: z.boolean(),
    readPrice: z.boolean(),
    writePrice: z.boolean(),
    readOrders: z.boolean(),
    readStock: z.boolean(),
    writeStock: z.boolean(),
  })
  .strict();

export type ConnectionCapabilitiesDto = z.infer<typeof connectionCapabilitiesDtoSchema>;

/**
 * Explicit, deterministic, exhaustive presentation mapper from domain `ProviderCapability[]`
 * to the public API boolean capabilities object (DG-3.1).
 *
 * - Unsupported capabilities default to `false`.
 * - `writeStock` is always `false` in MVP Inti (`VISION-03`).
 * - Exhaustive `switch` guarantees compile-time failure if a new `ProviderCapability` enum value
 *   is introduced without an explicit mapping.
 */
export function mapCapabilitiesToApiDto(
  capabilities: readonly ProviderCapability[],
): ConnectionCapabilitiesDto {
  let readProducts = false;
  let readPrice = false;
  let writePrice = false;
  let readOrders = false;
  let readStock = false;
  const writeStock = false;

  for (const capability of capabilities) {
    switch (capability) {
      case "LIST_PRODUCTS":
        readProducts = true;
        break;
      case "GET_PRICE":
        readPrice = true;
        break;
      case "UPDATE_PRICE":
        writePrice = true;
        break;
      case "LIST_ORDERS":
        readOrders = true;
        break;
      case "READ_STOCK":
        readStock = true;
        break;
      default: {
        const exhaustive: never = capability;
        throw new AppError({
          code: "INTERNAL_ERROR",
          category: "PERSISTENCE",
          message: `Capability provider tidak dikenali (${String(exhaustive)}).`,
        });
      }
    }
  }

  return {
    readProducts,
    readPrice,
    writePrice,
    readOrders,
    readStock,
    writeStock,
  };
}

// ============================================================================
// Strict Query & Parameter Schemas (API_CONTRACTS.md §7.2, §7.4, §7.5)
// ============================================================================

const paginationLimitQuerySchema = z.preprocess((value) => {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    return Number(value.trim());
  }
  return value;
}, z.number().int().min(1).max(MAX_CATALOG_PAGE_LIMIT).optional());

export const listProductsQuerySchema = z
  .object({
    cursor: z.string().uuid().optional(),
    limit: paginationLimitQuerySchema,
    q: z.string().trim().min(1).max(120).optional(),
    category: z.string().trim().min(1).max(120).optional(),
    status: productStatusSchema.optional(),
    connectionId: z.string().uuid().optional(),
    costCompleteness: costCompletenessSchema.optional(),
  })
  .strict();

export type ListProductsQuery = z.infer<typeof listProductsQuerySchema>;

export const listConnectionsQuerySchema = z
  .object({
    cursor: z.string().uuid().optional(),
    limit: paginationLimitQuerySchema,
    provider: providerCodeSchema.optional(),
    status: connectionStatusSchema.optional(),
  })
  .strict();

export type ListConnectionsQuery = z.infer<typeof listConnectionsQuerySchema>;

export const connectionIdParamSchema = z.string().uuid();

// ============================================================================
// Public Response DTO Schemas (API_CONTRACTS.md §7.2, §7.4, §7.5)
// ============================================================================

export const nestedListingProfitabilityDtoSchema = z
  .object({
    effectiveFeeRate: nullableNonNegativeDecimalRateStringSchema,
    contributionPerUnit: nullableIdrStringSchema,
    margin: nullableDecimalRateStringSchema,
    breakEvenPrice: nullablePositiveIdrStringSchema,
    eligible: z.boolean(),
    exclusionReason: z.string().max(120).nullable(),
  })
  .strict();

export type NestedListingProfitabilityDto = z.infer<typeof nestedListingProfitabilityDtoSchema>;

export const nestedListingDtoSchema = z
  .object({
    id: z.string().uuid(),
    connectionId: z.string().uuid(),
    provider: providerCodeSchema,
    externalListingId: z.string().min(1).max(255),
    externalVariantId: z.string().min(1).max(255).nullable(),
    variantLabel: z.string().min(1).max(180).nullable(),
    providerSku: z.string().min(1).max(160).nullable(),
    title: z.string().max(300).nullable(),
    price: nullablePositiveIdrStringSchema,
    currencyCode: z.literal("IDR"),
    stockSnapshot: z.string().regex(STOCK_SNAPSHOT_PATTERN).nullable(),
    status: listingStatusSchema,
    freshness: dataFreshnessSchema,
    observedAt: z.string().datetime({ offset: true }).nullable(),
    requiresReconciliation: z.boolean(),
    profitability: nestedListingProfitabilityDtoSchema.optional(),
  })
  .strict();

export type NestedListingDto = z.infer<typeof nestedListingDtoSchema>;

export const productCatalogItemDtoSchema = z
  .object({
    id: z.string().uuid(),
    name: z.string().min(1).max(240),
    sku: z.string().max(120).nullable(),
    category: z.string().max(120).nullable(),
    unit: z.string().min(1).max(40),
    status: productStatusSchema,
    cost: productCostDtoSchema.nullable(),
    listings: z.array(nestedListingDtoSchema).max(MAX_NESTED_LISTINGS_PER_PRODUCT),
    hasMoreListings: z.boolean(),
  })
  .strict();

export type ProductCatalogItemDto = z.infer<typeof productCatalogItemDtoSchema>;

export const listProductsResponseDtoSchema = z
  .object({
    items: z.array(productCatalogItemDtoSchema),
    nextCursor: z.string().uuid().nullable(),
    hasMore: z.boolean(),
  })
  .strict();

export type ListProductsResponseDto = z.infer<typeof listProductsResponseDtoSchema>;

export const connectionDtoSchema = z
  .object({
    id: z.string().uuid(),
    provider: providerCodeSchema,
    externalShopId: z.string().max(255).nullable(),
    displayName: z.string().min(1).max(160),
    isSimulator: z.boolean(),
    status: connectionStatusSchema,
    feeRate: nullableNonNegativeDecimalRateStringSchema.optional(),
    capabilities: connectionCapabilitiesDtoSchema,
    simulatorFailMode: simulatorFailModeSchema.nullable().optional(),
    simulatorFailListingId: z.string().max(255).nullable().optional(),
    lastSyncedAt: z.string().datetime({ offset: true }).nullable(),
    lastSyncErrorCode: z.string().max(80).nullable(),
  })
  .strict();

export type ConnectionDto = z.infer<typeof connectionDtoSchema>;

export const listConnectionsResponseDtoSchema = z
  .object({
    items: z.array(connectionDtoSchema),
    nextCursor: z.string().uuid().nullable(),
    hasMore: z.boolean(),
  })
  .strict();

export type ListConnectionsResponseDto = z.infer<typeof listConnectionsResponseDtoSchema>;

export const syncConnectionResponseDtoSchema = z
  .object({
    synced: z.number().int().min(0).max(MAX_SYNC_LISTINGS_PER_REQUEST),
    lastSyncedAt: z.string().datetime({ offset: true }).nullable(),
  })
  .strict();

export type SyncConnectionResponseDto = z.infer<typeof syncConnectionResponseDtoSchema>;

const EXTERNAL_LISTING_ID_PATTERN = /^[A-Za-z0-9._:-]{1,255}$/;

export const updateConnectionFaultModeRequestSchema = z
  .object({
    failMode: simulatorFailModeSchema,
    failListingId: z.string().regex(EXTERNAL_LISTING_ID_PATTERN).nullable().optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (
      data.failMode === "NORMAL" &&
      data.failListingId !== undefined &&
      data.failListingId !== null
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["failListingId"],
        message: "failListingId harus kosong atau null saat failMode adalah NORMAL.",
      });
    }
  });

export type UpdateConnectionFaultModeRequest = z.infer<
  typeof updateConnectionFaultModeRequestSchema
>;

export const updateConnectionFaultModeResponseDtoSchema = z
  .object({
    connectionId: z.string().uuid(),
    failMode: simulatorFailModeSchema,
    failListingId: z.string().min(1).max(255).nullable(),
    updatedAt: z.string().datetime({ offset: true }),
  })
  .strict();

export type UpdateConnectionFaultModeResponseDto = z.infer<
  typeof updateConnectionFaultModeResponseDtoSchema
>;

// ============================================================================
// Pure Domain Validation & Anti-Ambiguity Mapping Rules (DOMAIN_MODEL.md §5, ADR-003)
// ============================================================================

export interface ProductMasterValidationInput {
  readonly name: string;
  readonly sku?: string | null;
  readonly category?: string | null;
  readonly unit?: string;
  readonly attributes?: Readonly<Record<string, unknown>>;
}

export interface ValidatedProductMaster {
  readonly name: string;
  readonly sku: string | null;
  readonly category: string | null;
  readonly unit: string;
  readonly attributes: Readonly<Record<string, unknown>>;
}

const productMasterInputSchema = z
  .object({
    name: z.string().trim().min(1).max(240),
    sku: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .regex(/^[A-Za-z0-9._:/-]+$/)
      .nullable()
      .optional(),
    category: z.string().trim().min(1).max(120).nullable().optional(),
    unit: z.string().trim().min(1).max(40).default("pcs"),
    attributes: z.record(z.string().min(1).max(64), z.unknown()).default({}),
  })
  .strict();

/**
 * Validates internal master Product attributes across all UMKM categories (including non-fashion V01–V08).
 */
export function validateProductMasterInput(
  input: ProductMasterValidationInput,
): ValidatedProductMaster {
  const parsed = productMasterInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Data master produk tidak valid.",
      details: parsed.error.issues.slice(0, 10).map((issue) => ({
        field: issue.path.length > 0 ? issue.path.map(String).join(".") : "product",
        issue: issue.code,
      })),
    });
  }

  return {
    name: parsed.data.name,
    sku: parsed.data.sku ?? null,
    category: parsed.data.category ?? null,
    unit: parsed.data.unit,
    attributes: { ...parsed.data.attributes },
  };
}

export interface SyncedMarketplaceListingItem {
  readonly externalListingId: string;
  readonly externalVariantId: string | null;
  readonly variantLabel: string | null;
  readonly providerSku: string | null;
  readonly title: string | null;
  readonly price: IdrAmount | null;
  readonly currencyCode: CurrencyCode;
  readonly stockSnapshot: string | null;
  readonly status: ListingStatus;
  readonly observedAt: Date;
}

/**
 * Normalizes and validates one marketplace listing received from `MarketplaceCatalogSyncPort`.
 * Enforces IDR-only currency fail-closed, positive/null IDR price, and non-negative/null stock snapshot.
 */
export function validateNormalizedCatalogListing(
  item: SyncedMarketplaceListingItem,
): SyncedMarketplaceListingItem {
  const externalListingId = item.externalListingId.trim();
  if (externalListingId.length === 0 || externalListingId.length > 255) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "External listing ID tidak valid.",
      details: [{ field: "externalListingId", issue: "invalid_external_listing_id" }],
    });
  }

  const externalVariantId =
    item.externalVariantId === null ? null : item.externalVariantId.trim() || null;
  if (externalVariantId !== null && externalVariantId.length > 255) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "External variant ID melebihi batas maksimum.",
      details: [{ field: "externalVariantId", issue: "too_long" }],
    });
  }

  if (item.currencyCode !== "IDR") {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Mata uang listing yang disinkronkan tidak didukung pada MVP Inti.",
      details: [{ field: "currencyCode", issue: "unsupported_currency" }],
    });
  }

  if (item.price !== null && item.price <= 0n) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Harga listing marketplace harus lebih besar dari nol atau null.",
      details: [{ field: "price", issue: "must_be_positive" }],
    });
  }

  if (item.stockSnapshot !== null && !STOCK_SNAPSHOT_PATTERN.test(item.stockSnapshot)) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Format stok snapshot listing tidak valid.",
      details: [{ field: "stockSnapshot", issue: "invalid_stock_snapshot" }],
    });
  }

  if (!(item.observedAt instanceof Date) || Number.isNaN(item.observedAt.getTime())) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Timestamp observasi listing tidak valid.",
      details: [{ field: "observedAt", issue: "invalid_date" }],
    });
  }

  const variantLabel = item.variantLabel === null ? null : item.variantLabel.trim() || null;
  const providerSku = item.providerSku === null ? null : item.providerSku.trim() || null;
  const title = item.title === null ? null : item.title.trim() || null;

  return {
    externalListingId,
    externalVariantId,
    variantLabel: variantLabel ? variantLabel.slice(0, 180) : null,
    providerSku: providerSku ? providerSku.slice(0, 160) : null,
    title: title ? title.slice(0, 300) : null,
    price: item.price,
    currencyCode: "IDR",
    stockSnapshot: item.stockSnapshot,
    status: item.status,
    observedAt: item.observedAt,
  };
}

/**
 * Builds a deterministic composite key for external listing uniqueness per ADR-003,
 * distinguishing `null` variant (`WHERE external_variant_id IS NULL`) from non-null variants.
 */
export function buildExternalListingCompositeKey(
  externalListingId: string,
  externalVariantId: string | null,
): string {
  return externalVariantId === null
    ? `no-variant::${externalListingId}`
    : `variant::${externalListingId}::${externalVariantId}`;
}

/**
 * Rejects duplicate external listing mappings within the same sync payload.
 */
export function assertNoDuplicateExternalListings(
  items: readonly SyncedMarketplaceListingItem[],
): void {
  const seen = new Set<string>();
  for (const item of items) {
    const key = buildExternalListingCompositeKey(item.externalListingId, item.externalVariantId);
    if (seen.has(key)) {
      throw new AppError({
        code: "VERSION_CONFLICT",
        message: "Payload sinkronisasi mengandung duplicate external listing mapping.",
      });
    }
    seen.add(key);
  }
}

export interface ProductMatchCandidate {
  readonly id: string;
  readonly sku: string | null;
  readonly name: string;
  readonly status: ProductStatus;
}

export type ListingProductMatchDecision =
  | { readonly kind: "EXISTING_LISTING_MAPPING"; readonly productId: string }
  | { readonly kind: "EXACT_UNIQUE_SKU"; readonly productId: string }
  | { readonly kind: "CREATE_NEW_PRODUCT" }
  | {
      readonly kind: "AMBIGUOUS";
      readonly reason: "MULTIPLE_SKU_MATCHES" | "AMBIGUOUS_NAME_MATCH";
    };

function normalizeMatchToken(value: string | null): string | null {
  if (value === null) {
    return null;
  }
  const normalized = value.trim().replace(/\s+/g, " ").toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

/**
 * Resolves how a synced external listing maps to an internal master Product without
 * ever performing unsafe auto-merge on ambiguous SKU or product names (SC-CAT-01, ADR-003).
 */
export function resolveProductMatchForSyncedListing(input: {
  readonly existingMappedProductId: string | null;
  readonly providerSku: string | null;
  readonly title: string | null;
  readonly workspaceProducts: readonly ProductMatchCandidate[];
}): ListingProductMatchDecision {
  if (input.existingMappedProductId !== null) {
    return {
      kind: "EXISTING_LISTING_MAPPING",
      productId: input.existingMappedProductId,
    };
  }

  const activeProducts = input.workspaceProducts.filter((product) => product.status === "ACTIVE");
  const normalizedSku = normalizeMatchToken(input.providerSku);

  if (normalizedSku !== null) {
    const skuMatches = activeProducts.filter(
      (product) => normalizeMatchToken(product.sku) === normalizedSku,
    );
    if (skuMatches.length === 1 && skuMatches[0]) {
      return { kind: "EXACT_UNIQUE_SKU", productId: skuMatches[0].id };
    }
    if (skuMatches.length > 1) {
      return { kind: "AMBIGUOUS", reason: "MULTIPLE_SKU_MATCHES" };
    }
  }

  // Never auto-merge solely by title/name similarity; reject if an existing product shares the same name.
  const normalizedTitle = normalizeMatchToken(input.title);
  if (normalizedTitle !== null) {
    const nameMatches = activeProducts.filter(
      (product) => normalizeMatchToken(product.name) === normalizedTitle,
    );
    if (nameMatches.length > 0) {
      return { kind: "AMBIGUOUS", reason: "AMBIGUOUS_NAME_MATCH" };
    }
  }

  return { kind: "CREATE_NEW_PRODUCT" };
}

// ============================================================================
// Canonical Port-Based Sync Contract (DG-3.3 — CORE-03 Port, CORE-04 Adapter)
// ============================================================================

export interface CatalogSyncConnectionContext {
  readonly workspaceId: string;
  readonly connectionId: string;
  readonly provider: ProviderCode;
  readonly externalShopId: string | null;
  readonly correlationId: string;
  readonly resetEpoch?: number;
}

export interface CatalogSyncSnapshotResult {
  readonly items: readonly SyncedMarketplaceListingItem[];
  readonly observedAt: Date;
}

/**
 * Canonical application port for bounded read-only catalog synchronization (DG-3.3).
 *
 * - Implemented with test doubles for CORE-03 application testing.
 * - Implemented with concrete HTTP Simulator A/B `MarketplaceAdapter` in CORE-04 (`T-CORE-04-ADAPT`).
 * - Strictly read-only (zero external price or stock writes).
 */
export interface MarketplaceCatalogSyncPort {
  fetchCatalogSnapshot(
    context: CatalogSyncConnectionContext,
    options: { readonly limit: number },
  ): Promise<CatalogSyncSnapshotResult>;
}

export interface SimulatorFaultControlContext {
  readonly workspaceId: string;
  readonly provider: ProviderCode;
  readonly failMode: SimulatorFailMode;
  readonly failListingId: string | null;
  readonly resetEpoch: number;
  readonly idempotencyKey?: string;
  readonly correlationId: string;
}

export interface SimulatorFaultControlResult {
  readonly failMode: SimulatorFailMode;
  readonly failListingId: string | null;
  readonly resetEpoch: number;
  readonly providerRequestId: string;
  readonly updatedAt: string;
}

/**
 * Narrow domain port for backend-mediated Simulator fault configuration (ADR-005, DG-4.4).
 * Implemented in `packages/integrations` over authenticated internal HTTP.
 */
export interface SimulatorFaultControlPort {
  setFaultMode(context: SimulatorFaultControlContext): Promise<SimulatorFaultControlResult>;
}

export interface StoredFaultIdempotencyHit {
  readonly requestHash: string;
  readonly status: string;
  readonly responseSnapshot: UpdateConnectionFaultModeResponseDto | null;
}

export interface SimulatorFaultPersistencePort {
  updateConnectionSimulatorFaultConfig(
    workspaceId: string,
    connectionId: string,
    failMode: SimulatorFailMode,
    failListingId: string | null,
    updatedAt: Date,
    tx: TransactionScope,
    expectedResetEpoch?: bigint,
  ): Promise<void>;

  findFaultControlIdempotency(
    workspaceId: string,
    idempotencyKey: string,
  ): Promise<StoredFaultIdempotencyHit | null>;

  saveFaultControlIdempotency(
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
  ): Promise<void>;
}

// ============================================================================
// CORE-03 Catalog Persistence Ports (Tenant-Scoped, Bounded, Anti-N+1)
// ============================================================================

export interface CatalogConnectionRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly provider: ProviderCode;
  readonly externalShopId: string | null;
  readonly displayName: string;
  readonly isSimulator: boolean;
  readonly status: ConnectionStatus;
  readonly feeRate?: string | null;
  readonly capabilities: readonly ProviderCapability[];
  readonly simulatorFailMode?: SimulatorFailMode | null;
  readonly simulatorFailListingId?: string | null;
  readonly lastSyncedAt: Date | null;
  readonly lastSyncErrorCode: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface CatalogNestedListingRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly connectionId: string;
  readonly productId: string;
  readonly provider: ProviderCode;
  readonly externalListingId: string;
  readonly externalVariantId: string | null;
  readonly variantLabel: string | null;
  readonly providerSku: string | null;
  readonly title: string | null;
  readonly price: IdrAmount | null;
  readonly currencyCode: CurrencyCode;
  readonly stockSnapshot: string | null;
  readonly status: ListingStatus;
  readonly freshness: DataFreshness;
  readonly observedAt: Date | null;
  readonly requiresReconciliation: boolean;
}

export interface BoundedProductListingsSlice {
  readonly listings: readonly CatalogNestedListingRecord[];
  readonly hasMoreListings: boolean;
}

export interface CatalogProductSummaryRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly name: string;
  readonly sku: string | null;
  readonly category: string | null;
  readonly unit: string;
  readonly status: ProductStatus;
}

export interface CatalogProductListFilter {
  readonly q?: string;
  readonly category?: string;
  readonly status?: ProductStatus;
  readonly connectionId?: string;
  readonly costCompleteness?: CostCompleteness;
}

export interface CatalogConnectionListFilter {
  readonly provider?: ProviderCode;
  readonly status?: ConnectionStatus;
}

export interface ExistingConnectionListingMapping {
  readonly id: string;
  readonly productId: string;
  readonly externalListingId: string;
  readonly externalVariantId: string | null;
}

export interface SyncListingUpsertPlanItem {
  readonly targetProductId: string | null;
  readonly newProductName: string | null;
  readonly newProductSku: string | null;
  readonly listing: SyncedMarketplaceListingItem;
}

export interface CatalogPersistencePort {
  listProducts(
    workspaceId: string,
    filter: CatalogProductListFilter,
    page: CursorPageRequest,
  ): Promise<CursorPageResult<CatalogProductSummaryRecord>>;

  findLatestCostsByProductIds(
    workspaceId: string,
    productIds: readonly string[],
  ): Promise<ReadonlyMap<string, ProductCostRecord>>;

  listBoundedListingsByProductIds(
    workspaceId: string,
    productIds: readonly string[],
    options: { readonly maxPerProduct: number; readonly connectionId?: string },
  ): Promise<ReadonlyMap<string, BoundedProductListingsSlice>>;

  findConnectionById(
    workspaceId: string,
    connectionId: string,
  ): Promise<CatalogConnectionRecord | null>;

  listConnections(
    workspaceId: string,
    filter: CatalogConnectionListFilter,
    page: CursorPageRequest,
  ): Promise<CursorPageResult<CatalogConnectionRecord>>;

  listProductsForMatching(
    workspaceId: string,
    tx?: TransactionScope,
  ): Promise<readonly ProductMatchCandidate[]>;

  listExistingListingsByConnection(
    workspaceId: string,
    connectionId: string,
    tx?: TransactionScope,
  ): Promise<readonly ExistingConnectionListingMapping[]>;

  applySyncedListings(
    workspaceId: string,
    connectionId: string,
    plan: readonly SyncListingUpsertPlanItem[],
    syncedAt: Date,
    tx: TransactionScope,
    expectedResetEpoch?: bigint,
  ): Promise<{ readonly syncedCount: number }>;

  markConnectionSyncSucceeded(
    workspaceId: string,
    connectionId: string,
    syncedAt: Date,
    tx: TransactionScope,
  ): Promise<void>;

  markConnectionSyncFailed(
    workspaceId: string,
    connectionId: string,
    errorCode: string,
    failedAt: Date,
    tx?: TransactionScope,
    expectedResetEpoch?: bigint,
  ): Promise<void>;
}

// ============================================================================
// Pure DTO Formatters
// ============================================================================

/**
 * Computes read-only per-listing profitability for `/api/products` using the SINGLE canonical
 * domain engine (`evaluateListingProfitability`, `MVP_CORE_MAXIMIZATION.md §3.2`, `PHF-UX-04`).
 * Never approximates missing cost/fee/price as zero; returns an explicit `exclusionReason`.
 */
export function computeCatalogListingProfitability(
  listing: CatalogNestedListingRecord,
  latestCost: ProductCostRecord | null,
  connectionFeeRateRaw: string | null | undefined,
): NestedListingProfitabilityDto {
  const effectiveFeeRateStr = connectionFeeRateRaw ?? null;

  if (listing.status !== "ACTIVE") {
    return {
      effectiveFeeRate: effectiveFeeRateStr,
      contributionPerUnit: null,
      margin: null,
      breakEvenPrice: null,
      eligible: false,
      exclusionReason: "listing_inactive",
    };
  }
  if (listing.requiresReconciliation) {
    return {
      effectiveFeeRate: effectiveFeeRateStr,
      contributionPerUnit: null,
      margin: null,
      breakEvenPrice: null,
      eligible: false,
      exclusionReason: "listing_requires_reconciliation",
    };
  }
  if (listing.price === null || listing.price <= 0n) {
    return {
      effectiveFeeRate: effectiveFeeRateStr,
      contributionPerUnit: null,
      margin: null,
      breakEvenPrice: null,
      eligible: false,
      exclusionReason: "listing_price_missing",
    };
  }
  if (!latestCost || latestCost.completeness === "INCOMPLETE" || latestCost.cogs === null) {
    return {
      effectiveFeeRate: effectiveFeeRateStr,
      contributionPerUnit: null,
      margin: null,
      breakEvenPrice: null,
      eligible: false,
      exclusionReason: "cost_incomplete",
    };
  }
  if (!effectiveFeeRateStr) {
    return {
      effectiveFeeRate: null,
      contributionPerUnit: null,
      margin: null,
      breakEvenPrice: null,
      eligible: false,
      exclusionReason: "connection_fee_rate_missing",
    };
  }

  try {
    const feeRate = parseDecimalRate(effectiveFeeRateStr, "connection.feeRate");
    const evaluation = evaluateListingProfitability({
      sellingPrice: listing.price,
      costRecord: latestCost,
      effectiveFeeRate: feeRate,
      listingCurrencyCode: listing.currencyCode,
    });
    const eligible = listing.freshness === "FRESH";
    return {
      effectiveFeeRate: formatDecimalRate(evaluation.effectiveFeeRate),
      contributionPerUnit: formatIdrToString(evaluation.current.contribution),
      margin: formatDecimalRate(evaluation.current.margin),
      breakEvenPrice: formatIdrToString(evaluation.breakEven.breakEvenPrice),
      eligible,
      exclusionReason: eligible ? null : `listing_freshness_${listing.freshness.toLowerCase()}`,
    };
  } catch {
    return {
      effectiveFeeRate: effectiveFeeRateStr,
      contributionPerUnit: null,
      margin: null,
      breakEvenPrice: null,
      eligible: false,
      exclusionReason: "financial_inputs_invalid",
    };
  }
}

export function toNestedListingDto(
  record: CatalogNestedListingRecord,
  profitability?: NestedListingProfitabilityDto,
): NestedListingDto {
  return {
    id: record.id,
    connectionId: record.connectionId,
    provider: record.provider,
    externalListingId: record.externalListingId,
    externalVariantId: record.externalVariantId,
    variantLabel: record.variantLabel,
    providerSku: record.providerSku,
    title: record.title,
    price: formatNullableIdrToString(record.price),
    currencyCode: record.currencyCode,
    stockSnapshot: record.stockSnapshot,
    status: record.status,
    freshness: record.freshness,
    observedAt: record.observedAt ? record.observedAt.toISOString() : null,
    requiresReconciliation: record.requiresReconciliation,
    ...(profitability ? { profitability } : {}),
  };
}

export function toProductCatalogItemDto(
  product: CatalogProductSummaryRecord,
  latestCost: ProductCostRecord | null,
  slice: BoundedProductListingsSlice | undefined,
  connectionFeeRates?: ReadonlyMap<string, string | null>,
): ProductCatalogItemDto {
  const boundedListings = (slice?.listings ?? []).slice(0, MAX_NESTED_LISTINGS_PER_PRODUCT);
  const hasMoreListings =
    Boolean(slice?.hasMoreListings) ||
    (slice?.listings.length ?? 0) > MAX_NESTED_LISTINGS_PER_PRODUCT;

  return {
    id: product.id,
    name: product.name,
    sku: product.sku,
    category: product.category,
    unit: product.unit,
    status: product.status,
    cost: toProductCostDto(latestCost),
    listings: boundedListings.map((listing) =>
      toNestedListingDto(
        listing,
        connectionFeeRates
          ? computeCatalogListingProfitability(
              listing,
              latestCost,
              connectionFeeRates.get(listing.connectionId) ?? null,
            )
          : undefined,
      ),
    ),
    hasMoreListings,
  };
}

export function toConnectionDto(record: CatalogConnectionRecord): ConnectionDto {
  return {
    id: record.id,
    provider: record.provider,
    externalShopId: record.externalShopId,
    displayName: record.displayName,
    isSimulator: record.isSimulator,
    status: record.status,
    ...(record.feeRate !== undefined ? { feeRate: record.feeRate } : {}),
    capabilities: mapCapabilitiesToApiDto(record.capabilities),
    ...(record.simulatorFailMode !== undefined
      ? { simulatorFailMode: record.simulatorFailMode }
      : {}),
    ...(record.simulatorFailListingId !== undefined
      ? { simulatorFailListingId: record.simulatorFailListingId }
      : {}),
    lastSyncedAt: record.lastSyncedAt ? record.lastSyncedAt.toISOString() : null,
    lastSyncErrorCode: record.lastSyncErrorCode,
  };
}
