import { createHash } from "node:crypto";

import type {
  SimulatorFaultMode,
  SimulatorListingRecord,
  SimulatorListingStatus,
  WireProvider,
} from "../types.ts";

export const FIXTURE_VERSION = "v1";

export interface FixtureListingTemplate {
  readonly externalListingId: string;
  readonly externalVariantId: string | null;
  readonly variantLabel: string | null;
  readonly sku: string | null;
  readonly title: string;
  readonly category: string;
  readonly price: string | null;
  readonly currency: "IDR";
  readonly stock: string | null;
  readonly minPrice: string;
  readonly maxPrice: string;
  readonly priceStep: string;
  readonly status: SimulatorListingStatus;
}

const SIM_A_BOUNDS = {
  minPrice: "10000",
  maxPrice: "10000000",
  priceStep: "1000",
} as const;

const SIM_B_BOUNDS = {
  minPrice: "5000",
  maxPrice: "5000000",
  priceStep: "500",
} as const;

/**
 * Canonical deterministic synthetic UMKM fixtures v1 (DG-4.3).
 * - Compatible with demo-catalog.ts external IDs (EXT-SIM-A-KOPI-01, EXT-SIM-B-KOPI-01/VAR-250G, EXT-SIM-A-MADU-01).
 * - Covers diverse UMKM categories: F&B, Fashion, Kerajinan, Skincare.
 * - Includes single-variant, multi-variant, provider-specific price bounds, and null price/stock edge cases (SIM-23).
 * - Strictly synthetic (zero PII or real credentials).
 */
const FIXTURE_TEMPLATES_V1: Readonly<Record<WireProvider, readonly FixtureListingTemplate[]>> = {
  "sim-a": [
    {
      externalListingId: "EXT-SIM-A-KOPI-01",
      externalVariantId: null,
      variantLabel: null,
      sku: "SIMA-KOPI-250",
      title: "Kopi Arabika Gayo 250g",
      category: "Makanan & Minuman",
      price: "100000",
      currency: "IDR",
      stock: "42",
      ...SIM_A_BOUNDS,
      status: "ACTIVE",
    },
    {
      externalListingId: "EXT-SIM-A-MADU-01",
      externalVariantId: null,
      variantLabel: null,
      sku: "SIMA-MADU-500",
      title: "Madu Hutan 500ml",
      category: "Makanan & Minuman",
      price: "120000",
      currency: "IDR",
      stock: "15",
      ...SIM_A_BOUNDS,
      status: "ACTIVE",
    },
    {
      externalListingId: "EXT-SIM-A-KAOS-01",
      externalVariantId: "VAR-M",
      variantLabel: "Ukuran M - Hitam",
      sku: "SIMA-KAOS-M",
      title: "Kaos Polos Katun Combed 30s (Ukuran M)",
      category: "Fashion",
      price: "85000",
      currency: "IDR",
      stock: "30",
      ...SIM_A_BOUNDS,
      status: "ACTIVE",
    },
    {
      externalListingId: "EXT-SIM-A-KAOS-01",
      externalVariantId: "VAR-L",
      variantLabel: "Ukuran L - Hitam",
      sku: "SIMA-KAOS-L",
      title: "Kaos Polos Katun Combed 30s (Ukuran L)",
      category: "Fashion",
      price: "90000",
      currency: "IDR",
      stock: "20",
      ...SIM_A_BOUNDS,
      status: "ACTIVE",
    },
    {
      externalListingId: "EXT-SIM-A-SERUM-01",
      externalVariantId: null,
      variantLabel: null,
      sku: "SIMA-SERUM-20",
      title: "Serum Vitamin C Lokal 20ml",
      category: "Skincare",
      price: "145000",
      currency: "IDR",
      stock: "18",
      ...SIM_A_BOUNDS,
      status: "ACTIVE",
    },
    {
      externalListingId: "EXT-SIM-A-TOTE-01",
      externalVariantId: null,
      variantLabel: null,
      sku: "SIMA-TOTE-TENUN",
      title: "Tas Kanvas Tenun Kerajinan Lokal",
      category: "Kerajinan",
      price: "160000",
      currency: "IDR",
      stock: null,
      ...SIM_A_BOUNDS,
      status: "ACTIVE",
    },
    {
      externalListingId: "EXT-SIM-A-NULLPRICE-01",
      externalVariantId: null,
      variantLabel: null,
      sku: "SIMA-EDISI-KHUSUS",
      title: "Kopi Edisi Khusus (Harga Belum Diatur)",
      category: "Makanan & Minuman",
      price: null,
      currency: "IDR",
      stock: null,
      ...SIM_A_BOUNDS,
      status: "ACTIVE",
    },
    {
      externalListingId: "EXT-SIM-A-KEMEJA-01",
      externalVariantId: null,
      variantLabel: null,
      sku: "SIMA-KEMEJA-LINEN",
      title: "Kemeja Linen Kasual UMKM",
      category: "Fashion",
      price: "179000",
      currency: "IDR",
      stock: "11",
      ...SIM_A_BOUNDS,
      status: "ACTIVE",
    },
    {
      externalListingId: "EXT-SIM-A-SAMBAL-01",
      externalVariantId: null,
      variantLabel: null,
      sku: "SIMA-SAMBAL-ROA",
      title: "Sambal Roa Manado 180g",
      category: "Makanan & Minuman",
      price: "48000",
      currency: "IDR",
      stock: "55",
      ...SIM_A_BOUNDS,
      status: "ACTIVE",
    },
    {
      externalListingId: "EXT-SIM-A-GRANOLA-01",
      externalVariantId: null,
      variantLabel: null,
      sku: "SIMA-GRANOLA-300",
      title: "Granola Matcha Almond 300g",
      category: "Makanan & Minuman",
      price: "99000",
      currency: "IDR",
      stock: "28",
      ...SIM_A_BOUNDS,
      status: "ACTIVE",
    },
    {
      externalListingId: "EXT-SIM-A-TEMPE-01",
      externalVariantId: null,
      variantLabel: null,
      sku: "SIMA-TEMPE-120",
      title: "Keripik Tempe Truffle 120g",
      category: "Makanan & Minuman",
      price: "38000",
      currency: "IDR",
      stock: "75",
      ...SIM_A_BOUNDS,
      status: "ACTIVE",
    },
    {
      externalListingId: "EXT-SIM-A-COKELAT-01",
      externalVariantId: null,
      variantLabel: null,
      sku: "SIMA-COKELAT-80",
      title: "Cokelat Batang Flores 70% 80g",
      category: "Makanan & Minuman",
      price: "58000",
      currency: "IDR",
      stock: "36",
      ...SIM_A_BOUNDS,
      status: "ACTIVE",
    },
    {
      externalListingId: "EXT-SIM-A-BUNDLE-01",
      externalVariantId: null,
      variantLabel: null,
      sku: "SIMA-BUNDLE-KOPI",
      title: "Paket Bundling Kopi + Tumbler Promo",
      category: "Makanan & Minuman",
      price: "165000",
      currency: "IDR",
      stock: "14",
      ...SIM_A_BOUNDS,
      status: "ACTIVE",
    },
    {
      externalListingId: "EXT-SIM-A-HIJAB-01",
      externalVariantId: null,
      variantLabel: null,
      sku: "SIMA-HIJAB-CERUTY",
      title: "Hijab Pashmina Ceruty Premium",
      category: "Fashion",
      price: "65000",
      currency: "IDR",
      stock: "60",
      ...SIM_A_BOUNDS,
      status: "ACTIVE",
    },
    {
      externalListingId: "EXT-SIM-A-CHINO-01",
      externalVariantId: null,
      variantLabel: null,
      sku: "SIMA-CHINO-SLIM",
      title: "Celana Chino Slim Promo",
      category: "Fashion",
      price: "155000",
      currency: "IDR",
      stock: "16",
      ...SIM_A_BOUNDS,
      status: "ACTIVE",
    },
    {
      externalListingId: "EXT-SIM-A-SABUN-01",
      externalVariantId: null,
      variantLabel: null,
      sku: "SIMA-SABUN-OAT",
      title: "Sabun Batang Organik Oat 90g",
      category: "Skincare",
      price: "49000",
      currency: "IDR",
      stock: "65",
      ...SIM_A_BOUNDS,
      status: "ACTIVE",
    },
    {
      externalListingId: "EXT-SIM-A-LIPBALM-01",
      externalVariantId: null,
      variantLabel: null,
      sku: "SIMA-LIPBALM-15",
      title: "Lip Balm Madu Alami 15g",
      category: "Skincare",
      price: "44000",
      currency: "IDR",
      stock: "48",
      ...SIM_A_BOUNDS,
      status: "ACTIVE",
    },
    {
      externalListingId: "EXT-SIM-A-LILIN-01",
      externalVariantId: null,
      variantLabel: null,
      sku: "SIMA-LILIN-LAV",
      title: "Lilin Aromaterapi Lavender 150g",
      category: "Perlengkapan Rumah",
      price: "99000",
      currency: "IDR",
      stock: "26",
      ...SIM_A_BOUNDS,
      status: "ACTIVE",
    },
    {
      externalListingId: "EXT-SIM-A-TUMBLER-01",
      externalVariantId: null,
      variantLabel: null,
      sku: "SIMA-TUMBLER-500",
      title: "Tumbler Stainless 500ml",
      category: "Perlengkapan Rumah",
      price: "135000",
      currency: "IDR",
      stock: "32",
      ...SIM_A_BOUNDS,
      status: "ACTIVE",
    },
  ],
  "sim-b": [
    {
      externalListingId: "EXT-SIM-B-KOPI-01",
      externalVariantId: "VAR-250G",
      variantLabel: "250g Medium Roast",
      sku: "SIMB-KOPI-250",
      title: "Kopi Arabika Gayo 250g",
      category: "Makanan & Minuman",
      price: "105000",
      currency: "IDR",
      stock: "25",
      ...SIM_B_BOUNDS,
      status: "ACTIVE",
    },
    {
      externalListingId: "EXT-SIM-B-KOPI-01",
      externalVariantId: "VAR-500G",
      variantLabel: "500g Medium Roast",
      sku: "SIMB-KOPI-500",
      title: "Kopi Arabika Gayo 500g",
      category: "Makanan & Minuman",
      price: "195000",
      currency: "IDR",
      stock: "12",
      ...SIM_B_BOUNDS,
      status: "ACTIVE",
    },
    {
      externalListingId: "EXT-SIM-B-BATIK-01",
      externalVariantId: null,
      variantLabel: null,
      sku: "SIMB-BATIK-SYAL",
      title: "Syal Batik Cap Kerajinan Cirebon",
      category: "Kerajinan",
      price: "135000",
      currency: "IDR",
      stock: "14",
      ...SIM_B_BOUNDS,
      status: "ACTIVE",
    },
    {
      externalListingId: "EXT-SIM-B-MASKER-01",
      externalVariantId: null,
      variantLabel: null,
      sku: "SIMB-MASKER-100",
      title: "Masker Clay Teh Hijau 100g",
      category: "Skincare",
      price: "78500",
      currency: "IDR",
      stock: "40",
      ...SIM_B_BOUNDS,
      status: "ACTIVE",
    },
    {
      externalListingId: "EXT-SIM-B-KEMEJA-01",
      externalVariantId: null,
      variantLabel: null,
      sku: "SIMB-KEMEJA-LINEN",
      title: "Kemeja Linen Kasual UMKM",
      category: "Fashion",
      price: "175000",
      currency: "IDR",
      stock: "9",
      ...SIM_B_BOUNDS,
      status: "ACTIVE",
    },
    {
      externalListingId: "EXT-SIM-B-DRAFT-01",
      externalVariantId: null,
      variantLabel: null,
      sku: "SIMB-DRAFT-01",
      title: "Produk Arsip Contoh (Belum Aktif)",
      category: "Kerajinan",
      price: null,
      currency: "IDR",
      stock: null,
      ...SIM_B_BOUNDS,
      status: "INACTIVE",
    },
    {
      externalListingId: "EXT-SIM-B-MADU-01",
      externalVariantId: null,
      variantLabel: null,
      sku: "SIMB-MADU-500",
      title: "Madu Hutan 500ml",
      category: "Makanan & Minuman",
      price: "125000",
      currency: "IDR",
      stock: "20",
      ...SIM_B_BOUNDS,
      status: "ACTIVE",
    },
    {
      externalListingId: "EXT-SIM-B-SERUM-01",
      externalVariantId: null,
      variantLabel: null,
      sku: "SIMB-SERUM-20",
      title: "Serum Vitamin C Lokal 20ml",
      category: "Skincare",
      price: "149000",
      currency: "IDR",
      stock: "22",
      ...SIM_B_BOUNDS,
      status: "ACTIVE",
    },
    {
      externalListingId: "EXT-SIM-B-SAMBAL-01",
      externalVariantId: null,
      variantLabel: null,
      sku: "SIMB-SAMBAL-ROA",
      title: "Sambal Roa Manado 180g",
      category: "Makanan & Minuman",
      price: "52000",
      currency: "IDR",
      stock: "35",
      ...SIM_B_BOUNDS,
      status: "ACTIVE",
    },
    {
      externalListingId: "EXT-SIM-B-TEH-01",
      externalVariantId: null,
      variantLabel: null,
      sku: "SIMB-TEH-MELATI",
      title: "Teh Melati Artisan 100g",
      category: "Makanan & Minuman",
      price: "84000",
      currency: "IDR",
      stock: "34",
      ...SIM_B_BOUNDS,
      status: "ACTIVE",
    },
    {
      externalListingId: "EXT-SIM-B-TEMPE-01",
      externalVariantId: null,
      variantLabel: null,
      sku: "SIMB-TEMPE-120",
      title: "Keripik Tempe Truffle 120g",
      category: "Makanan & Minuman",
      price: "40000",
      currency: "IDR",
      stock: "50",
      ...SIM_B_BOUNDS,
      status: "ACTIVE",
    },
    {
      externalListingId: "EXT-SIM-B-KAUSKAKI-01",
      externalVariantId: null,
      variantLabel: null,
      sku: "SIMB-KAUSKAKI-3PK",
      title: "Kaus Kaki Katun 3-Pack",
      category: "Fashion",
      price: "44500",
      currency: "IDR",
      stock: "80",
      ...SIM_B_BOUNDS,
      status: "ACTIVE",
    },
    {
      externalListingId: "EXT-SIM-B-TOTEPREM-01",
      externalVariantId: null,
      variantLabel: null,
      sku: "SIMB-TOTE-PREM",
      title: "Tote Bag Kanvas Premium",
      category: "Fashion",
      price: "109000",
      currency: "IDR",
      stock: "24",
      ...SIM_B_BOUNDS,
      status: "ACTIVE",
    },
    {
      externalListingId: "EXT-SIM-B-KEMIRI-01",
      externalVariantId: null,
      variantLabel: null,
      sku: "SIMB-KEMIRI-100",
      title: "Minyak Kemiri Alami 100ml",
      category: "Skincare",
      price: "75500",
      currency: "IDR",
      stock: "30",
      ...SIM_B_BOUNDS,
      status: "ACTIVE",
    },
    {
      externalListingId: "EXT-SIM-B-TUMBLER-01",
      externalVariantId: null,
      variantLabel: null,
      sku: "SIMB-TUMBLER-500",
      title: "Tumbler Stainless 500ml",
      category: "Perlengkapan Rumah",
      price: "132000",
      currency: "IDR",
      stock: "24",
      ...SIM_B_BOUNDS,
      status: "ACTIVE",
    },
    {
      externalListingId: "EXT-SIM-B-DOMPET-01",
      externalVariantId: null,
      variantLabel: null,
      sku: "SIMB-DOMPET-KULIT",
      title: "Dompet Kulit Sintetis Jahit Tangan",
      category: "Kerajinan",
      price: "116000",
      currency: "IDR",
      stock: "19",
      ...SIM_B_BOUNDS,
      status: "ACTIVE",
    },
    {
      externalListingId: "EXT-SIM-B-KERAMIK-01",
      externalVariantId: null,
      variantLabel: null,
      sku: "SIMB-GELAS-KERAMIK",
      title: "Gelas Keramik Handmade",
      category: "Kerajinan",
      price: "89000",
      currency: "IDR",
      stock: "16",
      ...SIM_B_BOUNDS,
      status: "ACTIVE",
    },
  ],
};

export function getFixtureTemplatesV1(provider: WireProvider): readonly FixtureListingTemplate[] {
  return FIXTURE_TEMPLATES_V1[provider];
}

export function buildListingCompositeKey(
  externalListingId: string,
  externalVariantId: string | null,
): string {
  return `${externalListingId}::${externalVariantId ?? ""}`;
}

export function compareListingsCanonical(
  a: Pick<SimulatorListingRecord, "externalListingId" | "externalVariantId">,
  b: Pick<SimulatorListingRecord, "externalListingId" | "externalVariantId">,
): number {
  const idCmp = a.externalListingId.localeCompare(b.externalListingId, "en");
  if (idCmp !== 0) {
    return idCmp;
  }
  return (a.externalVariantId ?? "").localeCompare(b.externalVariantId ?? "", "en");
}

/**
 * Computes deterministic canonical SHA-256 fixtureDigest per ADR-005 §4.8:
 * sorted (externalListingId, externalVariantId, price) + faultMode + resetEpoch.
 */
export function computeFixtureDigest(input: {
  readonly listings: readonly Pick<
    SimulatorListingRecord,
    "externalListingId" | "externalVariantId" | "price"
  >[];
  readonly faultMode: SimulatorFaultMode;
  readonly resetEpoch: number;
}): string {
  const sortedListings = [...input.listings].sort(compareListingsCanonical).map((item) => ({
    externalListingId: item.externalListingId,
    externalVariantId: item.externalVariantId ?? null,
    price: item.price ?? null,
  }));

  const canonical = JSON.stringify({
    fixtureVersion: FIXTURE_VERSION,
    resetEpoch: input.resetEpoch,
    faultMode: input.faultMode,
    listings: sortedListings,
  });

  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

function canonicalizeForHash(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalizeForHash);
  }
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    sorted[key] = canonicalizeForHash((value as Record<string, unknown>)[key]);
  }
  return sorted;
}

export function computeCanonicalPayloadHash(payload: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonicalizeForHash(payload)), "utf8")
    .digest("hex");
}
