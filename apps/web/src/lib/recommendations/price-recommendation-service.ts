import {
  aggregateCompatibleMonthlyImpact,
  AppError,
  assertOwnerRole,
  assertWorkspaceActiveForMutation,
  createPriceRecommendationsRequestSchema,
  evaluateBatchPriceRecommendations,
  evaluateRecommendationStaleness,
  fromZodError,
  isAppError,
  parseRecommendationPricingInput,
  type ActorContext,
  type AggregatedMonthlyImpact,
  type AuditLogRepository,
  type CreatePriceRecommendationPersistenceInput,
  type ListingProviderConstraintPort,
  type PersistedPriceRecommendationRecord,
  type PricingMode,
  type RecommendationListingContext,
  type RecommendationPersistencePort,
  type RecommendationStalenessAssessment,
  type UnitOfWork,
} from "@carilaba/domain";

import { logSecurityEvent } from "@/lib/security/logger";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toNullableAuditUuid(value: string): string | null {
  return UUID_PATTERN.test(value) ? value : null;
}

export interface PriceRecommendationServiceDependencies {
  readonly recommendationRepo: RecommendationPersistencePort;
  readonly auditLogRepo: AuditLogRepository;
  readonly unitOfWork: UnitOfWork;
  /**
   * Optional narrow read-only adapter for live provider price constraints (`minPrice`,
   * `maxPrice`, `priceStep`, `currencyCode`). Explicitly `null` when simulator env is unconfigured.
   */
  readonly providerConstraintPort: ListingProviderConstraintPort | null;
  readonly now?: () => Date;
}

export interface GeneratePriceRecommendationsOptions {
  readonly correlationId: string;
  /**
   * When true, fails closed with `503 PROVIDER_UNAVAILABLE` if `providerConstraintPort` is unwired.
   * Defaults to `false` so pure persisted-snapshot workflows can operate deterministically without
   * fabricating provider constraints, while wired runtimes automatically validate live constraints.
   */
  readonly requireProviderConstraints?: boolean;
  /** Cooperative cancellation signal checked before provider calls and DB commit (`CP06-F05`). */
  readonly signal?: AbortSignal;
}

export type PersistedListingRecommendationItem =
  | {
      readonly listingId: string;
      readonly outcome: "READY";
      readonly recommendation: PersistedPriceRecommendationRecord;
      readonly targetAlreadyMet: boolean;
    }
  | {
      readonly listingId: string;
      readonly outcome: "REJECTED";
      readonly errorCode: string;
      readonly statusCode: number;
      readonly message: string;
      readonly details?: readonly { readonly field: string; readonly issue: string }[];
    };

export interface GeneratePriceRecommendationsResult {
  readonly workspaceId: string;
  readonly mode: PricingMode;
  readonly items: readonly PersistedListingRecommendationItem[];
  readonly summary: {
    readonly requestedCount: number;
    readonly readyCount: number;
    readonly rejectedCount: number;
    readonly aggregatedMonthlyImpact: AggregatedMonthlyImpact;
  };
  readonly correlationId: string;
}

/**
 * Internal deterministic application service for CORE-06 (`T-CORE-06-BE`).
 *
 * Guarantees:
 * - Workspace identity & Owner role strictly derived from trusted server `ActorContext`.
 * - Zero LLM dependencies, zero proposal creation/approval, zero external marketplace writes.
 * - Preserves per-listing outcomes (`READY` vs structured `REJECTED`) across 1..10 listing batches.
 * - Persists immutable `price_recommendations` snapshots with nullable `expires_at` (never invents 15m).
 * - Validates live provider constraints via read-only `ListingProviderConstraintPort` when wired
 *   (never fabricates universal Rp1.000–Rp100.000.000 limits).
 */
export class PriceRecommendationService {
  private readonly recommendationRepo: RecommendationPersistencePort;
  private readonly auditLogRepo: AuditLogRepository;
  private readonly unitOfWork: UnitOfWork;
  private readonly providerConstraintPort: ListingProviderConstraintPort | null;
  private readonly now: () => Date;

  constructor(deps: PriceRecommendationServiceDependencies) {
    this.recommendationRepo = deps.recommendationRepo;
    this.auditLogRepo = deps.auditLogRepo;
    this.unitOfWork = deps.unitOfWork;
    this.providerConstraintPort = deps.providerConstraintPort;
    this.now = deps.now ?? (() => new Date());
  }

  public async generateRecommendations(
    actor: ActorContext,
    rawRequest: unknown,
    options: GeneratePriceRecommendationsOptions,
  ): Promise<GeneratePriceRecommendationsResult> {
    assertOwnerRole(actor);
    assertWorkspaceActiveForMutation(actor);

    const parsedBody = createPriceRecommendationsRequestSchema.safeParse(rawRequest);
    if (!parsedBody.success) {
      throw fromZodError(parsedBody.error);
    }

    const request = parsedBody.data;
    const pricing = parseRecommendationPricingInput(request.pricing);
    const currentNow = this.now();

    let expiresAt: Date | null = null;
    if (request.expiresAt !== undefined && request.expiresAt !== null) {
      expiresAt = new Date(request.expiresAt);
      if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= currentNow.getTime()) {
        throw new AppError({
          code: "VALIDATION_ERROR",
          message: "Waktu kedaluwarsa rekomendasi (expiresAt) harus berada di masa depan.",
          details: [{ field: "expiresAt", issue: "expires_at_must_be_future" }],
        });
      }
    }

    if (options.requireProviderConstraints && this.providerConstraintPort === null) {
      throw new AppError({
        code: "PROVIDER_UNAVAILABLE",
        message: "Adapter validasi batasan harga provider belum tersedia pada runtime ini.",
      });
    }

    const baseContexts = await this.recommendationRepo.loadListingContextsForRecommendation(
      actor.workspaceId,
      request.listingIds,
    );

    const assertNotAborted = (): void => {
      if (options.signal?.aborted) {
        throw new AppError({
          code: "INTERNAL_ERROR",
          message: "Batas waktu eksekusi rekomendasi terlampaui sebelum penyimpanan.",
        });
      }
    };

    assertNotAborted();

    // Enrich loaded active contexts with read-only provider price constraints when adapter is wired
    const enrichedContexts = new Map<string, RecommendationListingContext>();
    const adapterRejections = new Map<
      string,
      {
        readonly errorCode: string;
        readonly statusCode: number;
        readonly message: string;
        readonly details?: readonly { readonly field: string; readonly issue: string }[];
      }
    >();

    for (const listingId of request.listingIds) {
      const ctx = baseContexts.get(listingId);
      if (!ctx) {
        continue;
      }

      if (
        this.providerConstraintPort !== null &&
        ctx.connection.status === "CONNECTED" &&
        ctx.listing.status === "ACTIVE"
      ) {
        assertNotAborted();
        if (!ctx.connection.capabilities.includes("GET_PRICE")) {
          if (options.requireProviderConstraints) {
            adapterRejections.set(listingId, {
              errorCode: "CAPABILITY_UNAVAILABLE",
              statusCode: 422,
              message:
                "Koneksi marketplace tidak mendukung capability pembacaan harga (GET_PRICE) yang diwajibkan untuk validasi batasan provider.",
              details: [{ field: "connection.capabilities", issue: "get_price_unsupported" }],
            });
          } else {
            enrichedContexts.set(listingId, ctx);
          }
          continue;
        }

        try {
          const constraints = await this.providerConstraintPort.getListingPriceConstraints(
            {
              workspaceId: actor.workspaceId,
              connectionId: ctx.connection.id,
              provider: ctx.connection.provider,
              resetEpoch: Number(actor.resetEpoch),
              correlationId: options.correlationId,
            },
            {
              externalListingId: ctx.listing.externalListingId,
              externalVariantId: ctx.listing.externalVariantId,
            },
          );
          enrichedContexts.set(listingId, {
            ...ctx,
            providerConstraints: constraints,
          });
        } catch (error) {
          const normalized = isAppError(error)
            ? error
            : new AppError({
                code: "PROVIDER_UNAVAILABLE",
                message: "Gagal membaca batasan harga provider untuk listing ini.",
                cause: error,
              });
          adapterRejections.set(listingId, {
            errorCode: normalized.code,
            statusCode: normalized.statusCode,
            message: normalized.message,
            ...(normalized.details ? { details: normalized.details } : {}),
          });
        }
      } else {
        enrichedContexts.set(listingId, ctx);
      }
    }

    const evaluatableListingIds = request.listingIds.filter((id) => !adapterRejections.has(id));
    const evaluatedBatch = evaluateBatchPriceRecommendations({
      workspaceId: actor.workspaceId,
      listingIds: evaluatableListingIds,
      contextsByListingId: enrichedContexts,
      pricing,
      provenance: request.provenance,
      workspaceResetEpoch: actor.resetEpoch,
    });

    const evaluatedByListingId = new Map(evaluatedBatch.map((entry) => [entry.listingId, entry]));
    const readyToPersist: CreatePriceRecommendationPersistenceInput[] = [];
    const targetAlreadyMetByListingId = new Map<string, boolean>();
    const riskResultsForAggregation = [];

    for (const listingId of request.listingIds) {
      const outcome = evaluatedByListingId.get(listingId);
      if (outcome && outcome.outcome === "READY") {
        const rec = outcome.recommendation;
        targetAlreadyMetByListingId.set(listingId, rec.targetAlreadyMet);
        riskResultsForAggregation.push(rec.risk);
        readyToPersist.push({
          workspaceId: rec.workspaceId,
          listingId: rec.listingId,
          productId: rec.productId,
          agentRunId: request.agentRunId ?? null,
          mode: rec.mode,
          targetMarginPct: rec.targetMarginPct,
          explicitPrice: rec.explicitPrice,
          relativePricePct: rec.relativePricePct,
          expectedPrice: rec.expectedPrice,
          targetPrice: rec.targetPrice,
          feeRate: rec.effectiveFeeRate,
          unitCost: rec.unitCost,
          currentContribution: rec.currentContribution,
          targetContribution: rec.targetContribution,
          currentMargin: rec.currentMargin,
          targetMargin: rec.targetMargin,
          monthlyUnitsScaled: rec.risk.baselineMonthlyUnitsScaled,
          monthlyDelta: rec.risk.monthlyDelta,
          costVersion: rec.costVersion,
          snapshotVersion: rec.snapshotVersion,
          costCompleteness: rec.costCompleteness,
          currencyCode: rec.currencyCode,
          assumptions: rec.assumptions,
          riskScenarios: rec.riskScenariosPayload,
          inputProvenance: rec.inputProvenance,
          expiresAt,
        });
      }
    }

    assertNotAborted();

    const persistedRecords = await this.unitOfWork.runInTransaction(async (tx) => {
      const saved =
        readyToPersist.length > 0
          ? await this.recommendationRepo.createRecommendations(readyToPersist, tx, {
              expectedResetEpoch: actor.resetEpoch,
            })
          : [];

      await this.auditLogRepo.append(
        {
          workspaceId: actor.workspaceId,
          actorType: "USER",
          actorId: actor.userId,
          event: "PRICE_RECOMMENDATIONS_GENERATED",
          entityType: "PriceRecommendation",
          entityId: saved[0]?.id ?? null,
          proposalId: null,
          executionId: null,
          version: null,
          correlationId: toNullableAuditUuid(options.correlationId),
          resetEpoch: actor.resetEpoch,
          payloadRedacted: {
            mode: pricing.mode,
            provenanceSource: request.provenance.source,
            requestedCount: request.listingIds.length,
            readyCount: saved.length,
            rejectedCount: request.listingIds.length - saved.length,
            providerConstraintsChecked: this.providerConstraintPort !== null,
            externalWritesTriggered: 0,
          },
        },
        tx,
      );

      return saved;
    });

    const persistedByListingId = new Map(persistedRecords.map((rec) => [rec.listingId, rec]));
    const items: PersistedListingRecommendationItem[] = [];

    for (const listingId of request.listingIds) {
      const adapterFailure = adapterRejections.get(listingId);
      if (adapterFailure) {
        items.push({
          listingId,
          outcome: "REJECTED",
          ...adapterFailure,
        });
        continue;
      }

      const persisted = persistedByListingId.get(listingId);
      if (persisted) {
        items.push({
          listingId,
          outcome: "READY",
          recommendation: persisted,
          targetAlreadyMet: targetAlreadyMetByListingId.get(listingId) ?? false,
        });
        continue;
      }

      const domainOutcome = evaluatedByListingId.get(listingId);
      if (domainOutcome && domainOutcome.outcome === "REJECTED") {
        items.push({
          listingId,
          outcome: "REJECTED",
          errorCode: domainOutcome.errorCode,
          statusCode: domainOutcome.statusCode,
          message: domainOutcome.message,
          ...(domainOutcome.details ? { details: domainOutcome.details } : {}),
        });
      }
    }

    logSecurityEvent({
      event: "PRICE_RECOMMENDATIONS_GENERATED",
      requestId: options.correlationId,
      workspaceId: actor.workspaceId,
      userId: actor.userId,
      metadata: {
        mode: pricing.mode,
        requestedCount: request.listingIds.length,
        readyCount: persistedRecords.length,
        rejectedCount: request.listingIds.length - persistedRecords.length,
      },
    });

    return {
      workspaceId: actor.workspaceId,
      mode: pricing.mode,
      items,
      summary: {
        requestedCount: request.listingIds.length,
        readyCount: persistedRecords.length,
        rejectedCount: request.listingIds.length - persistedRecords.length,
        aggregatedMonthlyImpact: aggregateCompatibleMonthlyImpact(riskResultsForAggregation),
      },
      correlationId: options.correlationId,
    };
  }

  public async checkRecommendationFreshness(
    actor: ActorContext,
    recommendationId: string,
    options: { readonly correlationId?: string; readonly markStaleIfOutdated?: boolean } = {},
  ): Promise<RecommendationStalenessAssessment> {
    assertOwnerRole(actor);
    if (options.markStaleIfOutdated) {
      assertWorkspaceActiveForMutation(actor);
    }

    const recommendation = await this.recommendationRepo.findRecommendationById(
      actor.workspaceId,
      recommendationId,
    );

    if (!recommendation) {
      throw new AppError({
        code: "NOT_FOUND",
        message: "Rekomendasi tidak ditemukan pada workspace ini.",
      });
    }

    const contexts = await this.recommendationRepo.loadListingContextsForRecommendation(
      actor.workspaceId,
      [recommendation.listingId],
    );
    const currentContext = contexts.get(recommendation.listingId) ?? null;

    const assessment = evaluateRecommendationStaleness({
      recommendation,
      currentContext,
      currentWorkspaceResetEpoch: actor.resetEpoch,
      now: this.now(),
    });

    if (options.markStaleIfOutdated && recommendation.status === "READY") {
      if (assessment.isExpired) {
        await this.recommendationRepo.markRecommendationStatus(
          actor.workspaceId,
          recommendation.id,
          "EXPIRED",
          undefined,
          { expectedResetEpoch: actor.resetEpoch },
        );
      } else if (assessment.isStale) {
        await this.recommendationRepo.markRecommendationStatus(
          actor.workspaceId,
          recommendation.id,
          "STALE",
          undefined,
          { expectedResetEpoch: actor.resetEpoch },
        );
      }
    }

    return assessment;
  }
}
