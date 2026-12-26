import { describe, expect, it } from "vitest";

import { AppError } from "../errors/app-error";
import { parseDecimalRate } from "../money/decimal-rate";
import {
  resolveAuthoritativeConnectionFeeRate,
  validateConnectionFeeRateValue,
} from "./fee-ownership";
import {
  assertProposalItemsSnapshotsCurrent,
  type ValidateProposalApprovalSnapshotsInput,
} from "./proposal-snapshot-guard";

const WS_A = "20000000-0000-4000-8000-000000000001";
const WS_B = "20000000-0000-4000-8000-000000000002";
const CONN_A = "30000000-0000-4000-8000-000000000001";
const PROD_A = "40000000-0000-4000-8000-000000000001";
const LISTING_A = "50000000-0000-4000-8000-000000000001";
const REC_A = "60000000-0000-4000-8000-000000000001";
const PROP_A = "70000000-0000-4000-8000-000000000001";
const ITEM_A = "80000000-0000-4000-8000-000000000001";

const NOW = new Date("2026-12-20T12:00:00.000Z");
const FUTURE = new Date("2026-12-20T12:15:00.000Z");
const PAST = new Date("2026-12-20T11:55:00.000Z");

const FEE_19 = parseDecimalRate("0.19", "feeRate");
const FEE_21 = parseDecimalRate("0.21", "feeRate");
const FEE_ZERO = parseDecimalRate("0", "feeRate");

function makeValidApprovalInput(): ValidateProposalApprovalSnapshotsInput {
  return {
    workspaceId: WS_A,
    proposal: {
      id: PROP_A,
      workspaceId: WS_A,
      version: 1,
      status: "PENDING",
      resetEpoch: 0n,
      expiresAt: FUTURE,
    },
    expectedProposalVersion: 1,
    currentWorkspaceResetEpoch: 0n,
    now: NOW,
    selectedItems: [
      {
        item: {
          id: ITEM_A,
          workspaceId: WS_A,
          proposalId: PROP_A,
          recommendationId: REC_A,
          listingId: LISTING_A,
          expectedPrice: 100_000n,
          targetPrice: 108_000n,
          costVersion: 1,
          snapshotVersion: 1,
          effectiveFeeRate: FEE_19,
          createdAt: NOW,
        },
        recommendation: {
          id: REC_A,
          workspaceId: WS_A,
          listingId: LISTING_A,
          status: "READY",
          costVersion: 1,
          snapshotVersion: 1,
          effectiveFeeRate: FEE_19,
          expiresAt: FUTURE,
        },
        listing: {
          id: LISTING_A,
          workspaceId: WS_A,
          connectionId: CONN_A,
          productId: PROD_A,
          price: 100_000n,
          version: 1,
          status: "ACTIVE",
          freshness: "FRESH",
        },
        latestCost: {
          workspaceId: WS_A,
          productId: PROD_A,
          version: 1,
          completeness: "COMPLETE",
          cogs: 65_000n,
        },
        connection: {
          id: CONN_A,
          workspaceId: WS_A,
          status: "CONNECTED",
          feeRate: FEE_19,
        },
      },
    ],
  };
}

function captureAppError(fn: () => unknown): AppError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    return error as AppError;
  }
  throw new Error("Expected AppError to be thrown");
}

describe("DG-CORE-05-FEE — Connection-Level Fee Ownership (Option A, ADR-007)", () => {
  it("resolves marketplace_connections.fee_rate as the single canonical source (including explicit 0)", () => {
    const resolved = resolveAuthoritativeConnectionFeeRate(
      { id: CONN_A, workspaceId: WS_A, feeRate: FEE_19 },
      WS_A,
    );
    expect(resolved).toEqual(FEE_19);

    const resolvedZero = resolveAuthoritativeConnectionFeeRate(
      { id: CONN_A, workspaceId: WS_A, feeRate: FEE_ZERO },
      WS_A,
    );
    expect(resolvedZero).toEqual(FEE_ZERO);
  });

  it("fails closed with 422 COST_INCOMPLETE when connection.feeRate is null (never coerced to 0)", () => {
    const err = captureAppError(() =>
      resolveAuthoritativeConnectionFeeRate({ id: CONN_A, workspaceId: WS_A, feeRate: null }, WS_A),
    );
    expect(err.code).toBe("COST_INCOMPLETE");
    expect(err.statusCode).toBe(422);
  });

  it("rejects negative fee rate and fee rate >= 1 with 422 COST_INVALID", () => {
    for (const invalidRaw of ["-0.01", "1", "1.05"]) {
      const rate = parseDecimalRate(invalidRaw, "feeRate");
      const err1 = captureAppError(() =>
        resolveAuthoritativeConnectionFeeRate(
          { id: CONN_A, workspaceId: WS_A, feeRate: rate },
          WS_A,
        ),
      );
      expect(err1.code).toBe("COST_INVALID");
      expect(err1.statusCode).toBe(422);

      const err2 = captureAppError(() => validateConnectionFeeRateValue(rate));
      expect(err2.code).toBe("COST_INVALID");
      expect(err2.statusCode).toBe(422);
    }

    const nullUpdateErr = captureAppError(() => validateConnectionFeeRateValue(null));
    expect(nullUpdateErr.code).toBe("COST_INVALID");
    expect(nullUpdateErr.statusCode).toBe(422);
  });

  it("rejects cross-workspace or missing connection with 404 NOT_FOUND", () => {
    const crossErr = captureAppError(() =>
      resolveAuthoritativeConnectionFeeRate(
        { id: CONN_A, workspaceId: WS_B, feeRate: FEE_19 },
        WS_A,
      ),
    );
    expect(crossErr.code).toBe("NOT_FOUND");
    expect(crossErr.statusCode).toBe(404);

    const missingErr = captureAppError(() => resolveAuthoritativeConnectionFeeRate(null, WS_A));
    expect(missingErr.code).toBe("NOT_FOUND");
  });
});

describe("ADR-007 — Approval-Time Proposal Snapshot Revalidation Guard", () => {
  it("passes when proposal, cost_version, effective_fee_rate, listing snapshot, and recommendation are all current", () => {
    const input = makeValidApprovalInput();
    const result = assertProposalItemsSnapshotsCurrent(input);
    expect(result).toEqual({
      proposalId: PROP_A,
      proposalVersion: 1,
      validatedListingIds: [LISTING_A],
    });
  });

  it("rejects approval with 422 STALE_DATA when product cost_version advanced from V1 to V2 without mutating proposal snapshot", () => {
    const input = makeValidApprovalInput();
    const staleInput: ValidateProposalApprovalSnapshotsInput = {
      ...input,
      selectedItems: [
        {
          ...input.selectedItems[0]!,
          latestCost: {
            ...input.selectedItems[0]!.latestCost!,
            version: 2,
          },
        },
      ],
    };

    const err = captureAppError(() => assertProposalItemsSnapshotsCurrent(staleInput));
    expect(err.code).toBe("STALE_DATA");
    expect(err.statusCode).toBe(422);
    // Historical proposal item snapshot remains completely untouched
    expect(staleInput.selectedItems[0]!.item.costVersion).toBe(1);
    expect(staleInput.proposal.status).toBe("PENDING");
  });

  it("rejects approval with 422 COST_INCOMPLETE when latest product cost becomes INCOMPLETE", () => {
    const input = makeValidApprovalInput();
    const incompleteInput: ValidateProposalApprovalSnapshotsInput = {
      ...input,
      selectedItems: [
        {
          ...input.selectedItems[0]!,
          latestCost: {
            ...input.selectedItems[0]!.latestCost!,
            completeness: "INCOMPLETE",
            cogs: null,
          },
        },
      ],
    };

    const err = captureAppError(() => assertProposalItemsSnapshotsCurrent(incompleteInput));
    expect(err.code).toBe("COST_INCOMPLETE");
    expect(err.statusCode).toBe(422);
  });

  it("rejects approval when connection fee_rate changed (422 STALE_DATA) or became null (422 COST_INCOMPLETE)", () => {
    const input = makeValidApprovalInput();

    const changedFee: ValidateProposalApprovalSnapshotsInput = {
      ...input,
      selectedItems: [
        {
          ...input.selectedItems[0]!,
          connection: {
            ...input.selectedItems[0]!.connection!,
            feeRate: FEE_21,
          },
        },
      ],
    };
    const errChanged = captureAppError(() => assertProposalItemsSnapshotsCurrent(changedFee));
    expect(errChanged.code).toBe("STALE_DATA");
    expect(changedFee.selectedItems[0]!.item.effectiveFeeRate).toEqual(FEE_19);

    const nullFee: ValidateProposalApprovalSnapshotsInput = {
      ...input,
      selectedItems: [
        {
          ...input.selectedItems[0]!,
          connection: {
            ...input.selectedItems[0]!.connection!,
            feeRate: null,
          },
        },
      ],
    };
    const errNull = captureAppError(() => assertProposalItemsSnapshotsCurrent(nullFee));
    expect(errNull.code).toBe("COST_INCOMPLETE");
  });

  it("rejects stale listing price (409 STALE_PRICE), stale listing snapshot version/freshness, and STALE/EXPIRED recommendation", () => {
    const input = makeValidApprovalInput();

    const priceMoved: ValidateProposalApprovalSnapshotsInput = {
      ...input,
      selectedItems: [
        {
          ...input.selectedItems[0]!,
          listing: { ...input.selectedItems[0]!.listing!, price: 105_000n },
        },
      ],
    };
    expect(captureAppError(() => assertProposalItemsSnapshotsCurrent(priceMoved)).code).toBe(
      "STALE_PRICE",
    );

    const listingStaleVersion: ValidateProposalApprovalSnapshotsInput = {
      ...input,
      selectedItems: [
        {
          ...input.selectedItems[0]!,
          listing: { ...input.selectedItems[0]!.listing!, version: 2 },
        },
      ],
    };
    expect(
      captureAppError(() => assertProposalItemsSnapshotsCurrent(listingStaleVersion)).code,
    ).toBe("STALE_DATA");

    for (const nonFresh of ["STALE", "UNKNOWN", "CONFLICT"] as const) {
      const listingNonFresh: ValidateProposalApprovalSnapshotsInput = {
        ...input,
        selectedItems: [
          {
            ...input.selectedItems[0]!,
            listing: { ...input.selectedItems[0]!.listing!, freshness: nonFresh },
          },
        ],
      };
      expect(captureAppError(() => assertProposalItemsSnapshotsCurrent(listingNonFresh)).code).toBe(
        "STALE_DATA",
      );
    }

    const recStale: ValidateProposalApprovalSnapshotsInput = {
      ...input,
      selectedItems: [
        {
          ...input.selectedItems[0]!,
          recommendation: { ...input.selectedItems[0]!.recommendation!, status: "STALE" },
        },
      ],
    };
    expect(captureAppError(() => assertProposalItemsSnapshotsCurrent(recStale)).code).toBe(
      "STALE_DATA",
    );

    const expiredProposal: ValidateProposalApprovalSnapshotsInput = {
      ...input,
      proposal: { ...input.proposal, expiresAt: PAST },
    };
    expect(captureAppError(() => assertProposalItemsSnapshotsCurrent(expiredProposal)).code).toBe(
      "EXPIRED",
    );
  });

  it("rejects cross-workspace entities (proposal, listing, connection, cost, recommendation) and never allows cross-tenant satisfaction", () => {
    const input = makeValidApprovalInput();

    const crossProposal: ValidateProposalApprovalSnapshotsInput = {
      ...input,
      proposal: { ...input.proposal, workspaceId: WS_B },
    };
    expect(captureAppError(() => assertProposalItemsSnapshotsCurrent(crossProposal)).code).toBe(
      "NOT_FOUND",
    );

    const crossConnection: ValidateProposalApprovalSnapshotsInput = {
      ...input,
      selectedItems: [
        {
          ...input.selectedItems[0]!,
          connection: { ...input.selectedItems[0]!.connection!, workspaceId: WS_B },
        },
      ],
    };
    expect(captureAppError(() => assertProposalItemsSnapshotsCurrent(crossConnection)).code).toBe(
      "NOT_FOUND",
    );

    const crossCost: ValidateProposalApprovalSnapshotsInput = {
      ...input,
      selectedItems: [
        {
          ...input.selectedItems[0]!,
          latestCost: { ...input.selectedItems[0]!.latestCost!, workspaceId: WS_B },
        },
      ],
    };
    expect(captureAppError(() => assertProposalItemsSnapshotsCurrent(crossCost)).code).toBe(
      "COST_INCOMPLETE",
    );

    const crossRec: ValidateProposalApprovalSnapshotsInput = {
      ...input,
      selectedItems: [
        {
          ...input.selectedItems[0]!,
          recommendation: { ...input.selectedItems[0]!.recommendation!, workspaceId: WS_B },
        },
      ],
    };
    expect(captureAppError(() => assertProposalItemsSnapshotsCurrent(crossRec)).code).toBe(
      "NOT_FOUND",
    );
  });

  it("rejects approval with 422 STALE_DATA when product is ARCHIVED or missing (PHE-A04)", () => {
    const input = makeValidApprovalInput();

    const activeOk: ValidateProposalApprovalSnapshotsInput = {
      ...input,
      selectedItems: [{ ...input.selectedItems[0]!, productStatus: "ACTIVE" }],
    };
    expect(assertProposalItemsSnapshotsCurrent(activeOk).validatedListingIds).toEqual([LISTING_A]);

    for (const invalidStatus of ["ARCHIVED", null] as const) {
      const archivedInput: ValidateProposalApprovalSnapshotsInput = {
        ...input,
        selectedItems: [{ ...input.selectedItems[0]!, productStatus: invalidStatus }],
      };
      const err = captureAppError(() => assertProposalItemsSnapshotsCurrent(archivedInput));
      expect(err.code).toBe("STALE_DATA");
      expect(err.statusCode).toBe(422);
      expect(err.details?.[0]?.issue).toBe("product_not_active");
    }
  });
});
