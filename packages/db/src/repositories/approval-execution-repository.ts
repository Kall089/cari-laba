import { randomUUID } from "node:crypto";

import { Prisma, type PrismaClient } from "@prisma/client";
import {
  abandonExecutionResponseDtoSchema,
  AppError,
  APPROVAL_EXECUTION_IDEMPOTENCY_TTL_MS,
  approveProposalResponseDtoSchema,
  assertApprovedPriceGuardrailsOnSnapshot,
  assertExecutionAbandonEligible,
  assertExecutionRetryEligible,
  assertProposalItemsSnapshotsCurrent,
  EXECUTION_ABANDON_IDEMPOTENCY_OPERATION,
  EXECUTION_DEADLINE_TTL_MS,
  EXECUTION_RETRY_IDEMPOTENCY_OPERATION,
  isAppError,
  OUTBOX_EVENT_TYPE_PRICE_EXECUTION,
  priceExecutionOutboxPayloadSchema,
  PROPOSAL_APPROVE_IDEMPOTENCY_OPERATION,
  providerCapabilitySchema,
  retryExecutionResponseDtoSchema,
  sumNullableMonthlyDeltas,
  type AbandonExecutionPersistenceInput,
  type AbandonExecutionResponseDto,
  type ApprovalExecutionPersistencePort,
  type ApproveProposalExecutionItemDto,
  type ApproveProposalPersistenceInput,
  type ApproveProposalResponseDto,
  type ExecutionStatus,
  type ProposalStatus,
  type ProviderCapability,
  type RetryExecutionPersistenceInput,
  type RetryExecutionResponseDto,
  type StoredApprovalExecutionIdempotencyHit,
  type TransactionScope,
} from "@carilaba/domain";
import type { z } from "zod";

import { mapPrismaErrorToAppError } from "../errors/prisma-error-mapper";
import {
  DEFAULT_TX_OPTIONS,
  resolvePrismaClient,
  type PrismaClientOrTransaction,
} from "../unit-of-work";
import { toCurrencyCode } from "./catalog-repositories";
import { PrismaProductCostRepository } from "./product-cost-repository";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function toNullableAuditUuid(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }
  return UUID_PATTERN.test(value) ? value : null;
}

function toRecordObject(value: Prisma.JsonValue | unknown): Record<string, unknown> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function parseCapabilities(value: Prisma.JsonValue | unknown): readonly ProviderCapability[] {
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

function sortedUnique(ids: readonly string[]): string[] {
  return Array.from(new Set(ids)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

interface RawWorkspaceFenceRow {
  id: string;
  reset_state: string;
  reset_epoch: bigint | string;
}

interface RawLockedProposalRow {
  id: string;
  workspace_id: string;
  proposal_group_id: string;
  version: number;
  status: ProposalStatus;
  expires_at: Date;
  reset_epoch: bigint | string;
}

interface RawActiveReservationRow {
  id: string;
  listing_id: string;
  holder_type: "PROPOSAL" | "EXECUTION";
  proposal_id: string | null;
  execution_id: string | null;
  reason: string;
}

interface RawLockedExecutionRow {
  id: string;
  workspace_id: string;
  proposal_id: string;
  proposal_item_id: string;
  approval_id: string;
  approval_item_id: string;
  listing_id: string;
  status: ExecutionStatus;
  attempts: number;
  can_retry: boolean;
  execute_by: Date;
  retry_disabled_at: Date | null;
  reset_epoch: bigint | string;
}

/**
 * Tenant-scoped PostgreSQL/Prisma repository for CORE-10 atomic approval + outbox handoff,
 * execution manual retry, and retry abandon (`ADR-007`, `ADR-011`, `DG-2.2`, `DG-2.3`).
 *
 * Guarantees:
 * - Zero outbound HTTP or Redis calls inside PostgreSQL transactions (`R01`).
 * - Deadlock-free deterministic locking order:
 *   `workspaces FOR SHARE` -> `proposals` -> `products` -> `marketplace_connections`
 *   -> `marketplace_listings` -> `executions` -> `listing_reservations` `FOR UPDATE`.
 */
export class PrismaApprovalExecutionRepository implements ApprovalExecutionPersistencePort {
  private readonly prisma: PrismaClient;
  private readonly productCostRepo: PrismaProductCostRepository;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
    this.productCostRepo = new PrismaProductCostRepository(prisma);
  }

  private async lockAndVerifyActiveWorkspace(
    client: PrismaClientOrTransaction,
    workspaceId: string,
    expectedResetEpoch: bigint,
  ): Promise<void> {
    const rows = await client.$queryRaw<RawWorkspaceFenceRow[]>(Prisma.sql`
      SELECT id, reset_state::text AS reset_state, reset_epoch
      FROM workspaces
      WHERE id = ${workspaceId}::uuid
      FOR SHARE
    `);

    const ws = rows[0];
    if (!ws) {
      throw new AppError({
        code: "NOT_FOUND",
        message: "Workspace tidak ditemukan.",
      });
    }

    if (ws.reset_state === "RESET_FAILED") {
      throw new AppError({
        code: "RESET_FAILED",
        message:
          "Workspace berada dalam status RESET_FAILED. Selesaikan pemulihan reset terlebih dahulu.",
      });
    }

    if (ws.reset_state !== "ACTIVE") {
      throw new AppError({
        code: "RESET_BUSY",
        message: "Workspace sedang dalam proses reset. Mutasi bisnis sementara diblokir.",
      });
    }

    if (BigInt(ws.reset_epoch) !== expectedResetEpoch) {
      throw new AppError({
        code: "RESET_EPOCH_MISMATCH",
        message: "Sesi data workspace telah diperbarui oleh reset. Muat ulang data terbaru.",
      });
    }
  }

  private async appendAuditLog(
    client: PrismaClientOrTransaction,
    input: {
      readonly workspaceId: string;
      readonly actorType: "USER" | "SYSTEM";
      readonly actorId: string | null;
      readonly event: string;
      readonly entityType: string;
      readonly entityId: string;
      readonly proposalId: string | null;
      readonly executionId: string | null;
      readonly version: number | null;
      readonly correlationId: string;
      readonly resetEpoch: bigint;
      readonly payloadRedacted: Record<string, unknown>;
    },
  ): Promise<void> {
    await client.auditLog.create({
      data: {
        workspaceId: input.workspaceId,
        actorType: input.actorType,
        actorId: input.actorId,
        event: input.event,
        entityType: input.entityType,
        entityId: input.entityId,
        proposalId: input.proposalId,
        executionId: input.executionId,
        version: input.version,
        correlationId: toNullableAuditUuid(input.correlationId),
        resetEpoch: input.resetEpoch,
        payloadRedacted: input.payloadRedacted as Prisma.InputJsonValue,
      },
    });
  }

  public async findIdempotencyRecord<TResponse>(
    workspaceId: string,
    operation: string,
    idempotencyKey: string,
    schema: z.ZodType<TResponse>,
    tx?: TransactionScope,
  ): Promise<StoredApprovalExecutionIdempotencyHit<TResponse> | null> {
    const client = resolvePrismaClient(this.prisma, tx);
    try {
      const row = await client.idempotencyRecord.findUnique({
        where: {
          workspaceId_operation_idempotencyKey: {
            workspaceId,
            operation,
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

      const parsed = schema.safeParse(row.responseSnapshot);
      const normalizedStatus: StoredApprovalExecutionIdempotencyHit<TResponse>["status"] =
        row.status === "COMPLETED"
          ? "COMPLETED"
          : row.status === "IN_PROGRESS"
            ? "IN_PROGRESS"
            : "FAILED";

      return {
        requestHash: row.requestHash,
        status: normalizedStatus,
        responseSnapshot: parsed.success ? parsed.data : null,
      };
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }

  private async saveIdempotencyRecord(
    client: PrismaClientOrTransaction,
    input: {
      readonly workspaceId: string;
      readonly actorId: string;
      readonly operation: string;
      readonly idempotencyKey: string;
      readonly requestHash: string;
      readonly resourceType: string;
      readonly resourceId: string;
      readonly responseSnapshot: unknown;
      readonly completedAt: Date;
    },
  ): Promise<void> {
    try {
      await client.idempotencyRecord.create({
        data: {
          workspaceId: input.workspaceId,
          actorId: input.actorId,
          operation: input.operation,
          idempotencyKey: input.idempotencyKey,
          requestHash: input.requestHash,
          status: "COMPLETED",
          resourceType: input.resourceType,
          resourceId: input.resourceId,
          responseSnapshot: input.responseSnapshot as Prisma.InputJsonValue,
          createdAt: input.completedAt,
          expiresAt: new Date(input.completedAt.getTime() + APPROVAL_EXECUTION_IDEMPOTENCY_TTL_MS),
          completedAt: input.completedAt,
        },
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw new AppError({
          code: "IDEMPOTENCY_CONFLICT",
          message: "Idempotency-Key telah digunakan oleh permintaan lain secara bersamaan.",
        });
      }
      throw error;
    }
  }

  public async approveProposal(
    input: ApproveProposalPersistenceInput,
    tx: TransactionScope,
  ): Promise<ApproveProposalResponseDto> {
    const client = resolvePrismaClient(this.prisma, tx);

    try {
      await this.lockAndVerifyActiveWorkspace(client, input.workspaceId, input.expectedResetEpoch);

      // Lock proposal header first (canonical lock hierarchy root)
      const proposalRows = await client.$queryRaw<RawLockedProposalRow[]>(Prisma.sql`
        SELECT
          id,
          workspace_id,
          proposal_group_id,
          version,
          status,
          expires_at,
          reset_epoch
        FROM proposals
        WHERE workspace_id = ${input.workspaceId}::uuid
          AND id = ${input.proposalId}::uuid
        FOR UPDATE
      `);

      const proposal = proposalRows[0];
      if (!proposal) {
        throw new AppError({
          code: "NOT_FOUND",
          message: "Usulan tidak ditemukan pada workspace ini.",
        });
      }

      // Post-lock idempotency replay check (`Idempotency-Key`)
      if (input.idempotencyKey && input.requestHash) {
        const existingIdem = await this.findIdempotencyRecord(
          input.workspaceId,
          PROPOSAL_APPROVE_IDEMPOTENCY_OPERATION,
          input.idempotencyKey,
          approveProposalResponseDtoSchema,
          tx,
        );
        if (existingIdem) {
          if (existingIdem.requestHash !== input.requestHash) {
            throw new AppError({
              code: "IDEMPOTENCY_CONFLICT",
              message: "Idempotency-Key telah digunakan untuk permintaan persetujuan yang berbeda.",
            });
          }
          if (existingIdem.status === "COMPLETED" && existingIdem.responseSnapshot) {
            return existingIdem.responseSnapshot;
          }
        }
      }

      if (BigInt(proposal.reset_epoch) !== input.expectedResetEpoch) {
        throw new AppError({
          code: "RESET_EPOCH_MISMATCH",
          message: "Usulan berasal dari sesi data sebelum reset dan tidak dapat disetujui.",
        });
      }

      // R04 idempotent double-click replay when already APPROVED on exact same version & selected scope
      if (proposal.status === "APPROVED" && proposal.version === input.version) {
        const existingApproval = await client.approval.findUnique({
          where: {
            workspaceId_proposalId: {
              workspaceId: input.workspaceId,
              proposalId: proposal.id,
            },
          },
          include: {
            items: {
              orderBy: [{ createdAt: "asc" }, { id: "asc" }],
              include: {
                proposalItem: {
                  include: {
                    recommendation: {
                      select: { monthlyDelta: true },
                    },
                  },
                },
                execution: {
                  select: { id: true, listingId: true, status: true },
                },
              },
            },
          },
        });

        if (existingApproval && existingApproval.selectedItemsHash === input.selectedItemsHash) {
          const executions: ApproveProposalExecutionItemDto[] = existingApproval.items
            .filter((item) => item.execution !== null)
            .map((item) => ({
              executionId: item.execution!.id,
              listingId: item.execution!.listingId,
              status: item.execution!.status,
            }));

          const deltaAgg = sumNullableMonthlyDeltas(
            existingApproval.items.map((item) => ({
              monthlyDelta: item.proposalItem.recommendation.monthlyDelta,
            })),
          );

          const replayedResponse: ApproveProposalResponseDto = {
            proposalId: proposal.id,
            version: proposal.version,
            status: "APPROVED",
            selectedListingIds: existingApproval.items.map((item) => item.listingId),
            executions,
            summary: {
              approvedMonthlyDelta: deltaAgg.sum,
              currencyCode: "IDR",
            },
          };

          if (input.idempotencyKey && input.requestHash) {
            await this.saveIdempotencyRecord(client, {
              workspaceId: input.workspaceId,
              actorId: input.actorId,
              operation: PROPOSAL_APPROVE_IDEMPOTENCY_OPERATION,
              idempotencyKey: input.idempotencyKey,
              requestHash: input.requestHash,
              resourceType: "Proposal",
              resourceId: proposal.id,
              responseSnapshot: replayedResponse,
              completedAt: input.now,
            });
          }

          return replayedResponse;
        }

        throw new AppError({
          code: "VERSION_CONFLICT",
          message:
            "Usulan ini sudah disetujui dengan cakupan listing berbeda dan tidak dapat diubah.",
        });
      }

      if (proposal.version !== input.version) {
        throw new AppError({
          code: "VERSION_CONFLICT",
          message: "Versi usulan tidak cocok. Muat ulang versi usulan terbaru sebelum menyetujui.",
        });
      }

      if (
        proposal.status === "EXPIRED" ||
        (proposal.status === "PENDING" && proposal.expires_at.getTime() <= input.now.getTime())
      ) {
        throw new AppError({
          code: "EXPIRED",
          message: "Masa berlaku usulan telah habis. Buat rekomendasi dan usulan baru.",
        });
      }

      if (proposal.status !== "PENDING") {
        throw new AppError({
          code: "VERSION_CONFLICT",
          message: "Usulan ini sudah tidak berstatus menunggu persetujuan.",
        });
      }

      // Verify selectedListingIds is a strict non-empty subset of this proposal version's items
      const allProposalItems = await client.proposalItem.findMany({
        where: {
          workspaceId: input.workspaceId,
          proposalId: proposal.id,
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      });

      const proposalItemByListingId = new Map(allProposalItems.map((i) => [i.listingId, i]));
      for (const listingId of input.selectedListingIds) {
        if (!proposalItemByListingId.has(listingId)) {
          throw new AppError({
            code: "VALIDATION_ERROR",
            message: "Salah satu selectedListingId tidak termasuk dalam usulan yang disetujui.",
            details: [{ field: "selectedListingIds", issue: "listing_not_in_proposal" }],
          });
        }
      }

      // Mandatory ADR-007 transactional row locking & snapshot revalidation (products -> connections -> listings)
      const lockedSnapshot =
        await this.productCostRepo.loadLockedProposalSnapshotContextForApproval(
          input.workspaceId,
          proposal.id,
          input.selectedListingIds,
          tx,
        );
      if (!lockedSnapshot) {
        throw new AppError({
          code: "NOT_FOUND",
          message: "Usulan tidak ditemukan pada workspace ini.",
        });
      }

      assertProposalItemsSnapshotsCurrent({
        workspaceId: input.workspaceId,
        proposal: lockedSnapshot.proposal,
        expectedProposalVersion: input.version,
        currentWorkspaceResetEpoch: input.expectedResetEpoch,
        selectedItems: lockedSnapshot.selectedItems,
        now: input.now,
      });

      // Load full selected listings, connections, and recommendations post-lock for capability/quarantine/guardrail checks
      const selectedListingIdSet = new Set(input.selectedListingIds);
      const selectedProposalItems = allProposalItems.filter((item) =>
        selectedListingIdSet.has(item.listingId),
      );
      const unselectedProposalItems = allProposalItems.filter(
        (item) => !selectedListingIdSet.has(item.listingId),
      );

      const selectedRecIds = selectedProposalItems.map((i) => i.recommendationId);
      const selectedListingsIdsSorted = sortedUnique(input.selectedListingIds);
      const allProposalListingIdsSorted = sortedUnique(allProposalItems.map((i) => i.listingId));

      const [selectedListings, selectedRecs] = await Promise.all([
        client.marketplaceListing.findMany({
          where: {
            workspaceId: input.workspaceId,
            id: { in: selectedListingsIdsSorted },
          },
          include: {
            connection: {
              select: { id: true, status: true, capabilities: true },
            },
          },
        }),
        client.priceRecommendation.findMany({
          where: {
            workspaceId: input.workspaceId,
            id: { in: selectedRecIds },
          },
        }),
      ]);

      const listingById = new Map(selectedListings.map((l) => [l.id, l]));
      const recById = new Map(selectedRecs.map((r) => [r.id, r]));
      const snapshotByListingId = new Map(
        lockedSnapshot.selectedItems.map((s) => [s.item.listingId, s]),
      );

      for (const item of selectedProposalItems) {
        const listing = listingById.get(item.listingId);
        const rec = recById.get(item.recommendationId);
        const snap = snapshotByListingId.get(item.listingId);

        if (!listing || !rec || !snap) {
          throw new AppError({
            code: "STALE_DATA",
            message: "Data snapshot usulan tidak lengkap atau sudah berubah.",
          });
        }

        const capabilities = parseCapabilities(listing.connection.capabilities);
        if (!capabilities.includes("UPDATE_PRICE") || !capabilities.includes("GET_PRICE")) {
          throw new AppError({
            code: "CAPABILITY_UNAVAILABLE",
            message:
              "Koneksi marketplace harus mendukung capability UPDATE_PRICE dan GET_PRICE untuk menjalankan persetujuan ini.",
            details: [
              {
                field: "connection.capabilities",
                issue: !capabilities.includes("UPDATE_PRICE")
                  ? "update_price_unsupported"
                  : "get_price_unsupported",
              },
            ],
          });
        }

        if (listing.requiresReconciliation) {
          throw new AppError({
            code: "LISTING_BUSY",
            message:
              "Listing sedang dikarantina menunggu rekonsiliasi eksekusi sebelumnya dan tidak dapat disetujui.",
          });
        }

        assertApprovedPriceGuardrailsOnSnapshot({
          expectedPrice: item.expectedPrice,
          targetPrice: item.targetPrice,
          fixedUnitCost: rec.unitCost,
          effectiveFeeRate: snap.item.effectiveFeeRate,
          currencyCode: toCurrencyCode(listing.currencyCode),
          inputProvenance: toRecordObject(rec.inputProvenance),
        });
      }

      // Lock active listing reservations across ALL proposal items (selected + unselected)
      const activeReservations = await client.$queryRaw<RawActiveReservationRow[]>(Prisma.sql`
        SELECT id, listing_id, holder_type, proposal_id, execution_id, reason::text AS reason
        FROM listing_reservations
        WHERE workspace_id = ${input.workspaceId}::uuid
          AND listing_id IN (${Prisma.join(allProposalListingIdsSorted.map((id) => Prisma.sql`${id}::uuid`))})
          AND released_at IS NULL
        ORDER BY listing_id ASC
        FOR UPDATE
      `);

      for (const res of activeReservations) {
        if (selectedListingIdSet.has(res.listing_id)) {
          if (res.holder_type !== "PROPOSAL" || res.proposal_id !== proposal.id) {
            throw new AppError({
              code: "LISTING_BUSY",
              message:
                "Listing sedang memiliki proses eksekusi atau usulan aktif lain sehingga persetujuan dibatalkan.",
            });
          }
        }
      }

      // Atomic commit: Proposal -> APPROVED, Approval, ApprovalItems, Executions, Outbox, Reservations, Audit
      const approvalId = randomUUID();
      const executeBy = new Date(input.now.getTime() + EXECUTION_DEADLINE_TTL_MS);

      await client.proposal.update({
        where: {
          workspaceId_id: { workspaceId: input.workspaceId, id: proposal.id },
        },
        data: {
          status: "APPROVED",
          updatedAt: input.now,
        },
      });

      await client.approval.create({
        data: {
          id: approvalId,
          workspaceId: input.workspaceId,
          proposalId: proposal.id,
          proposalVersion: proposal.version,
          actorId: input.actorId,
          decision: "APPROVED",
          selectedItemsHash: input.selectedItemsHash,
          decidedAt: input.now,
          idempotencyKey: input.idempotencyKey,
          createdAt: input.now,
        },
      });

      const executionDtos: ApproveProposalExecutionItemDto[] = [];
      const outboxEventIds: string[] = [];

      for (const item of selectedProposalItems) {
        const approvalItemId = randomUUID();
        const executionId = randomUUID();
        const eventId = randomUUID();

        await client.approvalItem.create({
          data: {
            id: approvalItemId,
            workspaceId: input.workspaceId,
            approvalId,
            proposalId: proposal.id,
            proposalItemId: item.id,
            listingId: item.listingId,
            createdAt: input.now,
          },
        });

        await client.execution.create({
          data: {
            id: executionId,
            workspaceId: input.workspaceId,
            proposalId: proposal.id,
            proposalItemId: item.id,
            approvalId,
            approvalItemId,
            listingId: item.listingId,
            status: "QUEUED",
            attempts: 0,
            canRetry: false,
            executeBy,
            expectedPrice: item.expectedPrice,
            targetPrice: item.targetPrice,
            resetEpoch: input.expectedResetEpoch,
            createdAt: input.now,
            updatedAt: input.now,
          },
        });

        const outboxPayload = priceExecutionOutboxPayloadSchema.parse({
          eventId,
          executionId,
          correlationId: input.correlationId,
        });

        await client.outboxEvent.create({
          data: {
            eventId,
            workspaceId: input.workspaceId,
            executionId,
            type: OUTBOX_EVENT_TYPE_PRICE_EXECUTION,
            payload: outboxPayload as Prisma.InputJsonValue,
            status: "PENDING",
            attempts: 0,
            nextAttemptAt: input.now,
            createdAt: input.now,
          },
        });

        // In-place handoff of selected listing's active PROPOSAL reservation -> EXECUTION_ACTIVE (`DG-2.3`)
        const updatedRes = await client.listingReservation.updateMany({
          where: {
            workspaceId: input.workspaceId,
            listingId: item.listingId,
            holderType: "PROPOSAL",
            proposalId: proposal.id,
            releasedAt: null,
          },
          data: {
            holderType: "EXECUTION",
            executionId,
            reason: "EXECUTION_ACTIVE",
          },
        });

        if (updatedRes.count === 0) {
          await client.listingReservation.create({
            data: {
              workspaceId: input.workspaceId,
              listingId: item.listingId,
              holderType: "EXECUTION",
              proposalId: proposal.id,
              proposalItemId: item.id,
              executionId,
              reason: "EXECUTION_ACTIVE",
              resetEpoch: input.expectedResetEpoch,
              acquiredAt: input.now,
            },
          });
        }

        executionDtos.push({
          executionId,
          listingId: item.listingId,
          status: "QUEUED",
        });
        outboxEventIds.push(eventId);
      }

      // Release active PROPOSAL reservations on unselected items (`NOT_SELECTED`)
      if (unselectedProposalItems.length > 0) {
        await client.listingReservation.updateMany({
          where: {
            workspaceId: input.workspaceId,
            holderType: "PROPOSAL",
            proposalId: proposal.id,
            listingId: { in: unselectedProposalItems.map((i) => i.listingId) },
            releasedAt: null,
          },
          data: {
            releasedAt: input.now,
            releaseReason: "NOT_SELECTED",
          },
        });
      }

      const deltaAgg = sumNullableMonthlyDeltas(
        selectedProposalItems.map((item) => ({
          monthlyDelta: recById.get(item.recommendationId)?.monthlyDelta ?? null,
        })),
      );

      const response: ApproveProposalResponseDto = {
        proposalId: proposal.id,
        version: proposal.version,
        status: "APPROVED",
        selectedListingIds: selectedProposalItems.map((i) => i.listingId),
        executions: executionDtos,
        summary: {
          approvedMonthlyDelta: deltaAgg.sum,
          currencyCode: "IDR",
        },
      };

      await this.appendAuditLog(client, {
        workspaceId: input.workspaceId,
        actorType: "USER",
        actorId: input.actorId,
        event: "PROPOSAL_APPROVED",
        entityType: "Proposal",
        entityId: proposal.id,
        proposalId: proposal.id,
        executionId: null,
        version: proposal.version,
        correlationId: input.correlationId,
        resetEpoch: input.expectedResetEpoch,
        payloadRedacted: {
          approvalId,
          proposalGroupId: proposal.proposal_group_id,
          selectedListingCount: selectedProposalItems.length,
          unselectedListingCount: unselectedProposalItems.length,
          executionIds: executionDtos.map((e) => e.executionId),
          outboxEventIds,
          executeBy: executeBy.toISOString(),
          externalWritesTriggered: 0,
        },
      });

      if (input.idempotencyKey && input.requestHash) {
        await this.saveIdempotencyRecord(client, {
          workspaceId: input.workspaceId,
          actorId: input.actorId,
          operation: PROPOSAL_APPROVE_IDEMPOTENCY_OPERATION,
          idempotencyKey: input.idempotencyKey,
          requestHash: input.requestHash,
          resourceType: "Proposal",
          resourceId: proposal.id,
          responseSnapshot: response,
          completedAt: input.now,
        });
      }

      return response;
    } catch (error) {
      if (isAppError(error)) {
        throw error;
      }
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async expireRetryableExecutionIfPastDeadline(
    workspaceId: string,
    executionId: string,
    actorId: string,
    expectedResetEpoch: bigint,
    correlationId: string,
    now: Date,
  ): Promise<{ readonly found: boolean; readonly expiredDeadline: boolean }> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.lockAndVerifyActiveWorkspace(tx, workspaceId, expectedResetEpoch);

        const execRows = await tx.$queryRaw<RawLockedExecutionRow[]>(Prisma.sql`
          SELECT
            id,
            workspace_id,
            proposal_id,
            proposal_item_id,
            approval_id,
            approval_item_id,
            listing_id,
            status,
            attempts,
            can_retry,
            execute_by,
            retry_disabled_at,
            reset_epoch
          FROM executions
          WHERE workspace_id = ${workspaceId}::uuid
            AND id = ${executionId}::uuid
          FOR UPDATE
        `);

        const exec = execRows[0];
        if (!exec) {
          return { found: false, expiredDeadline: false };
        }

        if (BigInt(exec.reset_epoch) !== expectedResetEpoch) {
          return { found: true, expiredDeadline: false };
        }

        if (
          exec.status === "FAILED" &&
          exec.can_retry &&
          exec.retry_disabled_at === null &&
          now.getTime() >= exec.execute_by.getTime()
        ) {
          const listing = await tx.marketplaceListing.findUnique({
            where: { workspaceId_id: { workspaceId, id: exec.listing_id } },
            select: { requiresReconciliation: true },
          });

          await tx.execution.update({
            where: { workspaceId_id: { workspaceId, id: exec.id } },
            data: {
              canRetry: false,
              updatedAt: now,
            },
          });

          if (listing && !listing.requiresReconciliation) {
            await tx.listingReservation.updateMany({
              where: {
                workspaceId,
                listingId: exec.listing_id,
                holderType: "EXECUTION",
                executionId: exec.id,
                reason: "FAILED_RETRYABLE",
                releasedAt: null,
              },
              data: {
                releasedAt: now,
                releaseReason: "EXPIRED",
              },
            });
          }

          await this.appendAuditLog(tx, {
            workspaceId,
            actorType: "SYSTEM",
            actorId: null,
            event: "EXECUTION_RETRY_EXPIRED",
            entityType: "Execution",
            entityId: exec.id,
            proposalId: exec.proposal_id,
            executionId: exec.id,
            version: null,
            correlationId,
            resetEpoch: expectedResetEpoch,
            payloadRedacted: {
              triggeredByActorId: actorId,
              attempts: exec.attempts,
              executeBy: exec.execute_by.toISOString(),
              expiredAt: now.toISOString(),
            },
          });

          return { found: true, expiredDeadline: true };
        }

        return { found: true, expiredDeadline: false };
      }, DEFAULT_TX_OPTIONS);
    } catch (error) {
      if (isAppError(error)) {
        throw error;
      }
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async retryExecution(
    input: RetryExecutionPersistenceInput,
    tx: TransactionScope,
  ): Promise<RetryExecutionResponseDto> {
    const client = resolvePrismaClient(this.prisma, tx);

    try {
      await this.lockAndVerifyActiveWorkspace(client, input.workspaceId, input.expectedResetEpoch);

      // Discover parent proposal/listing/connection IDs for canonical deadlock-free lock ordering
      const refRow = await client.execution.findUnique({
        where: {
          workspaceId_id: { workspaceId: input.workspaceId, id: input.executionId },
        },
        select: {
          id: true,
          proposalId: true,
          listingId: true,
          listing: { select: { connectionId: true } },
        },
      });

      if (!refRow) {
        throw new AppError({
          code: "NOT_FOUND",
          message: "Eksekusi tidak ditemukan pada workspace ini.",
        });
      }

      // Canonical lock hierarchy: proposals -> marketplace_connections -> marketplace_listings -> executions -> listing_reservations
      await client.$queryRaw(Prisma.sql`
        SELECT id FROM proposals
        WHERE workspace_id = ${input.workspaceId}::uuid AND id = ${refRow.proposalId}::uuid
        FOR UPDATE
      `);
      await client.$queryRaw(Prisma.sql`
        SELECT id FROM marketplace_connections
        WHERE workspace_id = ${input.workspaceId}::uuid AND id = ${refRow.listing.connectionId}::uuid
        FOR UPDATE
      `);
      await client.$queryRaw(Prisma.sql`
        SELECT id FROM marketplace_listings
        WHERE workspace_id = ${input.workspaceId}::uuid AND id = ${refRow.listingId}::uuid
        FOR UPDATE
      `);

      const execRows = await client.$queryRaw<RawLockedExecutionRow[]>(Prisma.sql`
        SELECT
          id,
          workspace_id,
          proposal_id,
          proposal_item_id,
          approval_id,
          approval_item_id,
          listing_id,
          status,
          attempts,
          can_retry,
          execute_by,
          retry_disabled_at,
          reset_epoch
        FROM executions
        WHERE workspace_id = ${input.workspaceId}::uuid
          AND id = ${input.executionId}::uuid
        FOR UPDATE
      `);

      const exec = execRows[0];
      if (!exec) {
        throw new AppError({
          code: "NOT_FOUND",
          message: "Eksekusi tidak ditemukan pada workspace ini.",
        });
      }

      // Post-lock idempotency replay check
      if (input.idempotencyKey && input.requestHash) {
        const existingIdem = await this.findIdempotencyRecord(
          input.workspaceId,
          EXECUTION_RETRY_IDEMPOTENCY_OPERATION,
          input.idempotencyKey,
          retryExecutionResponseDtoSchema,
          tx,
        );
        if (existingIdem) {
          if (existingIdem.requestHash !== input.requestHash) {
            throw new AppError({
              code: "IDEMPOTENCY_CONFLICT",
              message: "Idempotency-Key telah digunakan untuk permintaan retry yang berbeda.",
            });
          }
          if (existingIdem.status === "COMPLETED" && existingIdem.responseSnapshot) {
            return existingIdem.responseSnapshot;
          }
        }
      }

      if (BigInt(exec.reset_epoch) !== input.expectedResetEpoch) {
        throw new AppError({
          code: "RESET_EPOCH_MISMATCH",
          message: "Eksekusi berasal dari sesi data sebelum reset dan tidak dapat dicoba ulang.",
        });
      }

      assertExecutionRetryEligible({
        status: exec.status,
        attempts: exec.attempts,
        expectedAttempts: input.expectedAttempts,
        canRetry: exec.can_retry,
        retryDisabledAt: exec.retry_disabled_at,
        executeBy: exec.execute_by,
        now: input.now,
      });

      const [proposal, approvalItem, listing] = await Promise.all([
        client.proposal.findUnique({
          where: { workspaceId_id: { workspaceId: input.workspaceId, id: exec.proposal_id } },
          select: { status: true, version: true },
        }),
        client.approvalItem.findUnique({
          where: {
            workspaceId_id: { workspaceId: input.workspaceId, id: exec.approval_item_id },
          },
          select: { id: true, listingId: true },
        }),
        client.marketplaceListing.findUnique({
          where: { workspaceId_id: { workspaceId: input.workspaceId, id: exec.listing_id } },
          include: {
            product: { select: { status: true } },
            connection: { select: { status: true, capabilities: true } },
          },
        }),
      ]);

      if (
        !proposal ||
        proposal.status !== "APPROVED" ||
        !approvalItem ||
        approvalItem.listingId !== exec.listing_id
      ) {
        throw new AppError({
          code: "VERSION_CONFLICT",
          message: "Persetujuan induk untuk eksekusi ini tidak lagi valid.",
        });
      }

      if (!listing || listing.status !== "ACTIVE" || listing.product.status !== "ACTIVE") {
        throw new AppError({
          code: "STALE_DATA",
          message: "Produk atau listing terkait eksekusi tidak lagi aktif.",
        });
      }

      if (listing.requiresReconciliation) {
        throw new AppError({
          code: "LISTING_BUSY",
          message: "Listing sedang dikarantina menunggu rekonsiliasi sehingga retry ditolak.",
        });
      }

      const retryCapabilities = parseCapabilities(listing.connection.capabilities);
      if (
        listing.connection.status !== "CONNECTED" ||
        !retryCapabilities.includes("UPDATE_PRICE") ||
        !retryCapabilities.includes("GET_PRICE")
      ) {
        throw new AppError({
          code: "CAPABILITY_UNAVAILABLE",
          message:
            "Koneksi marketplace tidak aktif atau tidak mendukung UPDATE_PRICE dan GET_PRICE.",
        });
      }

      // Lock & claim/update active listing reservation
      const activeReservations = await client.$queryRaw<RawActiveReservationRow[]>(Prisma.sql`
        SELECT id, listing_id, holder_type, proposal_id, execution_id, reason::text AS reason
        FROM listing_reservations
        WHERE workspace_id = ${input.workspaceId}::uuid
          AND listing_id = ${exec.listing_id}::uuid
          AND released_at IS NULL
        ORDER BY listing_id ASC
        FOR UPDATE
      `);

      const currentRes = activeReservations[0];
      if (currentRes) {
        if (
          currentRes.holder_type !== "EXECUTION" ||
          currentRes.execution_id !== exec.id ||
          currentRes.reason !== "FAILED_RETRYABLE"
        ) {
          throw new AppError({
            code: "LISTING_BUSY",
            message: "Listing sedang direservasi oleh proses lain sehingga retry ditolak.",
          });
        }
        await client.listingReservation.update({
          where: { workspaceId_id: { workspaceId: input.workspaceId, id: currentRes.id } },
          data: { reason: "EXECUTION_ACTIVE" },
        });
      } else {
        await client.listingReservation.create({
          data: {
            workspaceId: input.workspaceId,
            listingId: exec.listing_id,
            holderType: "EXECUTION",
            proposalId: exec.proposal_id,
            proposalItemId: exec.proposal_item_id,
            executionId: exec.id,
            reason: "EXECUTION_ACTIVE",
            resetEpoch: input.expectedResetEpoch,
            acquiredAt: input.now,
          },
        });
      }

      // Transition FAILED -> QUEUED, preserving `attempts` (incremented by worker on claim per ADR-011)
      await client.execution.update({
        where: { workspaceId_id: { workspaceId: input.workspaceId, id: exec.id } },
        data: {
          status: "QUEUED",
          canRetry: false,
          finishedAt: null,
          updatedAt: input.now,
        },
      });

      const eventId = randomUUID();
      const outboxPayload = priceExecutionOutboxPayloadSchema.parse({
        eventId,
        executionId: exec.id,
        correlationId: input.correlationId,
      });

      await client.outboxEvent.create({
        data: {
          eventId,
          workspaceId: input.workspaceId,
          executionId: exec.id,
          type: OUTBOX_EVENT_TYPE_PRICE_EXECUTION,
          payload: outboxPayload as Prisma.InputJsonValue,
          status: "PENDING",
          attempts: 0,
          nextAttemptAt: input.now,
          createdAt: input.now,
        },
      });

      const response: RetryExecutionResponseDto = {
        executionId: exec.id,
        status: "QUEUED",
        attempts: exec.attempts,
        canRetry: false,
      };

      await this.appendAuditLog(client, {
        workspaceId: input.workspaceId,
        actorType: "USER",
        actorId: input.actorId,
        event: "EXECUTION_RETRY_QUEUED",
        entityType: "Execution",
        entityId: exec.id,
        proposalId: exec.proposal_id,
        executionId: exec.id,
        version: proposal.version,
        correlationId: input.correlationId,
        resetEpoch: input.expectedResetEpoch,
        payloadRedacted: {
          expectedAttempts: input.expectedAttempts,
          outboxEventId: eventId,
          externalWritesTriggered: 0,
        },
      });

      if (input.idempotencyKey && input.requestHash) {
        await this.saveIdempotencyRecord(client, {
          workspaceId: input.workspaceId,
          actorId: input.actorId,
          operation: EXECUTION_RETRY_IDEMPOTENCY_OPERATION,
          idempotencyKey: input.idempotencyKey,
          requestHash: input.requestHash,
          resourceType: "Execution",
          resourceId: exec.id,
          responseSnapshot: response,
          completedAt: input.now,
        });
      }

      return response;
    } catch (error) {
      if (isAppError(error)) {
        throw error;
      }
      throw mapPrismaErrorToAppError(error);
    }
  }

  public async abandonExecution(
    input: AbandonExecutionPersistenceInput,
    tx: TransactionScope,
  ): Promise<AbandonExecutionResponseDto> {
    const client = resolvePrismaClient(this.prisma, tx);

    try {
      await this.lockAndVerifyActiveWorkspace(client, input.workspaceId, input.expectedResetEpoch);

      const refRow = await client.execution.findUnique({
        where: {
          workspaceId_id: { workspaceId: input.workspaceId, id: input.executionId },
        },
        select: {
          id: true,
          proposalId: true,
          listingId: true,
        },
      });

      if (!refRow) {
        throw new AppError({
          code: "NOT_FOUND",
          message: "Eksekusi tidak ditemukan pada workspace ini.",
        });
      }

      // Canonical lock hierarchy: proposals -> marketplace_listings -> executions -> listing_reservations
      await client.$queryRaw(Prisma.sql`
        SELECT id FROM proposals
        WHERE workspace_id = ${input.workspaceId}::uuid AND id = ${refRow.proposalId}::uuid
        FOR UPDATE
      `);
      await client.$queryRaw(Prisma.sql`
        SELECT id FROM marketplace_listings
        WHERE workspace_id = ${input.workspaceId}::uuid AND id = ${refRow.listingId}::uuid
        FOR UPDATE
      `);

      const execRows = await client.$queryRaw<RawLockedExecutionRow[]>(Prisma.sql`
        SELECT
          id,
          workspace_id,
          proposal_id,
          proposal_item_id,
          approval_id,
          approval_item_id,
          listing_id,
          status,
          attempts,
          can_retry,
          execute_by,
          retry_disabled_at,
          reset_epoch
        FROM executions
        WHERE workspace_id = ${input.workspaceId}::uuid
          AND id = ${input.executionId}::uuid
        FOR UPDATE
      `);

      const exec = execRows[0];
      if (!exec) {
        throw new AppError({
          code: "NOT_FOUND",
          message: "Eksekusi tidak ditemukan pada workspace ini.",
        });
      }

      // Post-lock idempotency replay check
      if (input.idempotencyKey && input.requestHash) {
        const existingIdem = await this.findIdempotencyRecord(
          input.workspaceId,
          EXECUTION_ABANDON_IDEMPOTENCY_OPERATION,
          input.idempotencyKey,
          abandonExecutionResponseDtoSchema,
          tx,
        );
        if (existingIdem) {
          if (existingIdem.requestHash !== input.requestHash) {
            throw new AppError({
              code: "IDEMPOTENCY_CONFLICT",
              message: "Idempotency-Key telah digunakan untuk permintaan abandon yang berbeda.",
            });
          }
          if (existingIdem.status === "COMPLETED" && existingIdem.responseSnapshot) {
            return existingIdem.responseSnapshot;
          }
        }
      }

      if (BigInt(exec.reset_epoch) !== input.expectedResetEpoch) {
        throw new AppError({
          code: "RESET_EPOCH_MISMATCH",
          message: "Eksekusi berasal dari sesi data sebelum reset dan tidak dapat di-abandon.",
        });
      }

      assertExecutionAbandonEligible({
        status: exec.status,
        attempts: exec.attempts,
        expectedAttempts: input.expectedAttempts,
        canRetry: exec.can_retry,
        retryDisabledAt: exec.retry_disabled_at,
      });

      const listing = await client.marketplaceListing.findUnique({
        where: { workspaceId_id: { workspaceId: input.workspaceId, id: exec.listing_id } },
        select: { requiresReconciliation: true },
      });

      await client.execution.update({
        where: { workspaceId_id: { workspaceId: input.workspaceId, id: exec.id } },
        data: {
          canRetry: false,
          retryDisabledAt: input.now,
          updatedAt: input.now,
        },
      });

      // Only release FAILED_RETRYABLE reservation when listing is NOT under reconciliation quarantine
      if (listing && !listing.requiresReconciliation) {
        await client.listingReservation.updateMany({
          where: {
            workspaceId: input.workspaceId,
            listingId: exec.listing_id,
            holderType: "EXECUTION",
            executionId: exec.id,
            reason: "FAILED_RETRYABLE",
            releasedAt: null,
          },
          data: {
            releasedAt: input.now,
            releaseReason: "ABANDONED",
          },
        });
      }

      const response: AbandonExecutionResponseDto = {
        executionId: exec.id,
        status: "FAILED",
        canRetry: false,
        retryDisabledAt: input.now.toISOString(),
      };

      await this.appendAuditLog(client, {
        workspaceId: input.workspaceId,
        actorType: "USER",
        actorId: input.actorId,
        event: "EXECUTION_RETRY_ABANDONED",
        entityType: "Execution",
        entityId: exec.id,
        proposalId: exec.proposal_id,
        executionId: exec.id,
        version: null,
        correlationId: input.correlationId,
        resetEpoch: input.expectedResetEpoch,
        payloadRedacted: {
          expectedAttempts: input.expectedAttempts,
          retryDisabledAt: response.retryDisabledAt,
          externalWritesTriggered: 0,
        },
      });

      if (input.idempotencyKey && input.requestHash) {
        await this.saveIdempotencyRecord(client, {
          workspaceId: input.workspaceId,
          actorId: input.actorId,
          operation: EXECUTION_ABANDON_IDEMPOTENCY_OPERATION,
          idempotencyKey: input.idempotencyKey,
          requestHash: input.requestHash,
          resourceType: "Execution",
          resourceId: exec.id,
          responseSnapshot: response,
          completedAt: input.now,
        });
      }

      return response;
    } catch (error) {
      if (isAppError(error)) {
        throw error;
      }
      throw mapPrismaErrorToAppError(error);
    }
  }
}
