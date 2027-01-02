import type { ProductCostRecord } from "../catalog/cost-dto";
import type { CostCompleteness, ProductStatus } from "../enums/domain-enums";
import type { DecimalRate } from "../money/decimal-rate";
import type { CurrencyCode, IdrAmount } from "../money/money-idr";
import type { TransactionScope } from "../ports/repositories";

import type { PatchProductCostResponseDto } from "./cost-config";
import type {
  ProposalApprovalItemSnapshotContext,
  ProposalApprovalSnapshotHeader,
} from "./proposal-snapshot-guard";

export interface LockedProductForCostUpdate {
  readonly id: string;
  readonly workspaceId: string;
  readonly status: ProductStatus;
}

export interface CreateProductCostVersionInput {
  readonly workspaceId: string;
  readonly productId: string;
  readonly version: number;
  readonly cogs: IdrAmount | null;
  readonly packaging: IdrAmount | null;
  readonly sellerDiscount: IdrAmount | null;
  readonly adsPerUnit: IdrAmount | null;
  readonly returnsPerUnit: IdrAmount | null;
  readonly otherFixedPerUnit: IdrAmount | null;
  readonly completeness: CostCompleteness;
  readonly source: Readonly<Record<string, unknown>>;
  readonly assumptions: Readonly<Record<string, unknown>>;
  readonly currencyCode: CurrencyCode;
  readonly createdBy: string;
}

export interface StoredProductCostIdempotencyHit {
  readonly requestHash: string;
  readonly status: string;
  readonly responseSnapshot: PatchProductCostResponseDto | null;
}

export interface SaveProductCostIdempotencyInput {
  readonly workspaceId: string;
  readonly actorId: string;
  readonly productId: string;
  readonly idempotencyKey: string;
  readonly requestHash: string;
  readonly responseSnapshot: PatchProductCostResponseDto;
  readonly completedAt: Date;
}

/**
 * Persistence port for CORE-05 immutable ProductCost versioning, optimistic concurrency,
 * atomic recommendation staleness invalidation, and idempotency persistence.
 */
export interface ProductCostPersistencePort {
  /**
   * Acquires a row-level lock (`FOR UPDATE`) on the target product within `workspaceId`
   * to serialize concurrent cost version increments without lost updates or unique conflicts.
   * Returns `null` if the product does not exist in `workspaceId` (cross-tenant -> 404).
   */
  lockProductForCostUpdate(
    workspaceId: string,
    productId: string,
    tx: TransactionScope,
    expectedResetEpoch?: bigint,
  ): Promise<LockedProductForCostUpdate | null>;

  findLatestProductCost(
    workspaceId: string,
    productId: string,
    tx?: TransactionScope,
  ): Promise<ProductCostRecord | null>;

  createProductCostVersion(
    input: CreateProductCostVersionInput,
    tx: TransactionScope,
  ): Promise<ProductCostRecord>;

  /**
   * Atomically marks `READY` recommendations for `(workspaceId, productId)` whose
   * `cost_version < newCostVersion` as `STALE` and returns the exact updated row count.
   */
  markReadyRecommendationsStaleForProduct(
    workspaceId: string,
    productId: string,
    newCostVersion: number,
    tx: TransactionScope,
  ): Promise<number>;

  findCostUpdateIdempotency(
    workspaceId: string,
    idempotencyKey: string,
    tx?: TransactionScope,
  ): Promise<StoredProductCostIdempotencyHit | null>;

  saveCostUpdateIdempotency(
    input: SaveProductCostIdempotencyInput,
    tx: TransactionScope,
  ): Promise<void>;
}

export interface UpdateConnectionFeeRateInput {
  readonly workspaceId: string;
  readonly connectionId: string;
  readonly feeRate: DecimalRate;
  readonly updatedAt: Date;
  readonly expectedResetEpoch?: bigint;
}

export interface UpdateConnectionFeeRateResult {
  readonly connectionId: string;
  readonly previousFeeRate: DecimalRate | null;
  readonly currentFeeRate: DecimalRate;
  readonly invalidatedRecommendationCount: number;
}

/**
 * Persistence port for `DG-CORE-05-FEE` atomic connection fee-rate update and
 * `READY -> STALE` recommendation invalidation (without mutating historical snapshots).
 */
export interface ConnectionFeePersistencePort {
  updateConnectionFeeRateAndInvalidateRecommendations(
    input: UpdateConnectionFeeRateInput,
    tx: TransactionScope,
  ): Promise<UpdateConnectionFeeRateResult>;
}

export interface LockedProposalApprovalSnapshotContext {
  readonly proposal: ProposalApprovalSnapshotHeader;
  readonly selectedItems: readonly ProposalApprovalItemSnapshotContext[];
}

/**
 * Transactional loader for CORE-10 approval-time snapshot revalidation (`ADR-007`).
 * Implementations MUST acquire deterministic `FOR UPDATE` row locks on the proposal,
 * referenced products, connections, and listings inside `tx` so concurrent cost or
 * fee updates cannot race between validation and approval commit (anti-TOCTOU).
 */
export interface ProposalSnapshotLoaderPort {
  loadLockedProposalSnapshotContextForApproval(
    workspaceId: string,
    proposalId: string,
    selectedListingIds: readonly string[],
    tx: TransactionScope,
  ): Promise<LockedProposalApprovalSnapshotContext | null>;
}
