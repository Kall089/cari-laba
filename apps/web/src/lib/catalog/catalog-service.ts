import { createHash } from "node:crypto";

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
  type SimulatorFaultControlPort,
  type SimulatorFaultPersistencePort,
  type SyncConnectionResponseDto,
  type SyncListingUpsertPlanItem,
  type UnitOfWork,
  type UpdateConnectionFaultModeRequest,
  type UpdateConnectionFaultModeResponseDto,
} from "@carilaba/domain";

import { logSecurityEvent } from "@/lib/security/logger";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toNullableAuditUuid(value: string): string | null {
  return UUID_PATTERN.test(value) ? value : null;
}

export interface CatalogServiceDependencies {
  readonly catalogRepo: CatalogPersistencePort;
  readonly simulatorFaultPersistence?: SimulatorFaultPersistencePort | null;
  readonly auditLogRepo: AuditLogRepository;
  readonly unitOfWork: UnitOfWork;
  /**
   * Narrow port for bounded read-only catalog sync (DG-3.3).
   * Explicitly `null` when simulator runtime env is not configured;
   * `syncConnection` fails closed with `503 PROVIDER_UNAVAILABLE` when `null`.
   */
  readonly catalogSyncPort: MarketplaceCatalogSyncPort | null;
  /**
   * Narrow port for backend-mediated Simulator fault configuration (ADR-005, DG-4.4).
   * Explicitly `null` when simulator runtime env is not configured;
   * `updateConnectionFaultMode` fails closed with `503 PROVIDER_UNAVAILABLE` when `null`.
   */
  readonly simulatorFaultControlPort?: SimulatorFaultControlPort | null;
  readonly now?: () => Date;
}

export class CatalogService {
  private readonly catalogRepo: CatalogPersistencePort;
  private readonly simulatorFaultPersistence: SimulatorFaultPersistencePort | null;
  private readonly auditLogRepo: AuditLogRepository;
  private readonly unitOfWork: UnitOfWork;
  private readonly catalogSyncPort: MarketplaceCatalogSyncPort | null;
  private readonly simulatorFaultControlPort: SimulatorFaultControlPort | null;
  private readonly now: () => Date;

  constructor(deps: CatalogServiceDependencies) {
    this.catalogRepo = deps.catalogRepo;
    this.simulatorFaultPersistence = deps.simulatorFaultPersistence ?? null;
    this.auditLogRepo = deps.auditLogRepo;
    this.unitOfWork = deps.unitOfWork;
    this.catalogSyncPort = deps.catalogSyncPort;
    this.simulatorFaultControlPort = deps.simulatorFaultControlPort ?? null;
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
        category: query.category,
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
    const [latestCosts, boundedListings, connectionsPage] = await Promise.all([
      this.catalogRepo.findLatestCostsByProductIds(actor.workspaceId, productIds),
      this.catalogRepo.listBoundedListingsByProductIds(actor.workspaceId, productIds, {
        maxPerProduct: MAX_NESTED_LISTINGS_PER_PRODUCT,
        connectionId: query.connectionId,
      }),
      Promise.resolve(
        this.catalogRepo.listConnections(actor.workspaceId, {}, { cursor: null, limit: 50 }),
      )
        .then((res) => res ?? { items: [], nextCursor: null, hasMore: false })
        .catch(() => ({ items: [], nextCursor: null, hasMore: false })),
    ]);

    const connectionFeeRates = new Map<string, string | null>();
    for (const conn of connectionsPage.items) {
      connectionFeeRates.set(conn.id, conn.feeRate ?? null);
    }

    return {
      items: page.items.map((product) =>
        toProductCatalogItemDto(
          product,
          latestCosts.get(product.id) ?? null,
          boundedListings.get(product.id),
          connectionFeeRates,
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
          resetEpoch: Number(actor.resetEpoch),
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
          undefined,
          actor.resetEpoch,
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
          undefined,
          actor.resetEpoch,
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
        actor.resetEpoch,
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
          correlationId: toNullableAuditUuid(correlationId),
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

  /**
   * Backend-mediated simulator fault configuration (`PATCH /api/connections/:id`, ADR-005, DG-4.4).
   *
   * Security & consistency invariants:
   * - Owner role + active workspace state enforced server-side.
   * - Cross-tenant connection -> `404 NOT_FOUND`.
   * - Non-simulator connection (`isSimulator === false`) or non-demo workspace -> `422 CAPABILITY_UNAVAILABLE`.
   * - Uses existing 27-code `AppError` registry (zero `SIMULATOR_CONFIGURATION_FAILED`).
   * - Simulator-first write with `Idempotency-Key` + `X-Reset-Epoch`.
   * - Partial-failure recovery (DG-4.4): if transactional DB commit fails after simulator ACK,
   *   performs bounded idempotent compensating rollback on simulator and fails closed (zero fake success).
   */
  public async updateConnectionFaultMode(
    actor: ActorContext,
    connectionId: string,
    input: UpdateConnectionFaultModeRequest,
    options: {
      readonly correlationId: string;
      readonly idempotencyKey?: string | null;
    },
  ): Promise<UpdateConnectionFaultModeResponseDto> {
    assertOwnerRole(actor);
    assertWorkspaceActiveForMutation(actor);

    const connection = await this.catalogRepo.findConnectionById(actor.workspaceId, connectionId);
    if (!connection) {
      throw new AppError({
        code: "NOT_FOUND",
        message: "Koneksi toko tidak ditemukan pada workspace ini.",
      });
    }

    if (!connection.isSimulator || !actor.isDemoWorkspace) {
      throw new AppError({
        code: "CAPABILITY_UNAVAILABLE",
        message: "Pengaturan simulasi kegagalan hanya tersedia untuk koneksi simulator demo.",
      });
    }

    const normalizedFailListingId =
      input.failMode === "NORMAL" ? null : (input.failListingId ?? null);

    const requestHash = createHash("sha256")
      .update(
        JSON.stringify({
          connectionId: connection.id,
          failMode: input.failMode,
          failListingId: normalizedFailListingId,
          resetEpoch: Number(actor.resetEpoch),
        }),
        "utf8",
      )
      .digest("hex");

    const idempotencyKey = options.idempotencyKey ?? null;
    if (idempotencyKey && this.simulatorFaultPersistence) {
      const existing = await this.simulatorFaultPersistence.findFaultControlIdempotency(
        actor.workspaceId,
        idempotencyKey,
      );
      if (existing) {
        if (existing.requestHash !== requestHash) {
          throw new AppError({
            code: "IDEMPOTENCY_CONFLICT",
            message: "Idempotency-Key telah digunakan untuk konfigurasi simulator yang berbeda.",
          });
        }
        if (existing.status === "COMPLETED" && existing.responseSnapshot) {
          return existing.responseSnapshot;
        }
      }
    }

    if (this.simulatorFaultControlPort === null || this.simulatorFaultPersistence === null) {
      throw new AppError({
        code: "PROVIDER_UNAVAILABLE",
        message: "Layanan kontrol simulator belum tersedia pada runtime ini.",
      });
    }

    const previousFailMode = connection.simulatorFailMode ?? "NORMAL";
    const previousFailListingId = connection.simulatorFailListingId ?? null;
    const operationId = idempotencyKey ?? `fault-${options.correlationId}`;

    // Step 1: Apply fault mode on Simulator first and wait for authoritative ACK (DG-4.4)
    const simAck = await this.simulatorFaultControlPort.setFaultMode({
      workspaceId: actor.workspaceId,
      provider: connection.provider,
      failMode: input.failMode,
      failListingId: normalizedFailListingId,
      resetEpoch: Number(actor.resetEpoch),
      idempotencyKey: operationId,
      correlationId: options.correlationId,
    });

    const updatedAt = this.now();
    const responseDto: UpdateConnectionFaultModeResponseDto = {
      connectionId: connection.id,
      failMode: simAck.failMode,
      failListingId: simAck.failListingId,
      updatedAt: updatedAt.toISOString(),
    };

    // Step 2: Persist connection metadata, audit log, and idempotency snapshot atomically
    try {
      await this.unitOfWork.runInTransaction(async (tx) => {
        await this.simulatorFaultPersistence!.updateConnectionSimulatorFaultConfig(
          actor.workspaceId,
          connection.id,
          simAck.failMode,
          simAck.failListingId,
          updatedAt,
          tx,
          actor.resetEpoch,
        );

        await this.auditLogRepo.append(
          {
            workspaceId: actor.workspaceId,
            actorType: "USER",
            actorId: actor.userId,
            event: "CONNECTION_FAULT_MODE_UPDATED",
            entityType: "MarketplaceConnection",
            entityId: connection.id,
            proposalId: null,
            executionId: null,
            version: null,
            payloadRedacted: {
              actorRole: actor.role,
              provider: connection.provider,
              previousFailMode,
              failMode: simAck.failMode,
              failListingId: simAck.failListingId,
              providerRequestId: simAck.providerRequestId,
              isSimulator: connection.isSimulator,
            },
            correlationId: toNullableAuditUuid(options.correlationId),
            resetEpoch: actor.resetEpoch,
          },
          tx,
        );

        if (idempotencyKey) {
          await this.simulatorFaultPersistence!.saveFaultControlIdempotency(
            {
              workspaceId: actor.workspaceId,
              actorId: actor.userId,
              connectionId: connection.id,
              idempotencyKey,
              requestHash,
              responseSnapshot: responseDto,
              completedAt: updatedAt,
            },
            tx,
          );
        }
      });

      return responseDto;
    } catch (dbError) {
      // Step 3 (DG-4.4 Partial-Failure Recovery): DB commit failed after Simulator ACK.
      // Never return fake success; execute deterministic idempotent compensating rollback.
      let rollbackSucceeded = false;
      try {
        await this.simulatorFaultControlPort.setFaultMode({
          workspaceId: actor.workspaceId,
          provider: connection.provider,
          failMode: previousFailMode,
          failListingId: previousFailMode === "NORMAL" ? null : previousFailListingId,
          resetEpoch: Number(actor.resetEpoch),
          idempotencyKey: `${operationId}:rollback`,
          correlationId: options.correlationId,
        });
        rollbackSucceeded = true;
      } catch {
        rollbackSucceeded = false;
      }

      logSecurityEvent({
        event: rollbackSucceeded
          ? "simulator_fault_db_commit_failed_rolled_back"
          : "simulator_fault_reconciliation_required",
        level: "error",
        requestId: options.correlationId,
        userId: actor.userId,
        workspaceId: actor.workspaceId,
        errorCode: rollbackSucceeded ? "INTERNAL_ERROR" : "PROVIDER_UNAVAILABLE",
        metadata: {
          connectionId: connection.id,
          provider: connection.provider,
          operationId,
          rollbackSucceeded,
        },
      });

      if (!rollbackSucceeded) {
        throw new AppError({
          code: "PROVIDER_UNAVAILABLE",
          category: "INTEGRATION",
          message:
            "Perubahan mode simulasi gagal disimpan dan memerlukan pengulangan permintaan yang sama untuk rekonsiliasi.",
          cause: dbError,
        });
      }

      throw isAppError(dbError)
        ? dbError
        : new AppError({
            code: "INTERNAL_ERROR",
            category: "PERSISTENCE",
            message:
              "Gagal menyimpan konfigurasi simulator ke database; perubahan telah dibatalkan.",
            cause: dbError,
          });
    }
  }
}
