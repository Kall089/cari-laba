import { describe, expect, it } from "vitest";

import {
  computeExecutionCanRetry,
  decodeProposalListCursor,
  deriveAggregateWorkspaceFreshness,
  deriveProposalAggregateStatus,
  encodeProposalListCursor,
  getSummaryQuerySchema,
  listProposalsQuerySchema,
  rejectProposalRequestSchema,
  resolveEffectiveProposalStatus,
  reviseProposalRequestSchema,
  sumNullableMonthlyDeltas,
} from "./proposal-contracts";

const WORKSPACE_A = "11111111-1111-4111-8111-111111111111";
const WORKSPACE_B = "22222222-2222-4222-8222-222222222222";
const LISTING_1 = "33333333-3333-4333-8333-333333333331";
const LISTING_2 = "33333333-3333-4333-8333-333333333332";
const PROPOSAL_1 = "44444444-4444-4444-8444-444444444441";

describe("CORE-09 Proposal Domain Contracts", () => {
  describe("Zod strict schemas", () => {
    it("rejects extra fields on rejectProposalRequestSchema (workspaceId/ownerId smuggling)", () => {
      const parsed = rejectProposalRequestSchema.safeParse({
        version: 1,
        workspaceId: WORKSPACE_A,
      });
      expect(parsed.success).toBe(false);
    });

    it("validates multi-listing reviseProposalRequestSchema and rejects duplicates, empty changes, >10 items, or invalid prices", () => {
      expect(
        reviseProposalRequestSchema.safeParse({
          version: 1,
          changes: [
            { listingId: LISTING_1, price: "108000" },
            { listingId: LISTING_2, price: "109500" },
          ],
        }).success,
      ).toBe(true);

      // Duplicate listingId
      expect(
        reviseProposalRequestSchema.safeParse({
          version: 1,
          changes: [
            { listingId: LISTING_1, price: "108000" },
            { listingId: LISTING_1, price: "109000" },
          ],
        }).success,
      ).toBe(false);

      // Empty changes
      expect(
        reviseProposalRequestSchema.safeParse({
          version: 1,
          changes: [],
        }).success,
      ).toBe(false);

      // >10 items
      const elevenChanges = Array.from({ length: 11 }, (_, idx) => ({
        listingId: `33333333-3333-4333-8333-3333333333${String(idx).padStart(2, "0")}`,
        price: "100000",
      }));
      expect(
        reviseProposalRequestSchema.safeParse({ version: 1, changes: elevenChanges }).success,
      ).toBe(false);

      // Non-positive or decimal price
      expect(
        reviseProposalRequestSchema.safeParse({
          version: 1,
          changes: [{ listingId: LISTING_1, price: "0" }],
        }).success,
      ).toBe(false);
      expect(
        reviseProposalRequestSchema.safeParse({
          version: 1,
          changes: [{ listingId: LISTING_1, price: "108000.5" }],
        }).success,
      ).toBe(false);

      // Extra unknown field
      expect(
        reviseProposalRequestSchema.safeParse({
          version: 1,
          changes: [{ listingId: LISTING_1, price: "108000" }],
          ownerId: WORKSPACE_A,
        }).success,
      ).toBe(false);
    });

    it("parses listProposalsQuerySchema & getSummaryQuerySchema strictly", () => {
      const listOk = listProposalsQuerySchema.parse({ status: "PENDING", limit: "25" });
      expect(listOk).toEqual({ status: "PENDING", limit: 25 });

      expect(listProposalsQuerySchema.safeParse({ limit: "999" }).success).toBe(false);
      expect(listProposalsQuerySchema.safeParse({ status: "INVALID" }).success).toBe(false);
      expect(listProposalsQuerySchema.safeParse({ workspaceId: WORKSPACE_A }).success).toBe(false);

      expect(getSummaryQuerySchema.parse({})).toEqual({});
      expect(getSummaryQuerySchema.parse({ runId: WORKSPACE_A })).toEqual({ runId: WORKSPACE_A });
      expect(getSummaryQuerySchema.safeParse({ runId: "not-a-uuid" }).success).toBe(false);
      expect(getSummaryQuerySchema.safeParse({ workspaceId: WORKSPACE_A }).success).toBe(false);
    });
  });

  describe("resolveEffectiveProposalStatus", () => {
    it("treats PENDING proposal as EXPIRED at exact expiresAt === now boundary", () => {
      const expiresAt = new Date("2026-12-21T12:15:00.000Z");
      expect(
        resolveEffectiveProposalStatus("PENDING", expiresAt, new Date("2026-12-21T12:14:59.999Z")),
      ).toBe("PENDING");
      expect(resolveEffectiveProposalStatus("PENDING", expiresAt, expiresAt)).toBe("EXPIRED");
      expect(
        resolveEffectiveProposalStatus("PENDING", expiresAt, new Date("2026-12-21T12:16:00.000Z")),
      ).toBe("EXPIRED");
    });

    it("preserves non-PENDING terminal/approved statuses even after expiresAt", () => {
      const past = new Date("2026-12-21T12:00:00.000Z");
      const now = new Date("2026-12-21T13:00:00.000Z");
      expect(resolveEffectiveProposalStatus("APPROVED", past, now)).toBe("APPROVED");
      expect(resolveEffectiveProposalStatus("REJECTED", past, now)).toBe("REJECTED");
      expect(resolveEffectiveProposalStatus("SUPERSEDED", past, now)).toBe("SUPERSEDED");
    });
  });

  describe("deriveProposalAggregateStatus", () => {
    it("returns effective proposal status directly when not APPROVED", () => {
      expect(deriveProposalAggregateStatus("PENDING", [])).toBe("PENDING");
      expect(deriveProposalAggregateStatus("EXPIRED", [])).toBe("EXPIRED");
      expect(deriveProposalAggregateStatus("REJECTED", [])).toBe("REJECTED");
      expect(deriveProposalAggregateStatus("SUPERSEDED", [])).toBe("SUPERSEDED");
    });

    it("never treats UNKNOWN or UNVERIFIED as VERIFIED and reports PARTIAL honestly", () => {
      expect(deriveProposalAggregateStatus("APPROVED", [])).toBe("APPROVED");
      expect(
        deriveProposalAggregateStatus("APPROVED", [{ status: "VERIFIED" }, { status: "QUEUED" }]),
      ).toBe("EXECUTING");
      expect(
        deriveProposalAggregateStatus("APPROVED", [{ status: "VERIFIED" }, { status: "UNKNOWN" }]),
      ).toBe("EXECUTING");
      expect(
        deriveProposalAggregateStatus("APPROVED", [{ status: "VERIFIED" }, { status: "VERIFIED" }]),
      ).toBe("VERIFIED");
      expect(
        deriveProposalAggregateStatus("APPROVED", [{ status: "VERIFIED" }, { status: "FAILED" }]),
      ).toBe("PARTIAL");
      expect(
        deriveProposalAggregateStatus("APPROVED", [
          { status: "VERIFIED" },
          { status: "UNVERIFIED" },
        ]),
      ).toBe("PARTIAL");
      expect(
        deriveProposalAggregateStatus("APPROVED", [{ status: "UNVERIFIED" }, { status: "FAILED" }]),
      ).toBe("UNVERIFIED");
      expect(
        deriveProposalAggregateStatus("APPROVED", [{ status: "FAILED" }, { status: "STALE" }]),
      ).toBe("FAILED");
    });
  });

  describe("computeExecutionCanRetry", () => {
    const future = new Date("2026-12-21T12:30:00.000Z");
    const now = new Date("2026-12-21T12:10:00.000Z");
    const past = new Date("2026-12-21T12:00:00.000Z");

    it("returns true only for eligible FAILED executions under attempt cap and executeBy", () => {
      expect(
        computeExecutionCanRetry(
          {
            status: "FAILED",
            canRetry: true,
            attempts: 1,
            maxAttempts: 3,
            retryDisabledAt: null,
            executeBy: future,
          },
          true,
          now,
        ),
      ).toBe(true);
    });

    it("returns false for UNKNOWN, UNVERIFIED, VERIFIED, attempts>=3, retryDisabledAt, expired executeBy, or mismatched epoch", () => {
      for (const status of [
        "UNKNOWN",
        "UNVERIFIED",
        "VERIFIED",
        "QUEUED",
        "EXECUTING",
        "STALE",
        "EXPIRED",
      ] as const) {
        expect(
          computeExecutionCanRetry(
            {
              status,
              canRetry: true,
              attempts: 1,
              maxAttempts: 3,
              retryDisabledAt: null,
              executeBy: future,
            },
            true,
            now,
          ),
        ).toBe(false);
      }

      expect(
        computeExecutionCanRetry(
          {
            status: "FAILED",
            canRetry: true,
            attempts: 3,
            maxAttempts: 3,
            retryDisabledAt: null,
            executeBy: future,
          },
          true,
          now,
        ),
      ).toBe(false);

      expect(
        computeExecutionCanRetry(
          {
            status: "FAILED",
            canRetry: true,
            attempts: 1,
            maxAttempts: 3,
            retryDisabledAt: now,
            executeBy: future,
          },
          true,
          now,
        ),
      ).toBe(false);

      expect(
        computeExecutionCanRetry(
          {
            status: "FAILED",
            canRetry: true,
            attempts: 1,
            maxAttempts: 3,
            retryDisabledAt: null,
            executeBy: past,
          },
          true,
          now,
        ),
      ).toBe(false);

      expect(
        computeExecutionCanRetry(
          {
            status: "FAILED",
            canRetry: true,
            attempts: 1,
            maxAttempts: 3,
            retryDisabledAt: null,
            executeBy: future,
          },
          false,
          now,
        ),
      ).toBe(false);
    });
  });

  describe("sumNullableMonthlyDeltas & freshness", () => {
    it("returns '0' for empty list, null for all-missing-volume items, and exact BigInt sum for mixed items", () => {
      expect(sumNullableMonthlyDeltas([])).toEqual({
        sum: "0",
        excludedWithoutValidVolumeCount: 0,
      });

      expect(sumNullableMonthlyDeltas([{ monthlyDelta: null }, { monthlyDelta: null }])).toEqual({
        sum: null,
        excludedWithoutValidVolumeCount: 2,
      });

      expect(
        sumNullableMonthlyDeltas([
          { monthlyDelta: 224_400n },
          { monthlyDelta: null },
          { monthlyDelta: 100_000n },
        ]),
      ).toEqual({
        sum: "324400",
        excludedWithoutValidVolumeCount: 1,
      });
    });

    it("derives aggregate workspace freshness conservatively", () => {
      expect(deriveAggregateWorkspaceFreshness([])).toBe("UNKNOWN");
      expect(deriveAggregateWorkspaceFreshness(["FRESH", "FRESH"])).toBe("FRESH");
      expect(deriveAggregateWorkspaceFreshness(["FRESH", "STALE"])).toBe("STALE");
      expect(deriveAggregateWorkspaceFreshness(["FRESH", "STALE", "UNKNOWN"])).toBe("UNKNOWN");
      expect(deriveAggregateWorkspaceFreshness(["FRESH", "CONFLICT"])).toBe("CONFLICT");
    });
  });

  describe("Proposal list cursor binding", () => {
    it("round-trips valid cursor and rejects cross-workspace or cross-status tampering", () => {
      const createdAt = new Date("2026-12-21T12:00:00.000Z");
      const cursor = encodeProposalListCursor({
        workspaceId: WORKSPACE_A,
        statusFilter: "PENDING",
        createdAt,
        id: PROPOSAL_1,
      });

      expect(decodeProposalListCursor(cursor, WORKSPACE_A, "PENDING")).toEqual({
        workspaceId: WORKSPACE_A,
        statusFilter: "PENDING",
        createdAt,
        id: PROPOSAL_1,
      });

      expect(() => decodeProposalListCursor(cursor, WORKSPACE_B, "PENDING")).toThrow();
      expect(() => decodeProposalListCursor(cursor, WORKSPACE_A, "APPROVED")).toThrow();
      expect(() => decodeProposalListCursor("!!!invalid!!!", WORKSPACE_A, "PENDING")).toThrow();
    });
  });
});
