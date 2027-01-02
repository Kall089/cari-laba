import type { ProductCostRecord } from "../catalog/cost-dto";
import type { ProductStatus } from "../enums/domain-enums";
import { AppError } from "../errors/app-error";
import type {
  MarketplaceConnectionRecord,
  MarketplaceListingRecord,
  PriceRecommendationRecord,
  ProposalItemRecord,
  ProposalRecord,
} from "../ports/repositories";

import { resolveAuthoritativeConnectionFeeRate } from "./fee-ownership";

export type ProposalApprovalSnapshotHeader = Pick<
  ProposalRecord,
  "id" | "workspaceId" | "version" | "status" | "resetEpoch" | "expiresAt"
>;

export type ProposalApprovalRecommendationSnapshot = Pick<
  PriceRecommendationRecord,
  | "id"
  | "workspaceId"
  | "listingId"
  | "status"
  | "costVersion"
  | "snapshotVersion"
  | "effectiveFeeRate"
  | "expiresAt"
>;

export type ProposalApprovalListingSnapshot = Pick<
  MarketplaceListingRecord,
  "id" | "workspaceId" | "connectionId" | "productId" | "price" | "version" | "status" | "freshness"
>;

export type ProposalApprovalCostSnapshot = Pick<
  ProductCostRecord,
  "workspaceId" | "productId" | "version" | "completeness" | "cogs"
>;

export type ProposalApprovalConnectionSnapshot = Pick<
  MarketplaceConnectionRecord,
  "id" | "workspaceId" | "status" | "feeRate"
>;

export interface ProposalApprovalItemSnapshotContext {
  readonly item: ProposalItemRecord;
  readonly recommendation: ProposalApprovalRecommendationSnapshot | null;
  readonly listing: ProposalApprovalListingSnapshot | null;
  readonly productStatus?: ProductStatus | null;
  readonly latestCost: ProposalApprovalCostSnapshot | null;
  readonly connection: ProposalApprovalConnectionSnapshot | null;
}

export interface ValidateProposalApprovalSnapshotsInput {
  /** Trusted server-derived workspace ID from ActorContext. */
  readonly workspaceId: string;
  readonly proposal: ProposalApprovalSnapshotHeader;
  readonly expectedProposalVersion: number;
  readonly currentWorkspaceResetEpoch: bigint;
  readonly selectedItems: readonly ProposalApprovalItemSnapshotContext[];
  readonly now: Date;
}

export interface ValidatedProposalApprovalSnapshot {
  readonly proposalId: string;
  readonly proposalVersion: number;
  readonly validatedListingIds: readonly string[];
}

/**
 * Mandatory approval-time snapshot revalidation guard (`ADR-007` / `DG-CORE-05-FEE`).
 *
 * Because `ProposalStatus` intentionally has NO `STALE` state (`PENDING | APPROVED | REJECTED |
 * EXPIRED | SUPERSEDED`) and historical proposal versions/snapshots are immutable, CORE-10
 * approval transactions MUST invoke this guard AFTER acquiring transactional row locks
 * (`proposals` -> `products` -> `marketplace_connections` -> `marketplace_listings` `FOR UPDATE`)
 * and BEFORE inserting any `approvals`, `approval_items`, `executions`, `outbox`, or reservations.
 *
 * Enforced invariants (strictly read-only; never mutates historical proposal snapshots):
 * 1. Workspace isolation across proposal, item, listing, connection, cost, and recommendation (`404`).
 * 2. Proposal version (`409 VERSION_CONFLICT`), reset epoch (`409 RESET_EPOCH_MISMATCH`),
 *    `PENDING` status (`409 VERSION_CONFLICT`), and expiry (`410 EXPIRED`).
 * 3. `proposal_items.cost_version === latestCost.version` and `latestCost` not `INCOMPLETE`
 *    (`422 STALE_DATA` / `422 COST_INCOMPLETE`).
 * 4. `proposal_items.effective_fee_rate === marketplace_connections.fee_rate` via `DG-CORE-05-FEE`
 *    Option A (`422 STALE_DATA` / `422 COST_INCOMPLETE` / `422 COST_INVALID`).
 * 5. Listing active/freshness/version (`422 STALE_DATA`) and `expected_price === listing.price`
 *    (`409 STALE_PRICE`).
 * 6. Recommendation `READY`, non-expired, and consistent with proposal item snapshot
 *    (`422 STALE_DATA` / `410 EXPIRED`).
 */
export function assertProposalItemsSnapshotsCurrent(
  input: ValidateProposalApprovalSnapshotsInput,
): ValidatedProposalApprovalSnapshot {
  const {
    workspaceId,
    proposal,
    expectedProposalVersion,
    currentWorkspaceResetEpoch,
    selectedItems,
    now,
  } = input;

  if (proposal.workspaceId !== workspaceId) {
    throw new AppError({
      code: "NOT_FOUND",
      message: "Usulan tidak ditemukan pada workspace ini.",
    });
  }

  if (proposal.resetEpoch !== currentWorkspaceResetEpoch) {
    throw new AppError({
      code: "RESET_EPOCH_MISMATCH",
      message:
        "Usulan berasal dari sesi data sebelum reset. Buat rekomendasi dan usulan baru dari data terbaru.",
    });
  }

  if (proposal.version !== expectedProposalVersion) {
    throw new AppError({
      code: "VERSION_CONFLICT",
      message:
        "Versi usulan tidak sesuai dengan versi terbaru. Muat ulang usulan sebelum menyetujui.",
    });
  }

  if (proposal.status !== "PENDING") {
    throw new AppError({
      code: "VERSION_CONFLICT",
      message: "Usulan ini sudah tidak berstatus menunggu persetujuan.",
    });
  }

  if (proposal.expiresAt.getTime() <= now.getTime()) {
    throw new AppError({
      code: "EXPIRED",
      message: "Masa berlaku usulan telah habis. Buat rekomendasi dan usulan baru.",
    });
  }

  if (selectedItems.length === 0) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Minimal satu listing pada usulan harus dipilih untuk disetujui.",
      details: [{ field: "selectedListingIds", issue: "empty_selection" }],
    });
  }

  const seenListingIds = new Set<string>();
  const validatedListingIds: string[] = [];

  for (const entry of selectedItems) {
    const { item, recommendation, listing, latestCost, connection } = entry;

    // 1. Strict workspace & relational ownership checks (cross-tenant -> 404 anti-enumeration)
    if (item.workspaceId !== workspaceId || item.proposalId !== proposal.id) {
      throw new AppError({
        code: "NOT_FOUND",
        message: "Item usulan tidak ditemukan pada workspace ini.",
      });
    }

    if (seenListingIds.has(item.listingId)) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "Daftar listing terpilih mengandung duplikat.",
        details: [{ field: "selectedListingIds", issue: "duplicate_listing_id" }],
      });
    }
    seenListingIds.add(item.listingId);

    if (!listing || listing.workspaceId !== workspaceId || listing.id !== item.listingId) {
      throw new AppError({
        code: "NOT_FOUND",
        message: "Listing terkait usulan tidak ditemukan pada workspace ini.",
      });
    }

    if (entry.productStatus !== undefined && entry.productStatus !== "ACTIVE") {
      throw new AppError({
        code: "STALE_DATA",
        message:
          "Produk terkait usulan tidak lagi aktif. Buat rekomendasi dan usulan baru dari produk aktif.",
        details: [{ field: "product.status", issue: "product_not_active" }],
      });
    }

    if (
      !connection ||
      connection.workspaceId !== workspaceId ||
      connection.id !== listing.connectionId
    ) {
      throw new AppError({
        code: "NOT_FOUND",
        message: "Koneksi toko terkait usulan tidak ditemukan pada workspace ini.",
      });
    }

    if (
      !recommendation ||
      recommendation.workspaceId !== workspaceId ||
      recommendation.id !== item.recommendationId ||
      recommendation.listingId !== item.listingId
    ) {
      throw new AppError({
        code: "NOT_FOUND",
        message: "Rekomendasi terkait usulan tidak ditemukan pada workspace ini.",
      });
    }

    if (
      !latestCost ||
      latestCost.workspaceId !== workspaceId ||
      latestCost.productId !== listing.productId
    ) {
      throw new AppError({
        code: "COST_INCOMPLETE",
        message:
          "Konfigurasi biaya produk tidak tersedia. Lengkapi biaya lalu buat rekomendasi dan usulan baru.",
        details: [{ field: "costVersion", issue: "product_cost_missing" }],
      });
    }

    // 2. Cost completeness & cost_version snapshot check
    if (latestCost.completeness === "INCOMPLETE" || latestCost.cogs === null) {
      throw new AppError({
        code: "COST_INCOMPLETE",
        message:
          "Konfigurasi biaya produk saat ini belum lengkap. Lengkapi biaya lalu buat rekomendasi dan usulan baru.",
        details: [{ field: "costVersion", issue: "cost_incomplete" }],
      });
    }

    if (item.costVersion !== latestCost.version) {
      throw new AppError({
        code: "STALE_DATA",
        message:
          "Konfigurasi biaya produk telah berubah sejak usulan dibuat. Buat rekomendasi dan usulan baru sebelum menyetujui.",
        details: [{ field: "costVersion", issue: "cost_version_stale" }],
      });
    }

    // 3. Connection status & Option A effective_fee_rate snapshot check
    if (connection.status !== "CONNECTED") {
      throw new AppError({
        code: "CAPABILITY_UNAVAILABLE",
        message: "Koneksi marketplace tidak aktif untuk menjalankan persetujuan ini.",
        details: [{ field: "connection.status", issue: "connection_not_connected" }],
      });
    }

    const authoritativeFeeRate = resolveAuthoritativeConnectionFeeRate(connection, workspaceId);
    if (item.effectiveFeeRate.scaled !== authoritativeFeeRate.scaled) {
      throw new AppError({
        code: "STALE_DATA",
        message:
          "Rasio biaya (fee rate) koneksi toko telah berubah sejak usulan dibuat. Buat rekomendasi dan usulan baru sebelum menyetujui.",
        details: [{ field: "effectiveFeeRate", issue: "fee_rate_stale" }],
      });
    }

    // 4. Listing status, freshness, snapshot_version, and expected_price check
    if (listing.status !== "ACTIVE" || listing.price === null) {
      throw new AppError({
        code: "STALE_DATA",
        message:
          "Status atau harga listing tidak lagi valid untuk usulan ini. Sinkronkan data lalu buat rekomendasi dan usulan baru.",
        details: [{ field: "listingId", issue: "listing_inactive_or_missing_price" }],
      });
    }

    if (listing.freshness !== "FRESH") {
      throw new AppError({
        code: "STALE_DATA",
        message:
          "Snapshot data listing tidak dalam status FRESH. Lakukan sinkronisasi lalu buat rekomendasi dan usulan baru.",
        details: [{ field: "listing.freshness", issue: "listing_snapshot_not_fresh" }],
      });
    }

    if (item.snapshotVersion !== listing.version) {
      throw new AppError({
        code: "STALE_DATA",
        message:
          "Versi snapshot listing telah berubah sejak usulan dibuat. Buat rekomendasi dan usulan baru sebelum menyetujui.",
        details: [{ field: "snapshotVersion", issue: "listing_snapshot_version_stale" }],
      });
    }

    if (item.expectedPrice !== listing.price) {
      throw new AppError({
        code: "STALE_PRICE",
        message:
          "Harga listing saat ini telah berubah dari harga saat usulan dibuat. Buat rekomendasi dan usulan baru sebelum menyetujui.",
        details: [{ field: "expectedPrice", issue: "listing_price_changed" }],
      });
    }

    // 5. Recommendation freshness & snapshot consistency check
    if (recommendation.expiresAt !== null && recommendation.expiresAt.getTime() <= now.getTime()) {
      throw new AppError({
        code: "EXPIRED",
        message:
          "Rekomendasi yang mendasari usulan telah kedaluwarsa. Buat rekomendasi dan usulan baru.",
      });
    }

    if (recommendation.status !== "READY") {
      throw new AppError({
        code: "STALE_DATA",
        message:
          "Rekomendasi yang mendasari usulan sudah tidak berlaku (stale). Buat rekomendasi dan usulan baru sebelum menyetujui.",
        details: [{ field: "recommendationId", issue: "recommendation_not_ready" }],
      });
    }

    if (
      recommendation.costVersion !== item.costVersion ||
      recommendation.snapshotVersion !== item.snapshotVersion ||
      recommendation.effectiveFeeRate.scaled !== item.effectiveFeeRate.scaled
    ) {
      throw new AppError({
        code: "STALE_DATA",
        message:
          "Snapshot usulan tidak konsisten dengan rekomendasi terkait. Buat rekomendasi dan usulan baru.",
        details: [{ field: "recommendationId", issue: "recommendation_snapshot_mismatch" }],
      });
    }

    validatedListingIds.push(item.listingId);
  }

  return Object.freeze({
    proposalId: proposal.id,
    proposalVersion: proposal.version,
    validatedListingIds: Object.freeze(validatedListingIds),
  });
}
