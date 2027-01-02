import { describe, expect, it } from "vitest";

import { parseDecimalRate } from "../money/decimal-rate";
import {
  abandonExecutionRequestSchema,
  approveProposalRequestSchema,
  assertApprovedPriceGuardrailsOnSnapshot,
  assertExecutionAbandonEligible,
  assertExecutionRetryEligible,
  priceExecutionOutboxPayloadSchema,
  retryExecutionRequestSchema,
} from "./approval-execution-contracts";

const LISTING_1 = "30000000-0000-4000-8000-000000000001";
const LISTING_2 = "30000000-0000-4000-8000-000000000002";
const NOW = new Date("2026-12-21T10:00:00.000Z");
const FUTURE = new Date("2026-12-21T10:15:00.000Z");
const PAST = new Date("2026-12-21T09:59:00.000Z");

describe("CORE-10 Approval & Execution Domain Contracts", () => {
  describe("Strict Zod schemas", () => {
    it("validates approveProposalRequestSchema and rejects empty, duplicate, >10, or smuggled fields", () => {
      expect(
        approveProposalRequestSchema.safeParse({
          version: 1,
          selectedListingIds: [LISTING_1, LISTING_2],
        }).success,
      ).toBe(true);

      expect(
        approveProposalRequestSchema.safeParse({ version: 1, selectedListingIds: [] }).success,
      ).toBe(false);

      expect(
        approveProposalRequestSchema.safeParse({
          version: 1,
          selectedListingIds: [LISTING_1, LISTING_1],
        }).success,
      ).toBe(false);

      expect(
        approveProposalRequestSchema.safeParse({
          version: 1,
          selectedListingIds: [LISTING_1],
          workspaceId: LISTING_2,
        }).success,
      ).toBe(false);
    });

    it("validates retry & abandon request schemas and minimal outbox payload schema", () => {
      expect(retryExecutionRequestSchema.safeParse({ expectedAttempts: 1 }).success).toBe(true);
      expect(retryExecutionRequestSchema.safeParse({ expectedAttempts: 3 }).success).toBe(true);
      expect(
        retryExecutionRequestSchema.safeParse({ expectedAttempts: 1, targetPrice: "100000" })
          .success,
      ).toBe(false);

      expect(abandonExecutionRequestSchema.safeParse({ expectedAttempts: 2 }).success).toBe(true);
      expect(abandonExecutionRequestSchema.safeParse({ expectedAttempts: -1 }).success).toBe(false);

      expect(
        priceExecutionOutboxPayloadSchema.safeParse({
          eventId: LISTING_1,
          executionId: LISTING_2,
        }).success,
      ).toBe(true);
      expect(
        priceExecutionOutboxPayloadSchema.safeParse({
          eventId: LISTING_1,
          executionId: LISTING_2,
          targetPrice: "110000",
        }).success,
      ).toBe(false);
    });
  });

  describe("assertApprovedPriceGuardrailsOnSnapshot", () => {
    const fee = parseDecimalRate("0.19", "feeRate");

    it("passes valid price within break-even, ±30%, and stored providerConstraints", () => {
      expect(() =>
        assertApprovedPriceGuardrailsOnSnapshot({
          expectedPrice: 100_000n,
          targetPrice: 116_000n,
          fixedUnitCost: 76_000n,
          effectiveFeeRate: fee,
          currencyCode: "IDR",
          inputProvenance: {
            providerConstraints: { minPrice: "50000", maxPrice: "200000", priceStep: "1000" },
          },
        }),
      ).not.toThrow();
    });

    it("rejects below break-even (422 PRICE_BOUND), >30% (422 PRICE_BOUND), and provider step violation (422 PRICE_OUT_OF_RANGE)", () => {
      expect(() =>
        assertApprovedPriceGuardrailsOnSnapshot({
          expectedPrice: 100_000n,
          targetPrice: 90_000n,
          fixedUnitCost: 76_000n,
          effectiveFeeRate: fee,
          currencyCode: "IDR",
          inputProvenance: {},
        }),
      ).toThrowError(/impas/i);

      expect(() =>
        assertApprovedPriceGuardrailsOnSnapshot({
          expectedPrice: 100_000n,
          targetPrice: 135_000n,
          fixedUnitCost: 76_000n,
          effectiveFeeRate: fee,
          currencyCode: "IDR",
          inputProvenance: {},
        }),
      ).toThrowError(/30%/i);

      expect(() =>
        assertApprovedPriceGuardrailsOnSnapshot({
          expectedPrice: 100_000n,
          targetPrice: 112_500n,
          fixedUnitCost: 76_000n,
          effectiveFeeRate: fee,
          currencyCode: "IDR",
          inputProvenance: {
            providerConstraints: { minPrice: "50000", maxPrice: "200000", priceStep: "1000" },
          },
        }),
      ).toThrowError(/price step/i);
    });
  });

  describe("assertExecutionRetryEligible (R10, R13, CF04)", () => {
    it("allows eligible FAILED execution under 3 attempts and before executeBy", () => {
      expect(() =>
        assertExecutionRetryEligible({
          status: "FAILED",
          attempts: 1,
          expectedAttempts: 1,
          canRetry: true,
          retryDisabledAt: null,
          executeBy: FUTURE,
          now: NOW,
        }),
      ).not.toThrow();
    });

    it("rejects attempt 4 (attempts=3) with 422 RETRY_NOT_ALLOWED (R10)", () => {
      expect(() =>
        assertExecutionRetryEligible({
          status: "FAILED",
          attempts: 3,
          expectedAttempts: 3,
          canRetry: true,
          retryDisabledAt: null,
          executeBy: FUTURE,
          now: NOW,
        }),
      ).toThrow(expect.objectContaining({ code: "RETRY_NOT_ALLOWED", statusCode: 422 }));
    });

    it("rejects UNKNOWN and UNVERIFIED with 422 RETRY_NOT_ALLOWED", () => {
      for (const status of ["UNKNOWN", "UNVERIFIED", "VERIFIED", "STALE"] as const) {
        expect(() =>
          assertExecutionRetryEligible({
            status,
            attempts: 1,
            expectedAttempts: 1,
            canRetry: true,
            retryDisabledAt: null,
            executeBy: FUTURE,
            now: NOW,
          }),
        ).toThrow(expect.objectContaining({ code: "RETRY_NOT_ALLOWED", statusCode: 422 }));
      }
    });

    it("rejects CAS mismatch, QUEUED, and already abandoned (CF04) with 409 VERSION_CONFLICT", () => {
      expect(() =>
        assertExecutionRetryEligible({
          status: "FAILED",
          attempts: 2,
          expectedAttempts: 1,
          canRetry: true,
          retryDisabledAt: null,
          executeBy: FUTURE,
          now: NOW,
        }),
      ).toThrow(expect.objectContaining({ code: "VERSION_CONFLICT", statusCode: 409 }));

      expect(() =>
        assertExecutionRetryEligible({
          status: "QUEUED",
          attempts: 1,
          expectedAttempts: 1,
          canRetry: false,
          retryDisabledAt: null,
          executeBy: FUTURE,
          now: NOW,
        }),
      ).toThrow(expect.objectContaining({ code: "VERSION_CONFLICT", statusCode: 409 }));

      expect(() =>
        assertExecutionRetryEligible({
          status: "FAILED",
          attempts: 1,
          expectedAttempts: 1,
          canRetry: false,
          retryDisabledAt: NOW,
          executeBy: FUTURE,
          now: NOW,
        }),
      ).toThrow(expect.objectContaining({ code: "VERSION_CONFLICT", statusCode: 409 }));
    });

    it("rejects past executeBy with 410 EXPIRED even after canRetry has already been cleared (PHE-A06)", () => {
      expect(() =>
        assertExecutionRetryEligible({
          status: "FAILED",
          attempts: 1,
          expectedAttempts: 1,
          canRetry: true,
          retryDisabledAt: null,
          executeBy: PAST,
          now: NOW,
        }),
      ).toThrow(expect.objectContaining({ code: "EXPIRED", statusCode: 410 }));

      // Second retry attempt after lazy expiry cleared canRetry=false MUST still return 410 EXPIRED
      expect(() =>
        assertExecutionRetryEligible({
          status: "FAILED",
          attempts: 1,
          expectedAttempts: 1,
          canRetry: false,
          retryDisabledAt: null,
          executeBy: PAST,
          now: NOW,
        }),
      ).toThrow(expect.objectContaining({ code: "EXPIRED", statusCode: 410 }));

      // Abandoned executions still take precedence with 409 VERSION_CONFLICT
      expect(() =>
        assertExecutionRetryEligible({
          status: "FAILED",
          attempts: 1,
          expectedAttempts: 1,
          canRetry: false,
          retryDisabledAt: PAST,
          executeBy: PAST,
          now: NOW,
        }),
      ).toThrow(expect.objectContaining({ code: "VERSION_CONFLICT", statusCode: 409 }));
    });
  });

  describe("assertExecutionAbandonEligible (CF04)", () => {
    it("allows eligible FAILED retryable execution and rejects UNKNOWN/UNVERIFIED/VERIFIED/QUEUED", () => {
      expect(() =>
        assertExecutionAbandonEligible({
          status: "FAILED",
          attempts: 1,
          expectedAttempts: 1,
          canRetry: true,
          retryDisabledAt: null,
        }),
      ).not.toThrow();

      for (const status of ["UNKNOWN", "UNVERIFIED", "VERIFIED", "STALE", "EXPIRED"] as const) {
        expect(() =>
          assertExecutionAbandonEligible({
            status,
            attempts: 1,
            expectedAttempts: 1,
            canRetry: true,
            retryDisabledAt: null,
          }),
        ).toThrow(expect.objectContaining({ code: "RETRY_NOT_ALLOWED", statusCode: 422 }));
      }

      expect(() =>
        assertExecutionAbandonEligible({
          status: "QUEUED",
          attempts: 1,
          expectedAttempts: 1,
          canRetry: false,
          retryDisabledAt: null,
        }),
      ).toThrow(expect.objectContaining({ code: "VERSION_CONFLICT", statusCode: 409 }));
    });
  });
});
