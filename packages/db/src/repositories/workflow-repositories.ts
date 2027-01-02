import type { Prisma, PrismaClient } from "@prisma/client";
import {
  isValidAttemptNumber,
  parseDecimalRate,
  verificationEvidenceSchema,
  type ApprovalRecord,
  type ApprovalRepository,
  type ErrorCode,
  type ExecutionAttemptRecord,
  type ExecutionRecord,
  type ExecutionRepository,
  type ListingReservationRecord,
  type ListingReservationRepository,
  type OutboxEventRecord,
  type OutboxRepository,
  type PriceRecommendationRecord,
  type ProposalItemRecord,
  type ProposalRecord,
  type ProposalRepository,
  type RecommendationRepository,
} from "@carilaba/domain";

function toRecordObject(value: Prisma.JsonValue): Readonly<Record<string, unknown>> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function mapRecommendationRow(row: {
  id: string;
  workspaceId: string;
  listingId: string;
  mode: PriceRecommendationRecord["pricingMode"];
  status: PriceRecommendationRecord["status"];
  expectedPrice: bigint;
  targetPrice: bigint;
  feeRate: Prisma.Decimal;
  currentMargin: Prisma.Decimal;
  targetMargin: Prisma.Decimal;
  costVersion: number;
  snapshotVersion: number;
  costCompleteness: PriceRecommendationRecord["costCompleteness"];
  expiresAt: Date | null;
  createdAt: Date;
}): PriceRecommendationRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    listingId: row.listingId,
    pricingMode: row.mode,
    status: row.status,
    expectedPrice: row.expectedPrice,
    targetPrice: row.targetPrice,
    effectiveFeeRate: parseDecimalRate(row.feeRate.toFixed(6), "feeRate"),
    currentMargin: parseDecimalRate(row.currentMargin.toFixed(6), "currentMargin"),
    targetMargin: parseDecimalRate(row.targetMargin.toFixed(6), "targetMargin"),
    costVersion: row.costVersion,
    snapshotVersion: row.snapshotVersion,
    costCompleteness: row.costCompleteness,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
  };
}

function mapProposalRow(row: {
  id: string;
  workspaceId: string;
  proposalGroupId: string;
  version: number;
  status: ProposalRecord["status"];
  resetEpoch: bigint;
  expiresAt: Date;
  createdAt: Date;
  updatedAt: Date;
}): ProposalRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    proposalGroupId: row.proposalGroupId,
    version: row.version,
    status: row.status,
    resetEpoch: row.resetEpoch,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapProposalItemRow(row: {
  id: string;
  workspaceId: string;
  proposalId: string;
  recommendationId: string;
  listingId: string;
  expectedPrice: bigint;
  targetPrice: bigint;
  costVersion: number;
  snapshotVersion: number;
  effectiveFeeRate: Prisma.Decimal;
  createdAt: Date;
}): ProposalItemRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    proposalId: row.proposalId,
    recommendationId: row.recommendationId,
    listingId: row.listingId,
    expectedPrice: row.expectedPrice,
    targetPrice: row.targetPrice,
    costVersion: row.costVersion,
    snapshotVersion: row.snapshotVersion,
    effectiveFeeRate: parseDecimalRate(row.effectiveFeeRate.toFixed(6), "effectiveFeeRate"),
    createdAt: row.createdAt,
  };
}

function mapExecutionRow(row: {
  id: string;
  workspaceId: string;
  proposalId: string;
  proposalItemId: string;
  approvalId: string;
  approvalItemId: string;
  listingId: string;
  status: ExecutionRecord["status"];
  attempts: number;
  canRetry: boolean;
  executeBy: Date;
  leaseToken: string | null;
  leaseUntil: Date | null;
  expectedPrice: bigint;
  targetPrice: bigint;
  readBackPrice: bigint | null;
  readBackAt: Date | null;
  providerRequestId: string | null;
  unknownAt: Date | null;
  verifyBy: Date | null;
  retryDisabledAt: Date | null;
  resetEpoch: bigint;
  lastErrorCode: string | null;
  startedAt: Date | null;
  finishedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}): ExecutionRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    proposalId: row.proposalId,
    proposalItemId: row.proposalItemId,
    approvalId: row.approvalId,
    approvalItemId: row.approvalItemId,
    listingId: row.listingId,
    status: row.status,
    attempts: row.attempts,
    canRetry: row.canRetry,
    executeBy: row.executeBy,
    leaseToken: row.leaseToken,
    leaseUntil: row.leaseUntil,
    expectedPrice: row.expectedPrice,
    targetPrice: row.targetPrice,
    readBackPrice: row.readBackPrice,
    readBackAt: row.readBackAt,
    providerRequestId: row.providerRequestId,
    unknownAt: row.unknownAt,
    verifyBy: row.verifyBy,
    retryDisabledAt: row.retryDisabledAt,
    resetEpoch: row.resetEpoch,
    lastErrorCode: row.lastErrorCode,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function mapAttemptRow(row: {
  id: string;
  workspaceId: string;
  executionId: string;
  attemptNumber: number;
  triggerType: ExecutionAttemptRecord["triggerType"];
  idempotencyKey: string;
  status: ExecutionAttemptRecord["status"];
  expectedPrice: bigint;
  targetPrice: bigint;
  observedPriceBefore: bigint | null;
  observedPriceAfter: bigint | null;
  providerRequestId: string | null;
  providerHttpStatus: number | null;
  errorCode: string | null;
  errorMessageSafe: string | null;
  readBackAt: Date | null;
  verificationEvidence: Prisma.JsonValue | null;
  startedAt: Date;
  finishedAt: Date | null;
}): ExecutionAttemptRecord {
  if (!isValidAttemptNumber(row.attemptNumber)) {
    throw new Error(`Invalid persisted attempt_number: ${row.attemptNumber}`);
  }

  let parsedEvidence: ExecutionAttemptRecord["verificationEvidence"] = null;
  if (row.verificationEvidence !== null) {
    const check = verificationEvidenceSchema.safeParse(row.verificationEvidence);
    parsedEvidence = check.success ? check.data : null;
  }

  return {
    id: row.id,
    workspaceId: row.workspaceId,
    executionId: row.executionId,
    attemptNumber: row.attemptNumber,
    triggerType: row.triggerType,
    idempotencyKey: row.idempotencyKey,
    status: row.status,
    expectedPrice: row.expectedPrice,
    targetPrice: row.targetPrice,
    observedPriceBefore: row.observedPriceBefore,
    observedPriceAfter: row.observedPriceAfter,
    providerRequestId: row.providerRequestId,
    providerHttpStatus: row.providerHttpStatus,
    errorCode: (row.errorCode as ErrorCode | null) ?? null,
    errorMessageSafe: row.errorMessageSafe,
    readBackAt: row.readBackAt,
    verificationEvidence: parsedEvidence,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
  };
}

function mapReservationRow(row: {
  id: string;
  workspaceId: string;
  listingId: string;
  holderType: ListingReservationRecord["holderType"];
  proposalId: string | null;
  proposalItemId: string | null;
  executionId: string | null;
  reason: ListingReservationRecord["reason"];
  resetEpoch: bigint;
  acquiredAt: Date;
  releasedAt: Date | null;
  releaseReason: ListingReservationRecord["releaseReason"];
}): ListingReservationRecord {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    listingId: row.listingId,
    holderType: row.holderType,
    proposalId: row.proposalId,
    proposalItemId: row.proposalItemId,
    executionId: row.executionId,
    reason: row.reason,
    resetEpoch: row.resetEpoch,
    acquiredAt: row.acquiredAt,
    releasedAt: row.releasedAt,
    releaseReason: row.releaseReason,
  };
}

export class PrismaRecommendationRepository implements RecommendationRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  public async findById(
    workspaceId: string,
    recommendationId: string,
  ): Promise<PriceRecommendationRecord | null> {
    const row = await this.prisma.priceRecommendation.findUnique({
      where: {
        workspaceId_id: { workspaceId, id: recommendationId },
      },
    });
    return row ? mapRecommendationRow(row) : null;
  }

  public async findManyByIds(
    workspaceId: string,
    recommendationIds: readonly string[],
  ): Promise<readonly PriceRecommendationRecord[]> {
    if (recommendationIds.length === 0) {
      return [];
    }
    const rows = await this.prisma.priceRecommendation.findMany({
      where: {
        workspaceId,
        id: { in: [...recommendationIds] },
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    return rows.map(mapRecommendationRow);
  }
}

export class PrismaProposalRepository implements ProposalRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  public async findById(workspaceId: string, proposalId: string): Promise<ProposalRecord | null> {
    const row = await this.prisma.proposal.findUnique({
      where: {
        workspaceId_id: { workspaceId, id: proposalId },
      },
    });
    return row ? mapProposalRow(row) : null;
  }

  public async listItems(
    workspaceId: string,
    proposalId: string,
  ): Promise<readonly ProposalItemRecord[]> {
    const rows = await this.prisma.proposalItem.findMany({
      where: { workspaceId, proposalId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    return rows.map(mapProposalItemRow);
  }
}

export class PrismaApprovalRepository implements ApprovalRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  public async findByProposalId(
    workspaceId: string,
    proposalId: string,
  ): Promise<ApprovalRecord | null> {
    const row = await this.prisma.approval.findUnique({
      where: {
        workspaceId_proposalId: { workspaceId, proposalId },
      },
    });
    if (!row) {
      return null;
    }
    return {
      id: row.id,
      workspaceId: row.workspaceId,
      proposalId: row.proposalId,
      proposalVersion: row.proposalVersion,
      actorId: row.actorId,
      decision: row.decision,
      selectedItemsHash: row.selectedItemsHash,
      decidedAt: row.decidedAt,
    };
  }
}

export class PrismaExecutionRepository implements ExecutionRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  public async findById(workspaceId: string, executionId: string): Promise<ExecutionRecord | null> {
    const row = await this.prisma.execution.findUnique({
      where: {
        workspaceId_id: { workspaceId, id: executionId },
      },
    });
    return row ? mapExecutionRow(row) : null;
  }

  public async listByProposal(
    workspaceId: string,
    proposalId: string,
  ): Promise<readonly ExecutionRecord[]> {
    const rows = await this.prisma.execution.findMany({
      where: { workspaceId, proposalId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    return rows.map(mapExecutionRow);
  }

  public async listAttempts(
    workspaceId: string,
    executionId: string,
  ): Promise<readonly ExecutionAttemptRecord[]> {
    const rows = await this.prisma.executionAttempt.findMany({
      where: { workspaceId, executionId },
      orderBy: { attemptNumber: "asc" },
    });
    return rows.map(mapAttemptRow);
  }
}

export class PrismaListingReservationRepository implements ListingReservationRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  public async findActiveByListing(
    workspaceId: string,
    listingId: string,
  ): Promise<ListingReservationRecord | null> {
    const row = await this.prisma.listingReservation.findFirst({
      where: {
        workspaceId,
        listingId,
        releasedAt: null,
      },
    });
    return row ? mapReservationRow(row) : null;
  }

  public async listActiveByListings(
    workspaceId: string,
    listingIds: readonly string[],
  ): Promise<readonly ListingReservationRecord[]> {
    if (listingIds.length === 0) {
      return [];
    }
    const rows = await this.prisma.listingReservation.findMany({
      where: {
        workspaceId,
        listingId: { in: [...listingIds] },
        releasedAt: null,
      },
      orderBy: [{ acquiredAt: "asc" }, { id: "asc" }],
    });
    return rows.map(mapReservationRow);
  }
}

export class PrismaOutboxRepository implements OutboxRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  public async findByEventId(
    workspaceId: string,
    eventId: string,
  ): Promise<OutboxEventRecord | null> {
    const row = await this.prisma.outboxEvent.findUnique({
      where: {
        workspaceId_eventId: { workspaceId, eventId },
      },
    });
    if (!row) {
      return null;
    }
    return {
      eventId: row.eventId,
      workspaceId: row.workspaceId,
      executionId: row.executionId,
      demoResetId: row.demoResetId,
      type: row.type,
      payload: toRecordObject(row.payload),
      status: row.status,
      attempts: row.attempts,
      nextAttemptAt: row.nextAttemptAt,
      claimedAt: row.claimedAt,
      claimToken: row.claimToken,
      publishedAt: row.publishedAt,
      lastErrorCode: row.lastErrorCode,
      createdAt: row.createdAt,
    };
  }
}
