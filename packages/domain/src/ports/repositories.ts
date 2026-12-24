import type { ProductCostRecord } from "../catalog/cost-dto";
import type {
  AgentMode,
  AgentRunStatus,
  ApprovalDecision,
  AuditActorType,
  BudgetEntryType,
  BudgetPeriodStatus,
  ConnectionStatus,
  CostCompleteness,
  DataFreshness,
  ExecutionStatus,
  ListingReservationHolderType,
  ListingReservationReason,
  ListingReservationReleaseReason,
  ListingStatus,
  OutboxStatus,
  PricingMode,
  ProductStatus,
  ProposalStatus,
  ProviderCapability,
  RecommendationStatus,
  SimulatorFailMode,
} from "../enums/domain-enums";
import type { ExecutionAttemptRecord } from "../execution/execution-evidence";
import type { DecimalRate } from "../money/decimal-rate";
import type { CurrencyCode, IdrAmount } from "../money/money-idr";

/**
 * Persistence-independent repository port interfaces for MVP Inti entities.
 *
 * Rules enforced across every port:
 * - Zero ORM/Prisma/Next/Redis/Gemini imports.
 * - Every tenant-scoped read/write requires explicit trusted `workspaceId`.
 * - Monetary amounts use `IdrAmount` (`bigint`), rates use `DecimalRate` (`NUMERIC(9,6)`).
 * - Aligned with accepted ADRs (ADR-001..ADR-006) and approved CORE-02 Decision Gates (DG-2.1..DG-2.4).
 */

export interface CursorPageRequest {
  readonly cursor?: string | null;
  readonly limit: number;
}

export interface CursorPageResult<TItem> {
  readonly items: readonly TItem[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
}

export interface TransactionScope {
  readonly brand: "TransactionScope";
}

export interface UnitOfWork {
  runInTransaction<TResult>(work: (tx: TransactionScope) => Promise<TResult>): Promise<TResult>;
}

export interface MarketplaceConnectionRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly provider: string;
  readonly displayName: string;
  readonly isSimulator: boolean;
  readonly status: ConnectionStatus;
  readonly feeRate: DecimalRate | null;
  readonly capabilities: readonly ProviderCapability[];
  readonly simulatorFailMode: SimulatorFailMode | null;
  readonly lastSyncedAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface MarketplaceConnectionRepository {
  findById(workspaceId: string, connectionId: string): Promise<MarketplaceConnectionRecord | null>;
  listByWorkspace(workspaceId: string): Promise<readonly MarketplaceConnectionRecord[]>;
}

export interface ProductRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly sku: string | null;
  readonly name: string;
  readonly category: string | null;
  readonly unit: string;
  readonly status: ProductStatus;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface ProductListFilter {
  readonly search?: string;
  readonly connectionId?: string;
  readonly completeness?: CostCompleteness;
  readonly status?: ProductStatus;
}

export interface ProductRepository {
  findById(workspaceId: string, productId: string): Promise<ProductRecord | null>;
  list(
    workspaceId: string,
    filter: ProductListFilter,
    page: CursorPageRequest,
  ): Promise<CursorPageResult<ProductRecord>>;
  findLatestCost(workspaceId: string, productId: string): Promise<ProductCostRecord | null>;
}

export interface MarketplaceListingRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly connectionId: string;
  readonly productId: string;
  readonly externalListingId: string;
  readonly externalVariantId: string | null;
  readonly variantLabel: string | null;
  readonly providerSku: string | null;
  readonly title: string | null;
  readonly price: IdrAmount | null;
  readonly currencyCode: CurrencyCode;
  readonly status: ListingStatus;
  readonly version: number;
  readonly freshness: DataFreshness;
  readonly observedAt: Date | null;
  readonly updatedAt: Date;
}

export interface MarketplaceListingRepository {
  findById(workspaceId: string, listingId: string): Promise<MarketplaceListingRecord | null>;
  findManyByIds(
    workspaceId: string,
    listingIds: readonly string[],
  ): Promise<readonly MarketplaceListingRecord[]>;
  listByProduct(
    workspaceId: string,
    productId: string,
  ): Promise<readonly MarketplaceListingRecord[]>;
}

export interface PriceRecommendationRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly listingId: string;
  readonly pricingMode: PricingMode;
  readonly status: RecommendationStatus;
  readonly expectedPrice: IdrAmount;
  readonly targetPrice: IdrAmount;
  readonly effectiveFeeRate: DecimalRate;
  readonly currentMargin: DecimalRate;
  readonly targetMargin: DecimalRate;
  readonly costVersion: number;
  readonly snapshotVersion: number;
  readonly costCompleteness: CostCompleteness;
  readonly expiresAt: Date | null;
  readonly createdAt: Date;
}

export interface RecommendationRepository {
  findById(
    workspaceId: string,
    recommendationId: string,
  ): Promise<PriceRecommendationRecord | null>;
  findManyByIds(
    workspaceId: string,
    recommendationIds: readonly string[],
  ): Promise<readonly PriceRecommendationRecord[]>;
}

export interface ProposalItemRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly proposalId: string;
  readonly recommendationId: string;
  readonly listingId: string;
  readonly expectedPrice: IdrAmount;
  readonly targetPrice: IdrAmount;
  readonly costVersion: number;
  readonly snapshotVersion: number;
  readonly effectiveFeeRate: DecimalRate;
  readonly createdAt: Date;
}

export interface ProposalRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly proposalGroupId: string;
  readonly version: number;
  readonly status: ProposalStatus;
  readonly resetEpoch: bigint;
  readonly expiresAt: Date;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface ProposalRepository {
  findById(workspaceId: string, proposalId: string): Promise<ProposalRecord | null>;
  listItems(workspaceId: string, proposalId: string): Promise<readonly ProposalItemRecord[]>;
}

export interface ApprovalRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly proposalId: string;
  readonly proposalVersion: number;
  readonly actorId: string;
  readonly decision: ApprovalDecision;
  readonly selectedItemsHash: string;
  readonly decidedAt: Date;
}

export interface ApprovalRepository {
  findByProposalId(workspaceId: string, proposalId: string): Promise<ApprovalRecord | null>;
}

export interface ExecutionRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly proposalId: string;
  readonly proposalItemId: string;
  readonly approvalId: string;
  readonly approvalItemId: string;
  readonly listingId: string;
  readonly status: ExecutionStatus;
  readonly attempts: number;
  readonly canRetry: boolean;
  readonly executeBy: Date;
  readonly leaseToken: string | null;
  readonly leaseUntil: Date | null;
  readonly expectedPrice: IdrAmount;
  readonly targetPrice: IdrAmount;
  readonly readBackPrice: IdrAmount | null;
  readonly readBackAt: Date | null;
  readonly providerRequestId: string | null;
  readonly unknownAt: Date | null;
  readonly verifyBy: Date | null;
  readonly retryDisabledAt: Date | null;
  readonly resetEpoch: bigint;
  readonly lastErrorCode: string | null;
  readonly startedAt: Date | null;
  readonly finishedAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface ExecutionRepository {
  findById(workspaceId: string, executionId: string): Promise<ExecutionRecord | null>;
  listByProposal(workspaceId: string, proposalId: string): Promise<readonly ExecutionRecord[]>;
  listAttempts(
    workspaceId: string,
    executionId: string,
  ): Promise<readonly ExecutionAttemptRecord[]>;
}

/**
 * Single authoritative active listing reservation record ratified by DG-2.3 (APPROVED 2026-12-20).
 * At most one row with `releasedAt === null` exists per `(workspaceId, listingId)`.
 */
export interface ListingReservationRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly listingId: string;
  readonly holderType: ListingReservationHolderType;
  readonly proposalId: string | null;
  readonly proposalItemId: string | null;
  readonly executionId: string | null;
  readonly reason: ListingReservationReason;
  readonly resetEpoch: bigint;
  readonly acquiredAt: Date;
  readonly releasedAt: Date | null;
  readonly releaseReason: ListingReservationReleaseReason | null;
}

export interface ListingReservationRepository {
  findActiveByListing(
    workspaceId: string,
    listingId: string,
  ): Promise<ListingReservationRecord | null>;
  listActiveByListings(
    workspaceId: string,
    listingIds: readonly string[],
  ): Promise<readonly ListingReservationRecord[]>;
}

export interface OutboxEventRecord {
  readonly eventId: string;
  readonly workspaceId: string;
  readonly executionId: string | null;
  readonly demoResetId: string | null;
  readonly type: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly status: OutboxStatus;
  readonly attempts: number;
  readonly nextAttemptAt: Date;
  readonly claimedAt: Date | null;
  readonly claimToken: string | null;
  readonly publishedAt: Date | null;
  readonly lastErrorCode: string | null;
  readonly createdAt: Date;
}

export interface OutboxRepository {
  findByEventId(workspaceId: string, eventId: string): Promise<OutboxEventRecord | null>;
}

export interface AuditLogRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly actorType: AuditActorType;
  readonly actorId: string | null;
  readonly event: string;
  readonly entityType: string | null;
  readonly entityId: string | null;
  readonly proposalId: string | null;
  readonly executionId: string | null;
  readonly version: number | null;
  readonly payloadRedacted: Readonly<Record<string, unknown>>;
  readonly correlationId: string | null;
  readonly resetEpoch: bigint | null;
  readonly createdAt: Date;
}

export interface AuditLogRepository {
  append(
    entry: Omit<AuditLogRecord, "id" | "createdAt">,
    tx?: TransactionScope,
  ): Promise<AuditLogRecord>;
  listByWorkspace(
    workspaceId: string,
    page: CursorPageRequest,
  ): Promise<CursorPageResult<AuditLogRecord>>;
}

export interface AgentRunRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly userId: string | null;
  readonly mode: AgentMode;
  readonly status: AgentRunStatus;
  readonly modelId: string | null;
  readonly promptVersion: string | null;
  readonly createdAt: Date;
  readonly finishedAt: Date | null;
}

export interface AgentEventRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly runId: string;
  readonly seq: number;
  readonly type: string;
  readonly payloadRedacted: Readonly<Record<string, unknown>>;
  readonly createdAt: Date;
}

export interface AgentRunRepository {
  findById(workspaceId: string, runId: string): Promise<AgentRunRecord | null>;
  listEventsAfterSeq(
    workspaceId: string,
    runId: string,
    afterSeq: number,
  ): Promise<readonly AgentEventRecord[]>;
}

export interface BudgetPeriodRecord {
  readonly id: string;
  readonly billingProject: string;
  readonly billingMonth: string;
  readonly status: BudgetPeriodStatus;
  readonly reservedMicrosUsd: bigint;
  readonly settledMicrosUsd: bigint;
  readonly capMicrosUsd: bigint;
  readonly updatedAt: Date;
}

export interface BudgetLedgerEntryRecord {
  readonly id: string;
  readonly periodId: string;
  readonly workspaceId: string;
  readonly runId: string | null;
  readonly entryType: BudgetEntryType;
  readonly amountMicrosUsd: bigint;
  readonly createdAt: Date;
}

export interface BudgetLedgerRepository {
  findPeriod(billingProject: string, billingMonth: string): Promise<BudgetPeriodRecord | null>;
}

export interface IdempotencyRecord {
  readonly id: string;
  readonly workspaceId: string | null;
  readonly actorId: string | null;
  readonly operation: string;
  readonly idempotencyKey: string;
  readonly requestHash: string;
  readonly status: "IN_PROGRESS" | "COMPLETED" | "FAILED";
  readonly createdAt: Date;
}

export interface IdempotencyRepository {
  find(
    workspaceId: string | null,
    operation: string,
    idempotencyKey: string,
  ): Promise<IdempotencyRecord | null>;
}

/**
 * Generic non-auth rate limit record (`rate_limits`, DG-2.2).
 * Authentication login rate limiting remains isolated in `login_rate_limits` (`AuthRepository`).
 */
export interface RateLimitRecord {
  readonly key: string;
  readonly windowStart: Date;
  readonly count: number;
  readonly expiresAt: Date;
  readonly updatedAt: Date;
}

export interface RateLimitRepository {
  findWindow(key: string, windowStart: Date): Promise<RateLimitRecord | null>;
}
