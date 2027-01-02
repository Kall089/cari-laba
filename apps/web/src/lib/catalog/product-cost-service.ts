import { createHash } from "node:crypto";

import {
  AppError,
  assertOwnerRole,
  assertWorkspaceActiveForMutation,
  evaluateProductCostInput,
  formatNullableIdrToString,
  isMateriallyEqualProductCost,
  toProductCostDto,
  type ActorContext,
  type AuditLogRepository,
  type EvaluatedProductCost,
  type PatchProductCostRequest,
  type PatchProductCostResponseDto,
  type ProductCostPersistencePort,
  type UnitOfWork,
} from "@carilaba/domain";

import { logSecurityEvent } from "@/lib/security/logger";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toNullableAuditUuid(value: string): string | null {
  return UUID_PATTERN.test(value) ? value : null;
}

function buildCostUpdateRequestHash(
  productId: string,
  expectedVersion: number,
  evaluated: EvaluatedProductCost,
): string {
  const canonicalPayload = JSON.stringify({
    productId,
    expectedVersion,
    cost: {
      cogs: formatNullableIdrToString(evaluated.cogs),
      packaging: formatNullableIdrToString(evaluated.packaging),
      sellerDiscount: formatNullableIdrToString(evaluated.sellerDiscount),
      adsPerUnit: formatNullableIdrToString(evaluated.adsPerUnit),
      returnsPerUnit: formatNullableIdrToString(evaluated.returnsPerUnit),
      otherFixedPerUnit: formatNullableIdrToString(evaluated.otherFixedPerUnit),
      currencyCode: evaluated.currencyCode,
    },
    source: evaluated.source,
    assumptions: evaluated.assumptions,
  });

  return createHash("sha256").update(canonicalPayload).digest("hex");
}

export interface ProductCostServiceDependencies {
  readonly productCostRepo: ProductCostPersistencePort;
  readonly auditLogRepo: AuditLogRepository;
  readonly unitOfWork: UnitOfWork;
  readonly now?: () => Date;
}

export interface UpdateProductCostOptions {
  readonly correlationId: string;
  readonly idempotencyKey?: string | null;
}

/**
 * Application service for CORE-05 immutable ProductCost versioning (`PATCH /api/products/:id/cost`).
 *
 * Guarantees:
 * - Server-side Owner role + active workspace enforcement (never trusts client workspaceId or completeness).
 * - Domain evaluation validates all 6 canonical components, provenance, estimate assumptions,
 *   and prevents marketplace fee double-counting before entering a DB transaction.
 * - Serializes concurrent updates per `(workspaceId, productId)` via product row lock (`FOR UPDATE`).
 * - Enforces optimistic concurrency via `expectedVersion` (`409 VERSION_CONFLICT` on mismatch).
 * - Preserves immutable historical versions; creates `version = currentVersion + 1` on material change.
 * - Atomically marks dependent `READY` recommendations with `cost_version < newVersion` as `STALE`.
 * - Does NOT mutate `PENDING` proposals (`ProposalStatus` has no `STALE` enum; approval-time
 *   revalidation in CORE-10 checks `proposal_items.cost_version`); reports authoritative `proposalCount: 0`.
 * - Zero external marketplace writes.
 */
export class ProductCostService {
  private readonly productCostRepo: ProductCostPersistencePort;
  private readonly auditLogRepo: AuditLogRepository;
  private readonly unitOfWork: UnitOfWork;
  private readonly now: () => Date;

  constructor(deps: ProductCostServiceDependencies) {
    this.productCostRepo = deps.productCostRepo;
    this.auditLogRepo = deps.auditLogRepo;
    this.unitOfWork = deps.unitOfWork;
    this.now = deps.now ?? (() => new Date());
  }

  public async updateProductCost(
    actor: ActorContext,
    productId: string,
    input: PatchProductCostRequest,
    options: UpdateProductCostOptions,
  ): Promise<PatchProductCostResponseDto> {
    assertOwnerRole(actor);
    assertWorkspaceActiveForMutation(actor);

    const evaluated = evaluateProductCostInput(input);
    const idempotencyKey = options.idempotencyKey?.trim() || null;
    const requestHash = idempotencyKey
      ? buildCostUpdateRequestHash(productId, input.expectedVersion, evaluated)
      : null;

    const response = await this.unitOfWork.runInTransaction(async (tx) => {
      const lockedProduct = await this.productCostRepo.lockProductForCostUpdate(
        actor.workspaceId,
        productId,
        tx,
        actor.resetEpoch,
      );

      if (!lockedProduct) {
        throw new AppError({
          code: "NOT_FOUND",
          message: "Produk tidak ditemukan pada workspace ini.",
        });
      }

      if (idempotencyKey && requestHash) {
        const existingIdempotency = await this.productCostRepo.findCostUpdateIdempotency(
          actor.workspaceId,
          idempotencyKey,
          tx,
        );

        if (existingIdempotency) {
          if (existingIdempotency.requestHash !== requestHash) {
            throw new AppError({
              code: "IDEMPOTENCY_CONFLICT",
              message:
                "Idempotency-Key telah digunakan sebelumnya dengan payload biaya yang berbeda.",
            });
          }

          if (
            existingIdempotency.status === "COMPLETED" &&
            existingIdempotency.responseSnapshot !== null
          ) {
            return existingIdempotency.responseSnapshot;
          }

          throw new AppError({
            code: "IDEMPOTENCY_CONFLICT",
            message: "Permintaan dengan Idempotency-Key ini sedang diproses atau belum selesai.",
          });
        }
      }

      if (lockedProduct.status === "ARCHIVED") {
        throw new AppError({
          code: "COST_INVALID",
          message: "Produk yang sudah diarsipkan tidak dapat diperbarui konfigurasi biayanya.",
          details: [{ field: "productId", issue: "product_archived" }],
        });
      }

      const latestCost = await this.productCostRepo.findLatestProductCost(
        actor.workspaceId,
        productId,
        tx,
      );
      const currentVersion = latestCost?.version ?? 0;

      if (input.expectedVersion !== currentVersion) {
        throw new AppError({
          code: "VERSION_CONFLICT",
          message:
            "Versi biaya produk telah berubah. Muat ulang data biaya terbaru sebelum menyimpan perubahan.",
        });
      }

      const completedAt = this.now();

      // Canonical material no-op: do not mint a redundant cost version or invalidate fresh recommendations.
      if (latestCost !== null && isMateriallyEqualProductCost(latestCost, evaluated)) {
        const dto = toProductCostDto(latestCost);
        if (!dto) {
          throw new AppError({
            code: "INTERNAL_ERROR",
            message: "Gagal memetakan konfigurasi biaya produk.",
          });
        }

        const noOpResponse: PatchProductCostResponseDto = {
          productId,
          cost: dto,
          invalidated: {
            recommendationCount: 0,
            proposalCount: 0,
          },
        };

        if (idempotencyKey && requestHash) {
          await this.productCostRepo.saveCostUpdateIdempotency(
            {
              workspaceId: actor.workspaceId,
              actorId: actor.userId,
              productId,
              idempotencyKey,
              requestHash,
              responseSnapshot: noOpResponse,
              completedAt,
            },
            tx,
          );
        }

        return noOpResponse;
      }

      const nextVersion = currentVersion + 1;
      const created = await this.productCostRepo.createProductCostVersion(
        {
          workspaceId: actor.workspaceId,
          productId,
          version: nextVersion,
          cogs: evaluated.cogs,
          packaging: evaluated.packaging,
          sellerDiscount: evaluated.sellerDiscount,
          adsPerUnit: evaluated.adsPerUnit,
          returnsPerUnit: evaluated.returnsPerUnit,
          otherFixedPerUnit: evaluated.otherFixedPerUnit,
          completeness: evaluated.completeness,
          source: evaluated.source,
          assumptions: evaluated.assumptions,
          currencyCode: evaluated.currencyCode,
          createdBy: actor.userId,
        },
        tx,
      );

      const invalidatedRecommendationCount =
        await this.productCostRepo.markReadyRecommendationsStaleForProduct(
          actor.workspaceId,
          productId,
          created.version,
          tx,
        );

      const costDto = toProductCostDto(created);
      if (!costDto) {
        throw new AppError({
          code: "INTERNAL_ERROR",
          message: "Gagal memetakan konfigurasi biaya produk terbaru.",
        });
      }

      const result: PatchProductCostResponseDto = {
        productId,
        cost: costDto,
        invalidated: {
          recommendationCount: invalidatedRecommendationCount,
          // ProposalStatus has no STALE state (APPROVAL_EXECUTION_SPEC §3.1/§3.4);
          // PENDING proposals retain costVersion snapshot for CORE-10 approval-time revalidation.
          proposalCount: 0,
        },
      };

      await this.auditLogRepo.append(
        {
          workspaceId: actor.workspaceId,
          actorType: "USER",
          actorId: actor.userId,
          event: "PRODUCT_COST_UPDATED",
          entityType: "ProductCost",
          entityId: created.id,
          proposalId: null,
          executionId: null,
          version: created.version,
          correlationId: toNullableAuditUuid(options.correlationId),
          resetEpoch: actor.resetEpoch,
          payloadRedacted: {
            productId,
            previousVersion: currentVersion,
            newVersion: created.version,
            completeness: created.completeness,
            isEstimated: created.completeness === "ESTIMATED",
            hasCogs: created.cogs !== null,
            currencyCode: created.currencyCode,
            invalidatedRecommendationCount,
            invalidatedProposalCount: 0,
            idempotentKeyProvided: idempotencyKey !== null,
          },
        },
        tx,
      );

      if (idempotencyKey && requestHash) {
        await this.productCostRepo.saveCostUpdateIdempotency(
          {
            workspaceId: actor.workspaceId,
            actorId: actor.userId,
            productId,
            idempotencyKey,
            requestHash,
            responseSnapshot: result,
            completedAt,
          },
          tx,
        );
      }

      return result;
    });

    logSecurityEvent({
      event: "PRODUCT_COST_UPDATED",
      requestId: options.correlationId,
      workspaceId: actor.workspaceId,
      userId: actor.userId,
      metadata: {
        productId,
        version: response.cost.version,
        completeness: response.cost.completeness,
        invalidatedRecommendations: response.invalidated.recommendationCount,
      },
    });

    return response;
  }
}
