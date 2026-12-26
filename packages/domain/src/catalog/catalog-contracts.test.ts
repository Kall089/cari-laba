import { describe, expect, it } from "vitest";

import { PROVIDER_CAPABILITIES, type ProviderCapability } from "../enums/domain-enums";
import { isAppError } from "../errors/app-error";
import {
  assertNoDuplicateExternalListings,
  buildExternalListingCompositeKey,
  computeCatalogListingProfitability,
  connectionCapabilitiesDtoSchema,
  listConnectionsQuerySchema,
  listProductsQuerySchema,
  mapCapabilitiesToApiDto,
  MAX_NESTED_LISTINGS_PER_PRODUCT,
  parseCanonicalProvider,
  resolveProductMatchForSyncedListing,
  toConnectionDto,
  toProductCatalogItemDto,
  validateNormalizedCatalogListing,
  validateProductMasterInput,
  type CatalogNestedListingRecord,
  type SyncedMarketplaceListingItem,
} from "./catalog-contracts";

describe("CORE-03 catalog domain contracts, mappers, and anti-ambiguity rules", () => {
  it("maps domain ProviderCapability[] exhaustively and deterministically to API boolean DTO (DG-3.1)", () => {
    expect(mapCapabilitiesToApiDto([])).toEqual({
      readProducts: false,
      readPrice: false,
      writePrice: false,
      readOrders: false,
      readStock: false,
      writeStock: false,
    });

    expect(mapCapabilitiesToApiDto(["LIST_PRODUCTS", "GET_PRICE", "UPDATE_PRICE"])).toEqual({
      readProducts: true,
      readPrice: true,
      writePrice: true,
      readOrders: false,
      readStock: false,
      writeStock: false,
    });

    // Every enum value in PROVIDER_CAPABILITIES must map cleanly and keep writeStock=false in MVP Inti
    const allMapped = mapCapabilitiesToApiDto(PROVIDER_CAPABILITIES);
    expect(connectionCapabilitiesDtoSchema.parse(allMapped)).toEqual({
      readProducts: true,
      readPrice: true,
      writePrice: true,
      readOrders: true,
      readStock: true,
      writeStock: false,
    });

    // Reject unknown runtime capability without silently turning it into true
    expect(() =>
      mapCapabilitiesToApiDto(["WRITE_STOCK" as unknown as ProviderCapability]),
    ).toThrow();
  });

  it("enforces canonical lowercase kebab-case provider format (DG-3.2) without leaking raw input", () => {
    expect(parseCanonicalProvider("simulator-a")).toBe("simulator-a");
    expect(parseCanonicalProvider("simulator-b")).toBe("simulator-b");

    for (const invalid of ["SIMULATOR_A", "SIMULATOR_B", "sim-a", "shopee", "SECRET_PROV_123"]) {
      let caught: unknown = null;
      try {
        parseCanonicalProvider(invalid);
      } catch (err) {
        caught = err;
      }
      expect(isAppError(caught)).toBe(true);
      if (isAppError(caught)) {
        expect(caught.code).toBe("INTERNAL_ERROR");
        expect(caught.category).toBe("PERSISTENCE");
        expect(JSON.stringify(caught.toPublicBody())).not.toContain(invalid);
      }
    }
  });

  it("validates diverse non-fashion UMKM categories & units (V01-V08) and rejects malformed SKU/attributes", () => {
    const umkmFixtures = [
      {
        name: "Kopi Arabika Gayo 250g",
        sku: "KOPI-GAYO-250",
        category: "Makanan & Minuman",
        unit: "pack",
      },
      { name: "Sambal Roa Manado 150ml", sku: "SMBL-ROA-150", category: "Kuliner", unit: "jar" },
      {
        name: "Sabun Herbal Sereh",
        sku: "SBN-SRH-01",
        category: "Kesehatan & Kecantikan",
        unit: "batang",
      },
      { name: "Tas Anyaman Rotan", sku: "RTN-TAS-M", category: "Kerajinan", unit: "pcs" },
      { name: "Pupuk Organik Cair 1L", sku: "PPK-ORG-1L", category: "Pertanian", unit: "botol" },
      { name: "Jasa Jahit Custom", sku: null, category: "Jasa", unit: "layanan" },
      { name: "Kabel USB-C 2m", sku: "ELK-USBC-2M", category: "Elektronik", unit: "unit" },
      { name: "Beras Pandan Wangi 5kg", sku: "BRS-PW-5KG", category: "Sembako", unit: "karung" },
    ];

    for (const fixture of umkmFixtures) {
      const validated = validateProductMasterInput({
        ...fixture,
        attributes: { synthetic: true },
      });
      expect(validated.name).toBe(fixture.name);
      expect(validated.unit).toBe(fixture.unit);
      expect(validated.category).toBe(fixture.category);
    }

    expect(() => validateProductMasterInput({ name: "   " })).toThrow();
    expect(() => validateProductMasterInput({ name: "Produk", sku: "SKU WITH SPACE" })).toThrow();
  });

  it("enforces ADR-003 external listing uniqueness (null vs non-null variant), IDR currency fail-closed, and rejects duplicate sync items", () => {
    const now = new Date("2026-12-20T10:00:00.000Z");
    const baseItem: SyncedMarketplaceListingItem = {
      externalListingId: "EXT-001",
      externalVariantId: null,
      variantLabel: null,
      providerSku: "KOPI-250",
      title: "Kopi Arabika 250g",
      price: 100_000n,
      currencyCode: "IDR",
      stockSnapshot: "15.000",
      status: "ACTIVE",
      observedAt: now,
    };

    expect(validateNormalizedCatalogListing(baseItem).currencyCode).toBe("IDR");
    expect(buildExternalListingCompositeKey("EXT-001", null)).not.toBe(
      buildExternalListingCompositeKey("EXT-001", "VAR-1"),
    );

    // Same externalListingId with null vs non-null variant are distinct
    expect(() =>
      assertNoDuplicateExternalListings([baseItem, { ...baseItem, externalVariantId: "VAR-250G" }]),
    ).not.toThrow();

    // Duplicate (externalListingId, null) MUST be rejected
    expect(() => assertNoDuplicateExternalListings([baseItem, { ...baseItem }])).toThrow();

    // Non-IDR currency MUST be rejected fail-closed
    expect(() =>
      validateNormalizedCatalogListing({
        ...baseItem,
        currencyCode: "USD" as unknown as "IDR",
      }),
    ).toThrow();

    // Non-positive price MUST be rejected (missing price must be null, never 0)
    expect(() => validateNormalizedCatalogListing({ ...baseItem, price: 0n })).toThrow();
    expect(validateNormalizedCatalogListing({ ...baseItem, price: null }).price).toBeNull();

    // Negative stock snapshot rejected
    expect(() => validateNormalizedCatalogListing({ ...baseItem, stockSnapshot: "-1" })).toThrow();
  });

  it("rejects ambiguous SKU or product name auto-merge while preserving exact unique SKU and existing mappings", () => {
    const products = [
      { id: "p-1", sku: "KOPI-250", name: "Kopi Gayo 250g", status: "ACTIVE" as const },
      { id: "p-2", sku: "DUP-SKU", name: "Produk A", status: "ACTIVE" as const },
      { id: "p-3", sku: "DUP-SKU", name: "Produk B", status: "ACTIVE" as const },
      { id: "p-4", sku: null, name: "Madu Hutan 500ml", status: "ACTIVE" as const },
    ];

    // Existing mapping always wins
    expect(
      resolveProductMatchForSyncedListing({
        existingMappedProductId: "p-1",
        providerSku: "DIFFERENT",
        title: "Anything",
        workspaceProducts: products,
      }),
    ).toEqual({ kind: "EXISTING_LISTING_MAPPING", productId: "p-1" });

    // Exact unique active SKU matches safely
    expect(
      resolveProductMatchForSyncedListing({
        existingMappedProductId: null,
        providerSku: "kopi-250",
        title: "Kopi Gayo 250g Toko B",
        workspaceProducts: products,
      }),
    ).toEqual({ kind: "EXACT_UNIQUE_SKU", productId: "p-1" });

    // Multiple products sharing SKU -> AMBIGUOUS (no auto-merge!)
    expect(
      resolveProductMatchForSyncedListing({
        existingMappedProductId: null,
        providerSku: "DUP-SKU",
        title: "Produk Baru",
        workspaceProducts: products,
      }),
    ).toEqual({ kind: "AMBIGUOUS", reason: "MULTIPLE_SKU_MATCHES" });

    // Name collision without SKU match -> AMBIGUOUS (never auto-merge by name!)
    expect(
      resolveProductMatchForSyncedListing({
        existingMappedProductId: null,
        providerSku: "NEW-SKU-99",
        title: "  madu   hutan 500ml ",
        workspaceProducts: products,
      }),
    ).toEqual({ kind: "AMBIGUOUS", reason: "AMBIGUOUS_NAME_MATCH" });

    // Truly new product creates new master Product
    expect(
      resolveProductMatchForSyncedListing({
        existingMappedProductId: null,
        providerSku: "BRAND-NEW-01",
        title: "Teh Hijau Premium 100g",
        workspaceProducts: products,
      }),
    ).toEqual({ kind: "CREATE_NEW_PRODUCT" });
  });

  it("enforces strict query schemas (rejecting client workspaceId tampering) and 10-listing nested cap DTO formatting (DG-3.4)", () => {
    expect(
      listProductsQuerySchema.safeParse({
        workspaceId: "00000000-0000-4000-8000-000000000001",
      }).success,
    ).toBe(false);

    expect(
      listConnectionsQuerySchema.safeParse({
        provider: "SIMULATOR_A",
      }).success,
    ).toBe(false);

    expect(
      listConnectionsQuerySchema.parse({
        provider: "simulator-a",
        status: "CONNECTED",
        limit: "25",
      }),
    ).toEqual({
      provider: "simulator-a",
      status: "CONNECTED",
      limit: 25,
    });

    const listings: CatalogNestedListingRecord[] = Array.from({ length: 12 }, (_, idx) => ({
      id: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, "0")}`,
      workspaceId: "00000000-0000-4000-8000-000000000099",
      connectionId: "00000000-0000-4000-8000-000000000088",
      productId: "00000000-0000-4000-8000-000000000077",
      provider: "simulator-a",
      externalListingId: `EXT-${String(idx + 1).padStart(2, "0")}`,
      externalVariantId: null,
      variantLabel: null,
      providerSku: null,
      title: `Listing ${idx + 1}`,
      price: 100_000n,
      currencyCode: "IDR",
      stockSnapshot: "10.000",
      status: "ACTIVE",
      freshness: "FRESH",
      observedAt: new Date("2026-12-20T00:00:00.000Z"),
      requiresReconciliation: false,
    }));

    const productDto = toProductCatalogItemDto(
      {
        id: "00000000-0000-4000-8000-000000000077",
        workspaceId: "00000000-0000-4000-8000-000000000099",
        name: "Kopi Arabika 250g",
        sku: "KOPI-250",
        category: "Makanan & Minuman",
        unit: "pack",
        status: "ACTIVE",
      },
      null,
      { listings, hasMoreListings: true },
    );

    expect(productDto.cost).toBeNull();
    expect(productDto.listings).toHaveLength(MAX_NESTED_LISTINGS_PER_PRODUCT);
    expect(productDto.hasMoreListings).toBe(true);

    const connDto = toConnectionDto({
      id: "00000000-0000-4000-8000-000000000088",
      workspaceId: "00000000-0000-4000-8000-000000000099",
      provider: "simulator-b",
      externalShopId: "sim-b-shop-1",
      displayName: "Toko B",
      isSimulator: true,
      status: "CONNECTED",
      capabilities: ["LIST_PRODUCTS", "GET_PRICE"],
      lastSyncedAt: new Date("2026-12-20T00:00:00.000Z"),
      lastSyncErrorCode: null,
      createdAt: new Date("2026-12-20T00:00:00.000Z"),
      updatedAt: new Date("2026-12-20T00:00:00.000Z"),
    });
    expect(connDto.provider).toBe("simulator-b");
    expect(connDto.capabilities).toEqual({
      readProducts: true,
      readPrice: true,
      writePrice: false,
      readOrders: false,
      readStock: false,
      writeStock: false,
    });
  });

  it("computes backend-authoritative listing profitability and exposes feeRate/category filters (PHF-UX-03 / PHF-UX-04)", () => {
    expect(listProductsQuerySchema.parse({ category: "Makanan & Minuman" }).category).toBe(
      "Makanan & Minuman",
    );

    const completeCost = {
      id: "00000000-0000-4000-8000-000000000001",
      workspaceId: "00000000-0000-4000-8000-000000000099",
      productId: "00000000-0000-4000-8000-000000000077",
      version: 1,
      cogs: 70_000n,
      packaging: 5_000n,
      sellerDiscount: 0n,
      adsPerUnit: 5_000n,
      returnsPerUnit: 0n,
      otherFixedPerUnit: 0n,
      completeness: "COMPLETE" as const,
      source: { cogs: "OWNER_INPUT" },
      assumptions: {},
      currencyCode: "IDR" as const,
      createdBy: null,
      createdAt: new Date("2026-12-20T00:00:00.000Z"),
    };

    const baseListing: CatalogNestedListingRecord = {
      id: "00000000-0000-4000-8000-000000000055",
      workspaceId: "00000000-0000-4000-8000-000000000099",
      connectionId: "00000000-0000-4000-8000-000000000088",
      productId: "00000000-0000-4000-8000-000000000077",
      provider: "simulator-a",
      externalListingId: "EXT-PROF-1",
      externalVariantId: null,
      variantLabel: null,
      providerSku: null,
      title: "Kopi Arabika",
      price: 100_000n,
      currencyCode: "IDR",
      stockSnapshot: "10.000",
      status: "ACTIVE",
      freshness: "FRESH",
      observedAt: new Date("2026-12-20T00:00:00.000Z"),
      requiresReconciliation: false,
    };

    const okProfit = computeCatalogListingProfitability(baseListing, completeCost, "0.10");
    expect(okProfit.eligible).toBe(true);
    expect(okProfit.effectiveFeeRate).toBe("0.1");
    expect(okProfit.contributionPerUnit).toBe("10000");
    expect(okProfit.margin).toBe("0.1");
    expect(okProfit.breakEvenPrice).toBe("88889");
    expect(okProfit.exclusionReason).toBeNull();

    // Missing cost is NEVER coerced to 0
    const missingCostProfit = computeCatalogListingProfitability(baseListing, null, "0.10");
    expect(missingCostProfit.eligible).toBe(false);
    expect(missingCostProfit.contributionPerUnit).toBeNull();
    expect(missingCostProfit.margin).toBeNull();
    expect(missingCostProfit.exclusionReason).toBe("cost_incomplete");

    const connWithFee = toConnectionDto({
      id: "00000000-0000-4000-8000-000000000088",
      workspaceId: "00000000-0000-4000-8000-000000000099",
      provider: "simulator-a",
      externalShopId: "sim-a-shop-1",
      displayName: "Toko A",
      isSimulator: true,
      status: "CONNECTED",
      feeRate: "0.085",
      simulatorFailMode: "NORMAL",
      simulatorFailListingId: null,
      capabilities: ["LIST_PRODUCTS", "GET_PRICE", "UPDATE_PRICE"],
      lastSyncedAt: new Date("2026-12-20T00:00:00.000Z"),
      lastSyncErrorCode: null,
      createdAt: new Date("2026-12-20T00:00:00.000Z"),
      updatedAt: new Date("2026-12-20T00:00:00.000Z"),
    });
    expect(connWithFee.feeRate).toBe("0.085");
    expect(connWithFee.simulatorFailMode).toBe("NORMAL");
  });
});
