import { createHash } from "node:crypto";

import {
  AppError,
  assertOwnerRole,
  assertWorkspaceActiveForMutation,
  decodeProposalListCursor,
  DEFAULT_PROPOSALS_PAGE_LIMIT,
  deriveProposalAggregateStatus,
  encodeProposalListCursor,
  evaluateListingPriceRecommendation,
  formatDecimalRate,
  formatIdrToString,
  getSummaryQuerySchema,
  isAppError,
  listProposalsQuerySchema,
  parsePositiveIdrString,
  PROPOSAL_REJECT_IDEMPOTENCY_OPERATION,
  PROPOSAL_REVISE_IDEMPOTENCY_OPERATION,
  rejectProposalRequestSchema,
  rejectProposalResponseDtoSchema,
  resolveEffectiveProposalStatus,
  reviseProposalRequestSchema,
  reviseProposalResponseDtoSchema,
  RISK_SENSITIVITY_DISCLAIMER,
  sumNullableMonthlyDeltas,
  type ActorContext,
  type GetSummaryQuery,
  type IdrAmount,
  type ListingProviderConstraintPort,
  type ListProposalsQuery,
  type ListProposalsResponseDto,
  type ProposalCardDto,
  type ProposalCreationPort,
  type ProposalDetailResponseDto,
  type ProposalPersistencePort,
  type ProposalSource,
  type ProposalStatus,
  type ProviderPriceConstraints,
  type RejectProposalRequest,
  type RejectProposalResponseDto,
  type ReviseProposalRequest,
  type ReviseProposalResponseDto,
  type SummaryResponseDto,
  type UnitOfWork,
} from "@carilaba/domain";

import { logSecurityEvent } from "@/lib/security/logger";

export interface ProposalServiceDependencies {
  readonly proposalRepo: ProposalPersistencePort;
  readonly unitOfWork: UnitOfWork;
  readonly providerConstraintPort: ListingProviderConstraintPort | null;
  readonly now?: () => Date;
}

export interface ProposalMutationOptions {
  readonly correlationId: string;
  readonly idempotencyKey?: string | null;
}

function hashCanonicalRequest(payload: unknown): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

/**
 * CORE-09 Proposal Lifecycle, Multi-Listing Atomic Revise, Reject & Summary Application Service
 * (`ADR-010`, `DG-CORE-09-A..C`).
 *
 * Guarantees:
 * - Implements `ProposalCreationPort` for Agent `margin_review` and `propose_price_change`.
 * - Zero external marketplace write calls (only optional read-only `providerConstraintPort`
 *   calls executed strictly OUTSIDE PostgreSQL transactions).
 * - Owner RBAC, workspace active mutation guard, and strict tenant/resetEpoch isolation on all calls.
 */
export class ProposalService implements ProposalCreationPort {
  private readonly proposalRepo: ProposalPersistencePort;
  private readonly unitOfWork: UnitOfWork;
  private readonly providerConstraintPort: ListingProviderConstraintPort | null;
  private readonly now: () => Date;

  constructor(deps: ProposalServiceDependencies) {
    this.proposalRepo = deps.proposalRepo;
    this.unitOfWork = deps.unitOfWork;
    this.providerConstraintPort = deps.providerConstraintPort;
    this.now = deps.now ?? (() => new Date());
  }

  public async createDraftProposalFromRecommendations(
    actor: ActorContext,
    input: {
      readonly agentRunId: string;
      readonly recommendationIds: readonly string[];
      readonly correlationId: string;
      readonly source?: ProposalSource | null;
    },
  ): Promise<{
    readonly proposalId: string;
    readonly version: number;
    readonly itemCount: number;
    readonly expiresAt: Date;
    readonly status: ProposalStatus;
  }> {
    assertOwnerRole(actor);
    assertWorkspaceActiveForMutation(actor);

    const now = this.now();
    const created = await this.unitOfWork.runInTransaction((tx) =>
      this.proposalRepo.createProposalFromRecommendations(
        {
          workspaceId: actor.workspaceId,
          actorId: actor.userId,
          expectedResetEpoch: actor.resetEpoch,
          agentRunId: input.agentRunId,
          source: input.source ?? null,
          recommendationIds: input.recommendationIds,
          correlationId: input.correlationId,
          now,
        },
        tx,
      ),
    );

    logSecurityEvent({
      event: "PROPOSAL_CREATED",
      requestId: input.correlationId,
      workspaceId: actor.workspaceId,
      userId: actor.userId,
      metadata: {
        proposalId: created.proposalId,
        proposalGroupId: created.proposalGroupId,
        version: created.version,
        itemCount: created.itemCount,
        supersededCount: created.supersededProposalIds.length,
      },
    });

    return {
      proposalId: created.proposalId,
      version: created.version,
      itemCount: created.itemCount,
      expiresAt: created.expiresAt,
      status: created.status,
    };
  }

  public async listProposals(
    actor: ActorContext,
    rawQuery: Partial<ListProposalsQuery> = {},
  ): Promise<ListProposalsResponseDto> {
    assertOwnerRole(actor);

    const parsed = listProposalsQuerySchema.safeParse(rawQuery);
    if (!parsed.success) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "Parameter filter daftar usulan tidak valid.",
      });
    }

    const statusFilter = parsed.data.status ?? null;
    const limit = parsed.data.limit ?? DEFAULT_PROPOSALS_PAGE_LIMIT;
    const cursor = parsed.data.cursor
      ? decodeProposalListCursor(parsed.data.cursor, actor.workspaceId, statusFilter)
      : null;

    const now = this.now();
    const { rows, hasMore } = await this.proposalRepo.listProposals({
      workspaceId: actor.workspaceId,
      currentResetEpoch: actor.resetEpoch,
      statusFilter,
      cursor,
      limit,
      now,
    });

    const items: ProposalCardDto[] = rows.map((row) => ({
      id: row.id,
      proposalGroupId: row.proposalGroupId,
      version: row.version,
      status: row.status,
      aggregateStatus: deriveProposalAggregateStatus(
        row.status,
        row.executionStatuses.map((status) => ({ status })),
      ),
      source: row.source,
      agentRunId: row.agentRunId,
      createdAt: row.createdAt.toISOString(),
      expiresAt: row.expiresAt.toISOString(),
      itemCount: row.itemCount,
      summary: {
        potentialMonthlyDelta: row.potentialMonthlyDelta,
        currencyCode: "IDR",
      },
    }));

    const lastRow = rows.length > 0 ? rows[rows.length - 1]! : null;
    const nextCursor =
      hasMore && lastRow !== null
        ? encodeProposalListCursor({
            workspaceId: actor.workspaceId,
            statusFilter,
            createdAt: lastRow.createdAt,
            id: lastRow.id,
          })
        : null;

    return {
      items,
      nextCursor,
      hasMore,
    };
  }

  public async getProposalDetail(
    actor: ActorContext,
    proposalId: string,
  ): Promise<ProposalDetailResponseDto> {
    assertOwnerRole(actor);

    const detail = await this.proposalRepo.getProposalDetail({
      workspaceId: actor.workspaceId,
      currentResetEpoch: actor.resetEpoch,
      proposalId,
      now: this.now(),
    });

    if (!detail) {
      throw new AppError({
        code: "NOT_FOUND",
        message: "Usulan tidak ditemukan pada workspace ini.",
      });
    }

    return detail;
  }

  public async rejectProposal(
    actor: ActorContext,
    proposalId: string,
    rawBody: RejectProposalRequest,
    options: ProposalMutationOptions,
  ): Promise<RejectProposalResponseDto> {
    assertOwnerRole(actor);
    assertWorkspaceActiveForMutation(actor);

    const body = rejectProposalRequestSchema.parse(rawBody);
    const idempotencyKey = options.idempotencyKey ?? null;
    const requestHash = idempotencyKey
      ? hashCanonicalRequest({
          operation: PROPOSAL_REJECT_IDEMPOTENCY_OPERATION,
          proposalId,
          version: body.version,
        })
      : null;

    if (idempotencyKey && requestHash) {
      const existing = await this.proposalRepo.findIdempotencyRecord(
        actor.workspaceId,
        PROPOSAL_REJECT_IDEMPOTENCY_OPERATION,
        idempotencyKey,
        rejectProposalResponseDtoSchema,
      );
      if (existing) {
        if (existing.requestHash !== requestHash) {
          throw new AppError({
            code: "IDEMPOTENCY_CONFLICT",
            message: "Idempotency-Key telah digunakan untuk permintaan penolakan yang berbeda.",
          });
        }
        if (existing.status === "COMPLETED" && existing.responseSnapshot) {
          return existing.responseSnapshot;
        }
      }
    }

    const now = this.now();

    // Commit lazy expiry + reservation release BEFORE throwing 410 EXPIRED
    const expiryCheck = await this.proposalRepo.expireProposalIfPastDeadline(
      actor.workspaceId,
      proposalId,
      actor.userId,
      actor.resetEpoch,
      options.correlationId,
      now,
    );
    if (!expiryCheck.found) {
      throw new AppError({
        code: "NOT_FOUND",
        message: "Usulan tidak ditemukan pada workspace ini.",
      });
    }
    if (expiryCheck.isExpired) {
      throw new AppError({
        code: "EXPIRED",
        message: "Masa berlaku usulan telah habis.",
      });
    }

    const result = await this.unitOfWork.runInTransaction((tx) =>
      this.proposalRepo.rejectProposal(
        {
          workspaceId: actor.workspaceId,
          actorId: actor.userId,
          expectedResetEpoch: actor.resetEpoch,
          proposalId,
          version: body.version,
          correlationId: options.correlationId,
          idempotencyKey,
          requestHash,
          now,
        },
        tx,
      ),
    );

    logSecurityEvent({
      event: "PROPOSAL_REJECTED",
      requestId: options.correlationId,
      workspaceId: actor.workspaceId,
      userId: actor.userId,
      metadata: {
        proposalId: result.proposalId,
        version: result.version,
      },
    });

    return result;
  }

  public async reviseProposal(
    actor: ActorContext,
    proposalId: string,
    rawBody: ReviseProposalRequest,
    options: ProposalMutationOptions,
  ): Promise<ReviseProposalResponseDto> {
    assertOwnerRole(actor);
    assertWorkspaceActiveForMutation(actor);

    const body = reviseProposalRequestSchema.parse(rawBody);
    const idempotencyKey = options.idempotencyKey ?? null;
    const normalizedChanges = [...body.changes]
      .sort((a, b) => (a.listingId < b.listingId ? -1 : a.listingId > b.listingId ? 1 : 0))
      .map((c) => ({ listingId: c.listingId, price: c.price }));

    const requestHash = idempotencyKey
      ? hashCanonicalRequest({
          operation: PROPOSAL_REVISE_IDEMPOTENCY_OPERATION,
          proposalId,
          version: body.version,
          changes: normalizedChanges,
        })
      : null;

    if (idempotencyKey && requestHash) {
      const existing = await this.proposalRepo.findIdempotencyRecord(
        actor.workspaceId,
        PROPOSAL_REVISE_IDEMPOTENCY_OPERATION,
        idempotencyKey,
        reviseProposalResponseDtoSchema,
      );
      if (existing) {
        if (existing.requestHash !== requestHash) {
          throw new AppError({
            code: "IDEMPOTENCY_CONFLICT",
            message: "Idempotency-Key telah digunakan untuk permintaan revisi yang berbeda.",
          });
        }
        if (existing.status === "COMPLETED" && existing.responseSnapshot) {
          return existing.responseSnapshot;
        }
      }
    }

    const now = this.now();

    // Commit lazy expiry + reservation release BEFORE throwing 410 EXPIRED
    const expiryCheck = await this.proposalRepo.expireProposalIfPastDeadline(
      actor.workspaceId,
      proposalId,
      actor.userId,
      actor.resetEpoch,
      options.correlationId,
      now,
    );
    if (!expiryCheck.found) {
      throw new AppError({
        code: "NOT_FOUND",
        message: "Usulan tidak ditemukan pada workspace ini.",
      });
    }
    if (expiryCheck.isExpired) {
      throw new AppError({
        code: "EXPIRED",
        message: "Masa berlaku usulan telah habis dan tidak dapat direvisi.",
      });
    }

    // Pre-load snapshot OUTSIDE transaction so read-only provider constraint HTTP calls never run inside DB TX
    const preSnapshot = await this.proposalRepo.loadPreReviseSnapshot(
      actor.workspaceId,
      proposalId,
    );
    if (!preSnapshot) {
      throw new AppError({
        code: "NOT_FOUND",
        message: "Usulan tidak ditemukan pada workspace ini.",
      });
    }

    if (preSnapshot.proposal.resetEpoch !== actor.resetEpoch) {
      throw new AppError({
        code: "RESET_EPOCH_MISMATCH",
        message: "Usulan berasal dari sesi data sebelum reset dan tidak dapat direvisi.",
      });
    }

    if (preSnapshot.proposal.version !== body.version) {
      throw new AppError({
        code: "VERSION_CONFLICT",
        message: "Versi usulan tidak cocok. Muat ulang versi usulan terbaru sebelum merevisi.",
      });
    }

    if (preSnapshot.proposal.status !== "PENDING") {
      throw new AppError({
        code: "VERSION_CONFLICT",
        message: "Usulan sudah tidak berstatus PENDING sehingga tidak dapat direvisi.",
      });
    }

    const proposalListingIds = new Set(preSnapshot.items.map((item) => item.listingId));
    const changedListingIds = new Set<string>();
    const targetPriceByListingId = new Map<string, IdrAmount>();

    for (const item of preSnapshot.items) {
      targetPriceByListingId.set(item.listingId, item.targetPrice);
    }

    for (const change of body.changes) {
      if (!proposalListingIds.has(change.listingId)) {
        throw new AppError({
          code: "VALIDATION_ERROR",
          message: "Salah satu listingId pada perubahan tidak termasuk dalam usulan yang direvisi.",
          details: [{ field: "changes", issue: "listing_not_in_proposal" }],
        });
      }
      const parsedPrice = parsePositiveIdrString(change.price, "changes.price");
      changedListingIds.add(change.listingId);
      targetPriceByListingId.set(change.listingId, parsedPrice);
    }

    // Read-only provider price constraints fetch strictly OUTSIDE PostgreSQL transaction
    const providerConstraintsByListingId = new Map<string, ProviderPriceConstraints>();
    if (this.providerConstraintPort !== null) {
      for (const item of preSnapshot.items) {
        const ctx = item.context;
        if (!ctx) {
          continue;
        }
        if (ctx.connection.status === "CONNECTED" && ctx.listing.status === "ACTIVE") {
          if (!ctx.connection.capabilities.includes("GET_PRICE")) {
            throw new AppError({
              code: "CAPABILITY_UNAVAILABLE",
              message:
                "Koneksi marketplace tidak mendukung capability pembacaan harga (GET_PRICE) untuk validasi revisi.",
              details: [{ field: "connection.capabilities", issue: "get_price_unsupported" }],
            });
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
            providerConstraintsByListingId.set(item.listingId, constraints);
          } catch (error) {
            if (isAppError(error)) {
              throw error;
            }
            throw new AppError({
              code: "PROVIDER_UNAVAILABLE",
              message: "Gagal membaca batasan harga provider untuk memvalidasi revisi usulan.",
              cause: error,
            });
          }
        }
      }
    }

    // Re-sample current timestamp AFTER outbound provider HTTP calls so proposals that expired
    // while waiting on provider latency cannot slip through as non-expired (`PHE-A07`).
    const commitNow = this.now();
    if (preSnapshot.proposal.expiresAt.getTime() <= commitNow.getTime()) {
      await this.proposalRepo.expireProposalIfPastDeadline(
        actor.workspaceId,
        proposalId,
        actor.userId,
        actor.resetEpoch,
        options.correlationId,
        commitNow,
      );
      throw new AppError({
        code: "EXPIRED",
        message: "Masa berlaku usulan telah habis dan tidak dapat direvisi.",
      });
    }

    const result = await this.unitOfWork.runInTransaction((tx) =>
      this.proposalRepo.commitRevisedProposal(
        {
          workspaceId: actor.workspaceId,
          actorId: actor.userId,
          expectedResetEpoch: actor.resetEpoch,
          oldProposalId: proposalId,
          expectedVersion: body.version,
          changedListingIds,
          targetPriceByListingId,
          providerConstraintsByListingId,
          correlationId: options.correlationId,
          idempotencyKey,
          requestHash,
          now: commitNow,
          evaluateItem: ({ context, requestedPrice, isChanged }) => {
            if (
              !context.connection.capabilities.includes("UPDATE_PRICE") ||
              !context.connection.capabilities.includes("GET_PRICE")
            ) {
              throw new AppError({
                code: "CAPABILITY_UNAVAILABLE",
                message:
                  "Koneksi marketplace harus mendukung capability UPDATE_PRICE dan GET_PRICE untuk revisi usulan.",
                details: [{ field: "connection.capabilities", issue: "capability_unsupported" }],
              });
            }

            const computed = evaluateListingPriceRecommendation({
              workspaceId: actor.workspaceId,
              context,
              pricing: {
                mode: "EXPLICIT_PRICE",
                explicitPrice: requestedPrice,
                rawInput: formatIdrToString(requestedPrice),
              },
              provenance: {
                source: "OWNER_FORM",
                inputSpan: isChanged
                  ? "proposal_revise_changed"
                  : "proposal_revise_carried_forward",
                workflowConfigId: `proposal_revise:${proposalId}:v${body.version}`,
              },
              workspaceResetEpoch: actor.resetEpoch,
            });

            if (computed.targetPrice === computed.expectedPrice) {
              throw new AppError({
                code: "VALIDATION_ERROR",
                message:
                  "Harga target sama dengan harga listing saat ini; tidak ada perubahan harga untuk diusulkan.",
                details: [{ field: "changes.price", issue: "noop_price_change" }],
              });
            }

            return {
              persistenceInput: {
                workspaceId: computed.workspaceId,
                listingId: computed.listingId,
                productId: computed.productId,
                // Always null on Owner HTTP revise so CP06-F05 active-run fence & run potensiAwal stay clean
                agentRunId: null,
                mode: computed.mode,
                targetMarginPct: computed.targetMarginPct,
                explicitPrice: computed.explicitPrice,
                relativePricePct: computed.relativePricePct,
                expectedPrice: computed.expectedPrice,
                targetPrice: computed.targetPrice,
                feeRate: computed.effectiveFeeRate,
                unitCost: computed.unitCost,
                currentContribution: computed.currentContribution,
                targetContribution: computed.targetContribution,
                currentMargin: computed.currentMargin,
                targetMargin: computed.targetMargin,
                monthlyUnitsScaled: computed.risk.baselineMonthlyUnitsScaled,
                monthlyDelta: computed.risk.monthlyDelta,
                costVersion: computed.costVersion,
                snapshotVersion: computed.snapshotVersion,
                costCompleteness: computed.costCompleteness,
                currencyCode: computed.currencyCode,
                assumptions: {
                  ...computed.assumptions,
                  revisedFromProposalId: proposalId,
                  revisedFromVersion: body.version,
                  itemRevisedByOwner: isChanged,
                },
                riskScenarios: computed.riskScenariosPayload,
                inputProvenance: computed.inputProvenance,
                expiresAt: null,
              },
              responseItem: {
                listingId: computed.listingId,
                expectedPrice: formatIdrToString(computed.expectedPrice),
                targetPrice: formatIdrToString(computed.targetPrice),
                currentMargin: formatDecimalRate(computed.currentMargin),
                targetMargin: formatDecimalRate(computed.targetMargin),
                monthlyDelta:
                  computed.risk.monthlyDelta === null
                    ? null
                    : formatIdrToString(computed.risk.monthlyDelta),
              },
              monthlyDelta: computed.risk.monthlyDelta,
            };
          },
        },
        tx,
      ),
    );

    logSecurityEvent({
      event: "PROPOSAL_REVISED",
      requestId: options.correlationId,
      workspaceId: actor.workspaceId,
      userId: actor.userId,
      metadata: {
        oldProposalId: result.oldProposalId,
        newProposalId: result.newProposalId,
        version: result.version,
        changedListingCount: changedListingIds.size,
      },
    });

    return result;
  }

  public async getSummary(
    actor: ActorContext,
    rawQuery: Partial<GetSummaryQuery> = {},
  ): Promise<SummaryResponseDto> {
    assertOwnerRole(actor);

    const parsed = getSummaryQuerySchema.safeParse(rawQuery);
    if (!parsed.success) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "Parameter ringkasan tidak valid.",
      });
    }

    const now = this.now();
    const runId = parsed.data.runId ?? null;
    const data = await this.proposalRepo.loadSummaryData({
      workspaceId: actor.workspaceId,
      currentResetEpoch: actor.resetEpoch,
      runId,
      now,
    });

    const potensiAwalItems: Array<{ readonly monthlyDelta: IdrAmount | null }> = [];
    const potensiItems: Array<{ readonly monthlyDelta: IdrAmount | null }> = [];
    const approvedItems: Array<{ readonly monthlyDelta: IdrAmount | null }> = [];
    const verifiedItems: Array<{ readonly monthlyDelta: IdrAmount | null }> = [];

    if (runId !== null) {
      // ADR-010 §2.2 + PHC-05:
      // - potensiAwal preserves the INITIAL non-noop recommendation per listingId in the run.
      // - RECOMMEND-only potensi uses the LATEST non-noop recommendation per listingId in the run.
      const initialRecByListing = new Map<
        string,
        (typeof data.initialRunRecommendations)[number]
      >();
      const latestRecByListing = new Map<string, (typeof data.initialRunRecommendations)[number]>();
      for (const rec of data.initialRunRecommendations) {
        if (rec.expectedPrice !== rec.targetPrice) {
          if (!initialRecByListing.has(rec.listingId)) {
            initialRecByListing.set(rec.listingId, rec);
          }
          latestRecByListing.set(rec.listingId, rec);
        }
      }
      for (const rec of initialRecByListing.values()) {
        potensiAwalItems.push({ monthlyDelta: rec.monthlyDelta });
      }

      if (data.proposalVersions.length > 0) {
        // Group proposals of this run by proposalGroupId and aggregate ONLY active latest versions
        const groups = new Map<string, Array<(typeof data.proposalVersions)[number]>>();
        for (const pv of data.proposalVersions) {
          const list = groups.get(pv.proposalGroupId) ?? [];
          list.push(pv);
          groups.set(pv.proposalGroupId, list);
        }

        for (const versions of groups.values()) {
          versions.sort((a, b) => a.version - b.version);
          const latest = versions[versions.length - 1]!;
          const effectiveStatus = resolveEffectiveProposalStatus(
            latest.status,
            latest.expiresAt,
            now,
          );

          if (effectiveStatus === "PENDING") {
            for (const item of latest.items) {
              potensiItems.push({ monthlyDelta: item.monthlyDelta });
            }
          } else if (effectiveStatus === "APPROVED") {
            for (const ai of latest.approvalItems) {
              potensiItems.push({ monthlyDelta: ai.monthlyDelta });
              approvedItems.push({ monthlyDelta: ai.monthlyDelta });
              if (ai.executionStatus === "VERIFIED") {
                verifiedItems.push({ monthlyDelta: ai.monthlyDelta });
              }
            }
          }
        }
      } else {
        // RECOMMEND-only run without proposals yet: active READY non-expired non-noop recs
        for (const rec of latestRecByListing.values()) {
          const notExpired = rec.expiresAt === null || rec.expiresAt.getTime() > now.getTime();
          if (rec.status === "READY" && notExpired) {
            potensiItems.push({ monthlyDelta: rec.monthlyDelta });
          }
        }
      }
    } else {
      // Workspace-level Beranda summary in active resetEpoch without double-counting superseded versions
      const groups = new Map<string, Array<(typeof data.proposalVersions)[number]>>();
      for (const pv of data.proposalVersions) {
        const list = groups.get(pv.proposalGroupId) ?? [];
        list.push(pv);
        groups.set(pv.proposalGroupId, list);
      }

      for (const versions of groups.values()) {
        versions.sort((a, b) => a.version - b.version);
        const first = versions[0]!;
        const latest = versions[versions.length - 1]!;
        const effectiveStatus = resolveEffectiveProposalStatus(
          latest.status,
          latest.expiresAt,
          now,
        );

        if (effectiveStatus === "PENDING") {
          for (const item of first.items) {
            potensiAwalItems.push({ monthlyDelta: item.monthlyDelta });
          }
          for (const item of latest.items) {
            potensiItems.push({ monthlyDelta: item.monthlyDelta });
          }
        } else if (effectiveStatus === "APPROVED") {
          for (const item of first.items) {
            potensiAwalItems.push({ monthlyDelta: item.monthlyDelta });
          }
          for (const ai of latest.approvalItems) {
            potensiItems.push({ monthlyDelta: ai.monthlyDelta });
            approvedItems.push({ monthlyDelta: ai.monthlyDelta });
            if (ai.executionStatus === "VERIFIED") {
              verifiedItems.push({ monthlyDelta: ai.monthlyDelta });
            }
          }
        }
      }
    }

    const potensiAwalAgg = sumNullableMonthlyDeltas(potensiAwalItems);
    const potensiAgg = sumNullableMonthlyDeltas(potensiItems);
    const disetujuiAgg = sumNullableMonthlyDeltas(approvedItems);
    const terbuktiAgg = sumNullableMonthlyDeltas(verifiedItems);

    const excludedWithoutValidVolumeCount = Math.max(
      potensiAwalAgg.excludedWithoutValidVolumeCount,
      potensiAgg.excludedWithoutValidVolumeCount,
    );

    return {
      runId,
      currencyCode: "IDR",
      period: "MONTH",
      potensiAwal: potensiAwalAgg.sum,
      potensi: potensiAgg.sum,
      disetujui: disetujuiAgg.sum,
      terbukti: terbuktiAgg.sum,
      pendingProposalCount: data.counters.pendingProposalCount,
      incompleteCostCount: data.counters.incompleteCostCount,
      lowMarginListingCount: data.counters.lowMarginListingCount,
      excludedWithoutValidVolumeCount,
      isSensitivitySimulation: true,
      disclaimer: RISK_SENSITIVITY_DISCLAIMER,
      asOf: now.toISOString(),
      freshness: data.counters.freshness,
    };
  }
}
