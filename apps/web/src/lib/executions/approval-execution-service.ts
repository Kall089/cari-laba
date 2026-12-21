import { createHash } from "node:crypto";

import {
  abandonExecutionRequestSchema,
  abandonExecutionResponseDtoSchema,
  AppError,
  approveProposalRequestSchema,
  approveProposalResponseDtoSchema,
  assertOwnerRole,
  assertWorkspaceActiveForMutation,
  EXECUTION_ABANDON_IDEMPOTENCY_OPERATION,
  EXECUTION_RETRY_IDEMPOTENCY_OPERATION,
  PROPOSAL_APPROVE_IDEMPOTENCY_OPERATION,
  retryExecutionRequestSchema,
  retryExecutionResponseDtoSchema,
  type AbandonExecutionRequest,
  type AbandonExecutionResponseDto,
  type ActorContext,
  type ApprovalExecutionPersistencePort,
  type ApproveProposalRequest,
  type ApproveProposalResponseDto,
  type ProposalPersistencePort,
  type RetryExecutionRequest,
  type RetryExecutionResponseDto,
  type UnitOfWork,
} from "@carilaba/domain";

import { logSecurityEvent } from "@/lib/security/logger";

export interface ApprovalExecutionServiceDependencies {
  readonly approvalExecutionRepo: ApprovalExecutionPersistencePort;
  readonly proposalRepo: Pick<ProposalPersistencePort, "expireProposalIfPastDeadline">;
  readonly unitOfWork: UnitOfWork;
  readonly now?: () => Date;
}

export interface ApprovalExecutionMutationOptions {
  readonly correlationId: string;
  readonly idempotencyKey?: string | null;
}

function hashCanonical(payload: unknown): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

function computeSelectedItemsHash(selectedListingIds: readonly string[]): string {
  const sorted = [...selectedListingIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return hashCanonical({ selectedListingIds: sorted });
}

/**
 * CORE-10 Approval, Atomic Outbox Handoff, Retry & Abandon Application Service
 * (`ADR-007`, `ADR-011`, `DG-CORE-10-A..B`).
 *
 * Guarantees:
 * - Zero outbound marketplace HTTP calls and zero Redis calls (`R01`).
 * - Owner RBAC, active workspace mutation guard, tenant & resetEpoch isolation on all calls.
 * - Commit-before-throw lazy expiry for expired PENDING proposals and past-`executeBy` FAILED retries.
 */
export class ApprovalExecutionService {
  private readonly approvalExecutionRepo: ApprovalExecutionPersistencePort;
  private readonly proposalRepo: Pick<ProposalPersistencePort, "expireProposalIfPastDeadline">;
  private readonly unitOfWork: UnitOfWork;
  private readonly now: () => Date;

  constructor(deps: ApprovalExecutionServiceDependencies) {
    this.approvalExecutionRepo = deps.approvalExecutionRepo;
    this.proposalRepo = deps.proposalRepo;
    this.unitOfWork = deps.unitOfWork;
    this.now = deps.now ?? (() => new Date());
  }

  public async approveProposal(
    actor: ActorContext,
    proposalId: string,
    rawBody: ApproveProposalRequest,
    options: ApprovalExecutionMutationOptions,
  ): Promise<ApproveProposalResponseDto> {
    assertOwnerRole(actor);
    assertWorkspaceActiveForMutation(actor);

    const body = approveProposalRequestSchema.parse(rawBody);
    const sortedListingIds = [...body.selectedListingIds].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    const selectedItemsHash = computeSelectedItemsHash(sortedListingIds);
    const idempotencyKey = options.idempotencyKey ?? null;
    const requestHash = idempotencyKey
      ? hashCanonical({
          operation: PROPOSAL_APPROVE_IDEMPOTENCY_OPERATION,
          proposalId,
          version: body.version,
          selectedListingIds: sortedListingIds,
        })
      : null;

    if (idempotencyKey && requestHash) {
      const existing = await this.approvalExecutionRepo.findIdempotencyRecord(
        actor.workspaceId,
        PROPOSAL_APPROVE_IDEMPOTENCY_OPERATION,
        idempotencyKey,
        approveProposalResponseDtoSchema,
      );
      if (existing) {
        if (existing.requestHash !== requestHash) {
          throw new AppError({
            code: "IDEMPOTENCY_CONFLICT",
            message: "Idempotency-Key telah digunakan untuk permintaan persetujuan yang berbeda.",
          });
        }
        if (existing.status === "COMPLETED" && existing.responseSnapshot) {
          return existing.responseSnapshot;
        }
      }
    }

    const now = this.now();

    // Commit lazy expiry + release PENDING_PROPOSAL reservations BEFORE throwing 410 EXPIRED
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
        message: "Masa berlaku usulan telah habis. Buat rekomendasi dan usulan baru.",
      });
    }

    const result = await this.unitOfWork.runInTransaction((tx) =>
      this.approvalExecutionRepo.approveProposal(
        {
          workspaceId: actor.workspaceId,
          actorId: actor.userId,
          expectedResetEpoch: actor.resetEpoch,
          proposalId,
          version: body.version,
          selectedListingIds: body.selectedListingIds,
          selectedItemsHash,
          correlationId: options.correlationId,
          idempotencyKey,
          requestHash,
          now,
        },
        tx,
      ),
    );

    logSecurityEvent({
      event: "PROPOSAL_APPROVED",
      requestId: options.correlationId,
      workspaceId: actor.workspaceId,
      userId: actor.userId,
      metadata: {
        proposalId: result.proposalId,
        version: result.version,
        selectedCount: result.selectedListingIds.length,
        executionCount: result.executions.length,
      },
    });

    return result;
  }

  public async retryExecution(
    actor: ActorContext,
    executionId: string,
    rawBody: RetryExecutionRequest,
    options: ApprovalExecutionMutationOptions,
  ): Promise<RetryExecutionResponseDto> {
    assertOwnerRole(actor);
    assertWorkspaceActiveForMutation(actor);

    const body = retryExecutionRequestSchema.parse(rawBody);
    const idempotencyKey = options.idempotencyKey ?? null;
    const requestHash = idempotencyKey
      ? hashCanonical({
          operation: EXECUTION_RETRY_IDEMPOTENCY_OPERATION,
          executionId,
          expectedAttempts: body.expectedAttempts,
        })
      : null;

    if (idempotencyKey && requestHash) {
      const existing = await this.approvalExecutionRepo.findIdempotencyRecord(
        actor.workspaceId,
        EXECUTION_RETRY_IDEMPOTENCY_OPERATION,
        idempotencyKey,
        retryExecutionResponseDtoSchema,
      );
      if (existing) {
        if (existing.requestHash !== requestHash) {
          throw new AppError({
            code: "IDEMPOTENCY_CONFLICT",
            message: "Idempotency-Key telah digunakan untuk permintaan retry yang berbeda.",
          });
        }
        if (existing.status === "COMPLETED" && existing.responseSnapshot) {
          return existing.responseSnapshot;
        }
      }
    }

    const now = this.now();

    // Commit-before-throw deadline expiry if FAILED retryable execution has passed executeBy
    const deadlineCheck = await this.approvalExecutionRepo.expireRetryableExecutionIfPastDeadline(
      actor.workspaceId,
      executionId,
      actor.userId,
      actor.resetEpoch,
      options.correlationId,
      now,
    );
    if (!deadlineCheck.found) {
      throw new AppError({
        code: "NOT_FOUND",
        message: "Eksekusi tidak ditemukan pada workspace ini.",
      });
    }
    if (deadlineCheck.expiredDeadline) {
      throw new AppError({
        code: "EXPIRED",
        message: "Batas waktu pelaksanaan (executeBy) telah terlewati. Buat usulan baru.",
      });
    }

    const result = await this.unitOfWork.runInTransaction((tx) =>
      this.approvalExecutionRepo.retryExecution(
        {
          workspaceId: actor.workspaceId,
          actorId: actor.userId,
          expectedResetEpoch: actor.resetEpoch,
          executionId,
          expectedAttempts: body.expectedAttempts,
          correlationId: options.correlationId,
          idempotencyKey,
          requestHash,
          now,
        },
        tx,
      ),
    );

    logSecurityEvent({
      event: "EXECUTION_RETRY_QUEUED",
      requestId: options.correlationId,
      workspaceId: actor.workspaceId,
      userId: actor.userId,
      metadata: {
        executionId: result.executionId,
        attempts: result.attempts,
      },
    });

    return result;
  }

  public async abandonExecution(
    actor: ActorContext,
    executionId: string,
    rawBody: AbandonExecutionRequest,
    options: ApprovalExecutionMutationOptions,
  ): Promise<AbandonExecutionResponseDto> {
    assertOwnerRole(actor);
    assertWorkspaceActiveForMutation(actor);

    const body = abandonExecutionRequestSchema.parse(rawBody);
    const idempotencyKey = options.idempotencyKey ?? null;
    const requestHash = idempotencyKey
      ? hashCanonical({
          operation: EXECUTION_ABANDON_IDEMPOTENCY_OPERATION,
          executionId,
          expectedAttempts: body.expectedAttempts,
        })
      : null;

    if (idempotencyKey && requestHash) {
      const existing = await this.approvalExecutionRepo.findIdempotencyRecord(
        actor.workspaceId,
        EXECUTION_ABANDON_IDEMPOTENCY_OPERATION,
        idempotencyKey,
        abandonExecutionResponseDtoSchema,
      );
      if (existing) {
        if (existing.requestHash !== requestHash) {
          throw new AppError({
            code: "IDEMPOTENCY_CONFLICT",
            message: "Idempotency-Key telah digunakan untuk permintaan abandon yang berbeda.",
          });
        }
        if (existing.status === "COMPLETED" && existing.responseSnapshot) {
          return existing.responseSnapshot;
        }
      }
    }

    const now = this.now();
    const result = await this.unitOfWork.runInTransaction((tx) =>
      this.approvalExecutionRepo.abandonExecution(
        {
          workspaceId: actor.workspaceId,
          actorId: actor.userId,
          expectedResetEpoch: actor.resetEpoch,
          executionId,
          expectedAttempts: body.expectedAttempts,
          correlationId: options.correlationId,
          idempotencyKey,
          requestHash,
          now,
        },
        tx,
      ),
    );

    logSecurityEvent({
      event: "EXECUTION_RETRY_ABANDONED",
      requestId: options.correlationId,
      workspaceId: actor.workspaceId,
      userId: actor.userId,
      metadata: {
        executionId: result.executionId,
      },
    });

    return result;
  }
}
