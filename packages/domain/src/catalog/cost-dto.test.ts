import { describe, expect, it } from "vitest";

import {
  LISTING_RESERVATION_HOLDER_TYPES,
  LISTING_RESERVATION_REASONS,
  LISTING_RESERVATION_RELEASE_REASONS,
} from "../enums/domain-enums";
import { productCostDtoSchema, toProductCostDto, type ProductCostRecord } from "./cost-dto";

describe("DG-2.1 canonical ProductCost DTO & DG-2.3 ListingReservation enums", () => {
  it("serializes all 6 canonical cost components faithfully and preserves null without coercing to 0", () => {
    const record: ProductCostRecord = {
      id: "11111111-1111-4111-8111-111111111111",
      workspaceId: "22222222-2222-4222-8222-222222222222",
      productId: "33333333-3333-4333-8333-333333333333",
      version: 3,
      cogs: 71_000n,
      packaging: 5_000n,
      sellerDiscount: 0n,
      adsPerUnit: null,
      returnsPerUnit: null,
      otherFixedPerUnit: 0n,
      completeness: "COMPLETE",
      source: { cogs: "OWNER_INPUT", packaging: "OWNER_INPUT" },
      assumptions: {},
      currencyCode: "IDR",
      createdBy: "44444444-4444-4444-8444-444444444444",
      createdAt: new Date("2026-12-20T10:00:00.000Z"),
    };

    const dto = toProductCostDto(record);
    expect(dto).toEqual({
      version: 3,
      completeness: "COMPLETE",
      cogs: "71000",
      packaging: "5000",
      sellerDiscount: "0",
      adsPerUnit: null,
      returnsPerUnit: null,
      otherFixedPerUnit: "0",
      source: { cogs: "OWNER_INPUT", packaging: "OWNER_INPUT" },
      assumptions: {},
      currencyCode: "IDR",
      createdAt: "2026-12-20T10:00:00.000Z",
    });

    expect(productCostDtoSchema.safeParse(dto).success).toBe(true);
    expect(toProductCostDto(null)).toBeNull();
  });

  it("rejects superseded ADR-006 pre-erratum field names (handling/shipping/otherCost) via strict schema", () => {
    const legacyShape = {
      version: 1,
      completeness: "COMPLETE",
      cogs: "71000",
      packaging: "5000",
      sellerDiscount: "0",
      adsPerUnit: null,
      returnsPerUnit: null,
      otherFixedPerUnit: "0",
      handling: "1000",
      source: {},
      assumptions: {},
      currencyCode: "IDR",
      createdAt: "2026-12-20T10:00:00.000Z",
    };

    expect(productCostDtoSchema.safeParse(legacyShape).success).toBe(false);
  });

  it("exposes DG-2.3 single-source ListingReservation holder, reason, and release reason enums", () => {
    expect(LISTING_RESERVATION_HOLDER_TYPES).toEqual(["PROPOSAL", "EXECUTION"]);
    expect(LISTING_RESERVATION_REASONS).toContain("PENDING_PROPOSAL");
    expect(LISTING_RESERVATION_REASONS).toContain("UNKNOWN_RECONCILING");
    expect(LISTING_RESERVATION_REASONS).toContain("UNVERIFIED_QUARANTINE");
    expect(LISTING_RESERVATION_REASONS).toContain("FAILED_RETRYABLE");
    expect(LISTING_RESERVATION_RELEASE_REASONS).toContain("VERIFIED");
    expect(LISTING_RESERVATION_RELEASE_REASONS).toContain("ABANDONED");
    expect(LISTING_RESERVATION_RELEASE_REASONS).toContain("RESET_DEMO");
  });
});
