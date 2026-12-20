import type { PrismaClient } from "@prisma/client";
import { isAppError } from "@carilaba/domain";
import { describe, expect, it, vi } from "vitest";

import {
  PrismaMarketplaceListingRepository,
  PrismaProductRepository,
  toCurrencyCode,
} from "./catalog-repositories";

describe("catalog-repositories currency integrity and row mappers", () => {
  it('accepts "IDR" and CHAR(n) trailing-space-padded "IDR"', () => {
    expect(toCurrencyCode("IDR")).toBe("IDR");
    expect(toCurrencyCode("IDR ")).toBe("IDR");
    expect(toCurrencyCode("IDR   ")).toBe("IDR");
  });

  it("rejects non-IDR and malformed currency values with safe AppError without leaking raw input", () => {
    const invalidInputs = [
      "USD",
      "SGD",
      "EUR",
      "",
      "   ",
      "idr",
      " IDR",
      "ID ",
      "IDR_SENSITIVE_SECRET_123",
    ];

    for (const raw of invalidInputs) {
      let caught: unknown = null;
      try {
        toCurrencyCode(raw);
      } catch (error) {
        caught = error;
      }

      expect(isAppError(caught)).toBe(true);
      if (isAppError(caught)) {
        expect(caught.code).toBe("INTERNAL_ERROR");
        expect(caught.statusCode).toBe(500);
        expect(caught.category).toBe("PERSISTENCE");
        const publicJson = JSON.stringify(caught.toPublicBody());
        if (raw.trim().length > 0) {
          expect(caught.message).not.toContain(raw);
          expect(caught.message).not.toContain(raw.trim());
          expect(publicJson).not.toContain(raw.trim());
        }
        expect(publicJson).not.toMatch(/SELECT|product_costs|marketplace_listings|CHAR\(3\)/i);
      }
    }
  });

  it("preserves valid ProductCost mapping and rejects invalid currency_code in ProductCost rows", async () => {
    const baseCostRow = {
      id: "cost-1",
      workspaceId: "ws-1",
      productId: "prod-1",
      version: 1,
      cogs: 71_000n,
      packaging: 5_000n,
      sellerDiscount: 0n,
      adsPerUnit: null,
      returnsPerUnit: null,
      otherFixedPerUnit: 0n,
      completeness: "COMPLETE" as const,
      source: { cogs: "OWNER_INPUT" },
      assumptions: {},
      currencyCode: "IDR",
      createdBy: "user-1",
      createdAt: new Date("2026-12-20T00:00:00.000Z"),
    };

    const findFirst = vi
      .fn()
      .mockResolvedValueOnce(baseCostRow)
      .mockResolvedValueOnce({ ...baseCostRow, currencyCode: "USD" });

    const mockPrisma = {
      productCost: { findFirst },
    } as unknown as PrismaClient;

    const repo = new PrismaProductRepository(mockPrisma);

    const valid = await repo.findLatestCost("ws-1", "prod-1");
    expect(valid).toMatchObject({
      id: "cost-1",
      workspaceId: "ws-1",
      productId: "prod-1",
      cogs: 71_000n,
      adsPerUnit: null,
      currencyCode: "IDR",
    });

    await expect(repo.findLatestCost("ws-1", "prod-1")).rejects.toMatchObject({
      name: "AppError",
      code: "INTERNAL_ERROR",
      statusCode: 500,
      category: "PERSISTENCE",
    });
  });

  it("preserves valid MarketplaceListing mapping and rejects invalid currency_code in listing rows", async () => {
    const baseListingRow = {
      id: "listing-1",
      workspaceId: "ws-1",
      connectionId: "conn-1",
      productId: "prod-1",
      externalListingId: "EXT-1",
      externalVariantId: null,
      variantLabel: null,
      providerSku: "SKU-1",
      title: "Kopi Arabika 250g",
      price: 100_000n,
      currencyCode: "IDR",
      status: "ACTIVE" as const,
      version: 1,
      freshness: "FRESH" as const,
      observedAt: new Date("2026-12-20T00:00:00.000Z"),
      updatedAt: new Date("2026-12-20T00:00:00.000Z"),
    };

    const findUnique = vi
      .fn()
      .mockResolvedValueOnce(baseListingRow)
      .mockResolvedValueOnce({ ...baseListingRow, currencyCode: "SGD" });

    const mockPrisma = {
      marketplaceListing: { findUnique },
    } as unknown as PrismaClient;

    const repo = new PrismaMarketplaceListingRepository(mockPrisma);

    const valid = await repo.findById("ws-1", "listing-1");
    expect(valid).toMatchObject({
      id: "listing-1",
      workspaceId: "ws-1",
      price: 100_000n,
      currencyCode: "IDR",
    });

    await expect(repo.findById("ws-1", "listing-1")).rejects.toMatchObject({
      name: "AppError",
      code: "INTERNAL_ERROR",
      statusCode: 500,
      category: "PERSISTENCE",
    });
  });
});
