import {
  AppError,
  assertNoDuplicateExternalListings,
  assertOwnerRole,
  assertWorkspaceActiveForMutation,
  buildExternalListingCompositeKey,
  DEFAULT_CATALOG_PAGE_LIMIT,
  isAppError,
  MAX_NESTED_LISTINGS_PER_PRODUCT,
  MAX_SYNC_LISTINGS_PER_REQUEST,
  resolveProductMatchForSyncedListing,
  toConnectionDto,
  toProductCatalogItemDto,
  validateNormalizedCatalogListing,
  type ActorContext,
  type AuditLogRepository,
  type CatalogPersistencePort,
  type ListConnectionsQuery,
  type ListConnectionsResponseDto,
  type ListProductsQuery,
  type ListProductsResponseDto,
  type MarketplaceCatalogSyncPort,
  type SyncConnectionResponseDto,
  type SyncListingUpsertPlanItem,
  type UnitOfWork,
} from "@carilaba/domain";

export interface CatalogServiceDependencies {
  readonly catalogRepo: CatalogPersistencePort;
  readonly auditLogRepo: AuditLogRepository;
  readonly unitOfWork: UnitOfWork;
  /**
   * Narrow port for bounded read-only catalog sync (DG-3.3).
   * Explicitly `null` in runtime until CORE-04 wires the concrete HTTP Simulator adapter;
   * `syncConnection` fails closed with `503 PROVIDER_UNAVAILABLE` when `null`.
   */
  readonly catalogSyncPort: MarketplaceCatalogSyncPort | null;
  readonly now?: () => Date;
}

export class CatalogService {
  private readonly catalogRepo: CatalogPersistencePort;
  private readonly auditLogRepo: AuditLogRepository;
  private readonly unitOfWork: UnitOfWork;
  private readonly catalogSyncPort: MarketplaceCatalogSyncPort | null;
  private readonly now: () => Date;

  constructor(deps: CatalogServiceDependencies) {
    this.catalogRepo = deps.catalogRepo;
    this.auditLogRepo = deps.auditLogRepo;
    this.unitOfWork = deps.unitOfWork;
    this.catalogSyncPort = deps.catalogSyncPort;
    this.now = deps.now ?? (() => new Date());
  }

  /**
   * Lists master Products for the authenticated workspace with batched latest cost (DG-2.1)
   * and bounded nested listings (max 10 per Product + `hasMoreListings`, DG-3.4).
   */
  public async listProducts(
    actor: ActorContext,
    query: ListProductsQuery,
  ): Promise<ListProductsResponseDto> {
    if (query.connectionId) {
      const ownedConnection = await this.catalogRepo.findConnectionById(
        actor.workspaceId,
        query.connectionId,
      );
      if (!ownedConnection) {
        throw new AppError({
          code: "NOT_FOUND",
          message: "Koneksi toko tidak ditemukan pada workspace ini.",
        });
      }
    }

    const limit = query.limit ?? DEFAULT_CATALOG_PAGE_LIMIT;
    const page = await this.catalogRepo.listProducts(
      actor.workspaceId,
      {
        q: query.q,
        status: query.status,
        connectionId: query.connectionId,
        costCompleteness: query.costCompleteness,
      },
      {
        cursor: query.cursor ?? null,
        limit,
      },
    );

    if (page.items.length === 0) {
      return {
        items: [],
        nextCursor: null,
        hasMore: false,
      };
    }

    const productIds = page.items.map((product) => product.id);
    const [latestCosts, boundedListings] = await Promise.all([
      this.catalogRepo.findLatestCostsByProductIds(actor.workspaceId, productIds),
      this.catalogRepo.listBoundedListingsByProductIds(actor.workspaceId, productIds, {
        maxPerProduct: MAX_NESTED_LISTINGS_PER_PRODUCT,
        connectionId: query.connectionId,
      }),
    ]);

    return {
      items: page.items.map((product) =>
        toProductCatalogItemDto(
          product,
          latestCosts.get(product.id) ?? null,
          boundedListings.get(product.id),
        ),
      ),
      nextCursor: page.nextCursor,
      hasMore: page.hasMore,
    };
  }

  /**
   * Lists marketplace connections for the authenticated workspace using canonical lowercase
   * provider codes (DG-3.2) and exhaustive boolean capabilities DTO (DG-3.1).
   */
  public async listConnections(
    actor: ActorContext,
    query: ListConnectionsQuery,
  ): Promise<ListConnectionsResponseDto> {
    const limit = query.limit ?? DEFAULT_CATALOG_PAGE_LIMIT;
    const page = await this.catalogRepo.listConnections(
      actor.workspaceId,
      {
        provider: query.provider,
        status: query.status,
      },
      {
        cursor: query.cursor ?? null,
        limit,
      },
    );

    return {
      items: page.items.map(toConnectionDto),
      nextCursor: page.nextCursor,
      hasMore: page.hasMore,
    };
  }

  /**
   * Executes a bounded read-only catalog sync (<= 200 listings) via `MarketplaceCatalogSyncPort` (DG-3.3).
   *
   * Security & reliability invariants:
   * - Owner role + active workspace state enforced server-side.
   * - Connection ownership verified against `actor.workspaceId` (cross-tenant -> 404 NOT_FOUND).
   * - Requires `LIST_PRODUCTS` capability (`422 CAPABILITY_UNAVAILABLE` otherwise).
   * - Fails closed with `503 PROVIDER_UNAVAILABLE` when no concrete live adapter is wired (zero fake success).
   * - Zero external price or stock writes.
   */
  public async syncConnection(
    actor: ActorContext,
    connectionId: string,
    correlationId: string,
  ): Promise<SyncConnectionResponseDto> {
    assertOwnerRole(actor);
    assertWorkspaceActiveForMutation(actor);

    const connection = await this.catalogRepo.findConnectionById(actor.workspaceId, connectionId);
    if (!connection) {
      throw new AppError({
        code: "NOT_FOUND",
        message: "Koneksi toko tidak ditemukan pada workspace ini.",
      });
    }

    if (!connection.capabilities.includes("LIST_PRODUCTS")) {
      throw new AppError({
        code: "CAPABILITY_UNAVAILABLE",
        message: "Koneksi toko ini tidak memiliki capability pembacaan katalog produk.",
      });
    }

    if (connection.status === "DISCONNECTED" || connection.status === "REAUTH_REQUIRED") {
      throw new AppError({
        code: "CAPABILITY_UNAVAILABLE",
        message: "Koneksi toko belum aktif atau memerlukan otorisasi ulang.",
      });
    }

    if (connection.status === "ERROR") {
      throw new AppError({
        code: "PROVIDER_UNAVAILABLE",
        message: "Koneksi toko sedang mengalami gangguan provider.",
      });
    }

    if (this.catalogSyncPort === null) {
      throw new AppError({
        code: "PROVIDER_UNAVAILABLE",
        message:
          "Adapter sinkronisasi marketplace belum tersedia pada runtime ini. Integrasi provider aktif diselesaikan pada CORE-04.",
      });
    }

    let snapshot;
    try {
      snapshot = await this.catalogSyncPort.fetchCatalogSnapshot(
        {
          workspaceId: actor.workspaceId,
          connectionId: connection.id,
          provider: connection.provider,
          externalShopId: connection.externalShopId,
          correlationId,
        },
        { limit: MAX_SYNC_LISTINGS_PER_REQUEST },
      );
    } catch (error) {
      const normalizedError = isAppError(error)
        ? error
        : new AppError({
            code: "PROVIDER_UNAVAILABLE",
            message: "Gagal mengambil data katalog dari provider marketplace.",
            cause: error,
          });
      await this.catalogRepo
        .markConnectionSyncFailed(
          actor.workspaceId,
          connection.id,
          normalizedError.code,
          this.now(),
        )
        .catch(() => undefined);
      throw normalizedError;
    }

    if (snapshot.items.length > MAX_SYNC_LISTINGS_PER_REQUEST) {
      await this.catalogRepo
        .markConnectionSyncFailed(
          actor.workspaceId,
          connection.id,
          "PROVIDER_UNAVAILABLE",
          this.now(),
        )
        .catch(() => undefined);
      throw new AppError({
        code: "PROVIDER_UNAVAILABLE",
        message: "Respons provider melebihi batas maksimum sinkronisasi katalog per permintaan.",
      });
    }

    const validatedItems = snapshot.items.map(validateNormalizedCatalogListing);
    assertNoDuplicateExternalListings(validatedItems);

    const syncedAt = this.now();

    const { syncedCount } = await this.unitOfWork.runInTransaction(async (tx) => {
      const [existingListings, workspaceProducts] = await Promise.all([
        this.catalogRepo.listExistingListingsByConnection(actor.workspaceId, connection.id, tx),
        this.catalogRepo.listProductsForMatching(actor.workspaceId, tx),
      ]);

      const existingMap = new Map<string, string>();
      for (const existing of existingListings) {
        existingMap.set(
          buildExternalListingCompositeKey(existing.externalListingId, existing.externalVariantId),
          existing.productId,
        );
      }

      const plan: SyncListingUpsertPlanItem[] = [];
      const seenNewProductSkus = new Set<string>();
      const seenNewProductNames = new Set<string>();

      for (const item of validatedItems) {
        const compositeKey = buildExternalListingCompositeKey(
          item.externalListingId,
          item.externalVariantId,
        );
        const existingMappedProductId = existingMap.get(compositeKey) ?? null;

        const match = resolveProductMatchForSyncedListing({
          existingMappedProductId,
          providerSku: item.providerSku,
          title: item.title,
          workspaceProducts,
        });

        if (match.kind === "AMBIGUOUS") {
          throw new AppError({
            code: "VERSION_CONFLICT",
            message:
              "Pemetaan produk ambigu terdeteksi pada katalog toko. CariLaba tidak menggabungkan produk secara otomatis.",
          });
        }

        if (match.kind === "EXISTING_LISTING_MAPPING" || match.kind === "EXACT_UNIQUE_SKU") {
          plan.push({
            targetProductId: match.productId,
            newProductName: null,
            newProductSku: null,
            listing: item,
          });
          continue;
        }

        // CREATE_NEW_PRODUCT: also reject intra-batch ambiguous SKU/title collisions
        const normalizedSku = item.providerSku?.trim().toLowerCase() ?? null;
        const normalizedTitle = item.title?.trim().replace(/\s+/g, " ").toLowerCase() ?? null;
        if (
          (normalizedSku !== null && seenNewProductSkus.has(normalizedSku)) ||
          (normalizedTitle !== null && seenNewProductNames.has(normalizedTitle))
        ) {
          throw new AppError({
            code: "VERSION_CONFLICT",
            message:
              "Beberapa listing baru dalam satu sinkronisasi memiliki SKU atau nama produk yang ambigu.",
          });
        }

        if (normalizedSku !== null) {
          seenNewProductSkus.add(normalizedSku);
        }
        if (normalizedTitle !== null) {
          seenNewProductNames.add(normalizedTitle);
        }

        plan.push({
          targetProductId: null,
          newProductName: item.title ?? `Produk ${item.externalListingId}`,
          newProductSku: item.providerSku,
          listing: item,
        });
      }

      const upsertResult = await this.catalogRepo.applySyncedListings(
        actor.workspaceId,
        connection.id,
        plan,
        syncedAt,
        tx,
      );

      await this.catalogRepo.markConnectionSyncSucceeded(
        actor.workspaceId,
        connection.id,
        syncedAt,
        tx,
      );

      await this.auditLogRepo.append(
        {
          workspaceId: actor.workspaceId,
          actorType: "USER",
          actorId: actor.userId,
          event: "CONNECTION_CATALOG_SYNCED",
          entityType: "MarketplaceConnection",
          entityId: connection.id,
          proposalId: null,
          executionId: null,
          version: null,
          payloadRedacted: {
            actorRole: actor.role,
            provider: connection.provider,
            syncedCount: upsertResult.syncedCount,
            isSimulator: connection.isSimulator,
          },
          correlationId,
          resetEpoch: actor.resetEpoch,
        },
        tx,
      );

      return upsertResult;
    });

    return {
      synced: syncedCount,
      lastSyncedAt: syncedAt.toISOString(),
    };
  }
}
