import { pathToFileURL } from "node:url";

import { PrismaClient, type CostCompleteness } from "@prisma/client";

import { seedDemoCatalogFixtures } from "./demo-catalog.ts";

/**
 * Data contoh showcase kaya untuk demo di Workspace A (`PART F §9`):
 * - 27 produk aktif lintas 5 kategori UMKM (Makanan & Minuman, Fashion, Skincare, Kerajinan,
 *   Perlengkapan Rumah) dengan 34 listing aktif di Simulator A (fee 19%) & Simulator B (fee 15%).
 * - Mencakup spektrum margin lengkap: sehat (>=20%), sedang (15–19%), tipis/rendah (3–14%),
 *   negatif (<0% akibat diskon/iklan), biaya COMPLETE, biaya ESTIMATED, dan biaya INCOMPLETE (cogs = null).
 * - Multi-marketplace comparison: beberapa produk hadir di kedua toko dengan harga & fee berbeda.
 * - ID eksternal dan harga selaras dengan `apps/simulator/src/fixtures/v1.ts`, jadi
 *   "Ambil data terbaru" memperbarui listing yang sama tanpa membuat duplikasi.
 * - Terpisah dari `demo-catalog.ts` agar integration tests tetap stabil.
 * - 100% idempotent dan hanya diizinkan di `development` / `test`. Modal yang sudah diisi pemilik
 *   tidak pernah ditimpa.
 */
interface ShowcaseCostConfig {
  readonly cogs: bigint | null;
  readonly packaging: bigint | null;
  readonly sellerDiscount?: bigint | null;
  readonly adsPerUnit?: bigint | null;
  readonly returnsPerUnit?: bigint | null;
  readonly otherFixedPerUnit?: bigint | null;
  readonly completeness: CostCompleteness;
  readonly assumptions?: Record<string, string>;
}

interface ShowcaseListingSpec {
  readonly store: "A" | "B";
  readonly externalListingId: string;
  readonly externalVariantId: string | null;
  readonly variantLabel: string | null;
  readonly providerSku: string;
  readonly title: string;
  readonly price: bigint | null;
  readonly stock: string | null;
  /** Jumlah terjual 6 bulan terakhir (paling lama -> bulan lalu), atau `null` bila belum ada riwayat. */
  readonly sold: readonly [number, number, number, number, number, number] | null;
}

interface ShowcaseProductSpec {
  /** SKU stabil produk di Workspace A (kunci idempotency). */
  readonly productSku: string;
  readonly name: string;
  readonly category: string;
  readonly unit: string;
  /** `null` bila biaya produk sudah dikelola `demo-catalog.ts` (mis. `DEMO-KOPI-250`). */
  readonly cost: ShowcaseCostConfig | null;
  readonly listings: readonly ShowcaseListingSpec[];
}

export const SHOWCASE_PRODUCTS: readonly ShowcaseProductSpec[] = [
  // 1. Kopi Arabika Gayo 250g (base product dari demo-catalog.ts: cogs 71k + pkg 5k = 76k; Sim A ~5% vs Sim B ~12.6%)
  {
    productSku: "DEMO-KOPI-250",
    name: "Kopi Arabika Gayo Bubuk 250g (Demo)",
    category: "Makanan & Minuman",
    unit: "pack",
    cost: null,
    listings: [
      {
        store: "A",
        externalListingId: "EXT-SIM-A-KOPI-01",
        externalVariantId: null,
        variantLabel: null,
        providerSku: "SIMA-KOPI-250",
        title: "Kopi Arabika Gayo 250g",
        price: 100_000n,
        stock: "42",
        sold: [23, 31, 25, 35, 32, 40],
      },
      {
        store: "B",
        externalListingId: "EXT-SIM-B-KOPI-01",
        externalVariantId: "VAR-250G",
        variantLabel: "250g Medium Roast",
        providerSku: "SIMB-KOPI-250",
        title: "Kopi Arabika Gayo 250g",
        price: 105_000n,
        stock: "25",
        sold: [13, 19, 16, 22, 19, 25],
      },
    ],
  },
  // 2. Kopi Arabika Gayo 500g (Margin sedang ~17.3% di Sim B)
  {
    productSku: "DEMO-KOPI-500",
    name: "Kopi Arabika Gayo 500g",
    category: "Makanan & Minuman",
    unit: "pack",
    cost: {
      cogs: 126_000n,
      packaging: 6_000n,
      sellerDiscount: 0n,
      adsPerUnit: 0n,
      returnsPerUnit: 0n,
      otherFixedPerUnit: 0n,
      completeness: "COMPLETE",
    },
    listings: [
      {
        store: "B",
        externalListingId: "EXT-SIM-B-KOPI-01",
        externalVariantId: "VAR-500G",
        variantLabel: "500g Medium Roast",
        providerSku: "SIMB-KOPI-500",
        title: "Kopi Arabika Gayo 500g",
        price: 195_000n,
        stock: "12",
        sold: [8, 11, 10, 14, 13, 16],
      },
    ],
  },
  // 3. Kaos Polos Katun Combed 30s Ukuran M (Margin tipis ~8.1% di Sim A)
  {
    productSku: "SIMA-KAOS-M",
    name: "Kaos Polos Katun Combed 30s (Ukuran M)",
    category: "Fashion",
    unit: "pcs",
    cost: {
      cogs: 58_000n,
      packaging: 4_000n,
      sellerDiscount: 0n,
      adsPerUnit: 0n,
      returnsPerUnit: 0n,
      otherFixedPerUnit: 0n,
      completeness: "COMPLETE",
    },
    listings: [
      {
        store: "A",
        externalListingId: "EXT-SIM-A-KAOS-01",
        externalVariantId: "VAR-M",
        variantLabel: "Ukuran M - Hitam",
        providerSku: "SIMA-KAOS-M",
        title: "Kaos Polos Katun Combed 30s (Ukuran M)",
        price: 85_000n,
        stock: "30",
        sold: [34, 46, 37, 50, 49, 60],
      },
    ],
  },
  // 4. Kaos Polos Katun Combed 30s Ukuran L (Margin tipis ~11% di Sim A)
  {
    productSku: "SIMA-KAOS-L",
    name: "Kaos Polos Katun Combed 30s (Ukuran L)",
    category: "Fashion",
    unit: "pcs",
    cost: {
      cogs: 59_000n,
      packaging: 4_000n,
      sellerDiscount: 0n,
      adsPerUnit: 0n,
      returnsPerUnit: 0n,
      otherFixedPerUnit: 0n,
      completeness: "COMPLETE",
    },
    listings: [
      {
        store: "A",
        externalListingId: "EXT-SIM-A-KAOS-01",
        externalVariantId: "VAR-L",
        variantLabel: "Ukuran L - Hitam",
        providerSku: "SIMA-KAOS-L",
        title: "Kaos Polos Katun Combed 30s (Ukuran L)",
        price: 90_000n,
        stock: "20",
        sold: [20, 26, 23, 31, 27, 35],
      },
    ],
  },
  // 5. Madu Hutan 500ml (Multi-store: Sim A ~12.7% vs Sim B ~19.4%)
  {
    productSku: "SIMA-MADU-500",
    name: "Madu Hutan 500ml",
    category: "Makanan & Minuman",
    unit: "botol",
    cost: {
      cogs: 77_000n,
      packaging: 5_000n,
      sellerDiscount: 0n,
      adsPerUnit: 0n,
      returnsPerUnit: 0n,
      otherFixedPerUnit: 0n,
      completeness: "COMPLETE",
    },
    listings: [
      {
        store: "A",
        externalListingId: "EXT-SIM-A-MADU-01",
        externalVariantId: null,
        variantLabel: null,
        providerSku: "SIMA-MADU-500",
        title: "Madu Hutan 500ml",
        price: 120_000n,
        stock: "15",
        sold: [11, 13, 12, 14, 15, 18],
      },
      {
        store: "B",
        externalListingId: "EXT-SIM-B-MADU-01",
        externalVariantId: null,
        variantLabel: null,
        providerSku: "SIMB-MADU-500",
        title: "Madu Hutan 500ml",
        price: 125_000n,
        stock: "20",
        sold: [9, 12, 11, 15, 14, 17],
      },
    ],
  },
  // 6. Serum Vitamin C Lokal 20ml (Margin sehat: Sim A ~21.7% vs Sim B ~27.3%)
  {
    productSku: "SIMA-SERUM-20",
    name: "Serum Vitamin C Lokal 20ml",
    category: "Skincare",
    unit: "botol",
    cost: {
      cogs: 82_000n,
      packaging: 4_000n,
      sellerDiscount: 0n,
      adsPerUnit: 0n,
      returnsPerUnit: 0n,
      otherFixedPerUnit: 0n,
      completeness: "COMPLETE",
    },
    listings: [
      {
        store: "A",
        externalListingId: "EXT-SIM-A-SERUM-01",
        externalVariantId: null,
        variantLabel: null,
        providerSku: "SIMA-SERUM-20",
        title: "Serum Vitamin C Lokal 20ml",
        price: 145_000n,
        stock: "18",
        sold: [12, 17, 13, 20, 18, 22],
      },
      {
        store: "B",
        externalListingId: "EXT-SIM-B-SERUM-01",
        externalVariantId: null,
        variantLabel: null,
        providerSku: "SIMB-SERUM-20",
        title: "Serum Vitamin C Lokal 20ml",
        price: 149_000n,
        stock: "22",
        sold: [10, 14, 15, 18, 20, 24],
      },
    ],
  },
  // 7. Kemeja Linen Kasual UMKM (Multi-store margin tipis: Sim A ~5.6% vs Sim B ~7.9%)
  {
    productSku: "SIMB-KEMEJA-LINEN",
    name: "Kemeja Linen Kasual UMKM",
    category: "Fashion",
    unit: "pcs",
    cost: {
      cogs: 130_000n,
      packaging: 5_000n,
      sellerDiscount: 0n,
      adsPerUnit: 0n,
      returnsPerUnit: 0n,
      otherFixedPerUnit: 0n,
      completeness: "COMPLETE",
    },
    listings: [
      {
        store: "B",
        externalListingId: "EXT-SIM-B-KEMEJA-01",
        externalVariantId: null,
        variantLabel: null,
        providerSku: "SIMB-KEMEJA-LINEN",
        title: "Kemeja Linen Kasual UMKM",
        price: 175_000n,
        stock: "9",
        sold: [12, 18, 16, 20, 18, 24],
      },
      {
        store: "A",
        externalListingId: "EXT-SIM-A-KEMEJA-01",
        externalVariantId: null,
        variantLabel: null,
        providerSku: "SIMA-KEMEJA-LINEN",
        title: "Kemeja Linen Kasual UMKM",
        price: 179_000n,
        stock: "11",
        sold: [8, 10, 9, 12, 11, 13],
      },
    ],
  },
  // 8. Masker Clay Teh Hijau 100g (Margin sehat ~23.9% di Sim B)
  {
    productSku: "SIMB-MASKER-100",
    name: "Masker Clay Teh Hijau 100g",
    category: "Skincare",
    unit: "jar",
    cost: {
      cogs: 45_000n,
      packaging: 3_000n,
      sellerDiscount: 0n,
      adsPerUnit: 0n,
      returnsPerUnit: 0n,
      otherFixedPerUnit: 0n,
      completeness: "COMPLETE",
    },
    listings: [
      {
        store: "B",
        externalListingId: "EXT-SIM-B-MASKER-01",
        externalVariantId: null,
        variantLabel: null,
        providerSku: "SIMB-MASKER-100",
        title: "Masker Clay Teh Hijau 100g",
        price: 78_500n,
        stock: "40",
        sold: [24, 36, 28, 40, 35, 45],
      },
    ],
  },
  // 9. Sambal Roa Manado 180g (Multi-store: Sim A ~8.1% vs Sim B ~18.7% — bagus untuk analisis biaya iklan/fee!)
  {
    productSku: "DEMO-SAMBAL-ROA-180",
    name: "Sambal Roa Manado 180g",
    category: "Makanan & Minuman",
    unit: "jar",
    cost: {
      cogs: 27_000n,
      packaging: 4_000n,
      sellerDiscount: 1_500n,
      adsPerUnit: 2_500n,
      returnsPerUnit: 0n,
      otherFixedPerUnit: 0n,
      completeness: "COMPLETE",
    },
    listings: [
      {
        store: "A",
        externalListingId: "EXT-SIM-A-SAMBAL-01",
        externalVariantId: null,
        variantLabel: null,
        providerSku: "SIMA-SAMBAL-ROA",
        title: "Sambal Roa Manado 180g",
        price: 48_000n,
        stock: "55",
        sold: [42, 48, 45, 56, 60, 68],
      },
      {
        store: "B",
        externalListingId: "EXT-SIM-B-SAMBAL-01",
        externalVariantId: null,
        variantLabel: null,
        providerSku: "SIMB-SAMBAL-ROA",
        title: "Sambal Roa Manado 180g",
        price: 52_000n,
        stock: "35",
        sold: [18, 22, 20, 25, 28, 32],
      },
    ],
  },
  // 10. Granola Matcha Almond 300g (ESTIMATED cost — margin sehat ~24.2% di Sim A)
  {
    productSku: "DEMO-GRANOLA-300",
    name: "Granola Matcha Almond 300g",
    category: "Makanan & Minuman",
    unit: "pouch",
    cost: {
      cogs: 48_000n,
      packaging: 4_500n,
      sellerDiscount: 0n,
      adsPerUnit: 3_000n,
      returnsPerUnit: 0n,
      otherFixedPerUnit: 1_000n,
      completeness: "ESTIMATED",
      assumptions: {
        adsPerUnit: "Estimasi biaya iklan Rp3.000/pouch dari rata-rata kampanye bulan lalu",
      },
    },
    listings: [
      {
        store: "A",
        externalListingId: "EXT-SIM-A-GRANOLA-01",
        externalVariantId: null,
        variantLabel: null,
        providerSku: "SIMA-GRANOLA-300",
        title: "Granola Matcha Almond 300g",
        price: 99_000n,
        stock: "28",
        sold: [15, 18, 17, 21, 23, 26],
      },
    ],
  },
  // 11. Teh Melati Artisan 100g (Margin sehat ~31.3% di Sim B)
  {
    productSku: "DEMO-TEH-MELATI-100",
    name: "Teh Melati Artisan 100g",
    category: "Makanan & Minuman",
    unit: "kaleng",
    cost: {
      cogs: 36_000n,
      packaging: 6_500n,
      sellerDiscount: 0n,
      adsPerUnit: 2_000n,
      returnsPerUnit: 0n,
      otherFixedPerUnit: 500n,
      completeness: "COMPLETE",
    },
    listings: [
      {
        store: "B",
        externalListingId: "EXT-SIM-B-TEH-01",
        externalVariantId: null,
        variantLabel: null,
        providerSku: "SIMB-TEH-MELATI",
        title: "Teh Melati Artisan 100g",
        price: 84_000n,
        stock: "34",
        sold: [14, 16, 15, 19, 21, 25],
      },
    ],
  },
  // 12. Keripik Tempe Truffle 120g (Multi-store: Sim A ~15.2% vs Sim B ~22.5%)
  {
    productSku: "DEMO-TEMPE-TRUFFLE",
    name: "Keripik Tempe Truffle 120g",
    category: "Makanan & Minuman",
    unit: "pouch",
    cost: {
      cogs: 21_000n,
      packaging: 3_000n,
      sellerDiscount: 0n,
      adsPerUnit: 1_000n,
      returnsPerUnit: 0n,
      otherFixedPerUnit: 0n,
      completeness: "COMPLETE",
    },
    listings: [
      {
        store: "A",
        externalListingId: "EXT-SIM-A-TEMPE-01",
        externalVariantId: null,
        variantLabel: null,
        providerSku: "SIMA-TEMPE-120",
        title: "Keripik Tempe Truffle 120g",
        price: 38_000n,
        stock: "75",
        sold: [45, 52, 50, 62, 58, 70],
      },
      {
        store: "B",
        externalListingId: "EXT-SIM-B-TEMPE-01",
        externalVariantId: null,
        variantLabel: null,
        providerSku: "SIMB-TEMPE-120",
        title: "Keripik Tempe Truffle 120g",
        price: 40_000n,
        stock: "50",
        sold: [22, 26, 25, 30, 32, 38],
      },
    ],
  },
  // 13. Cokelat Batang Flores 70% 80g (Margin tipis ~9.2% di Sim A karena HPP kakao naik)
  {
    productSku: "DEMO-COKELAT-FLORES",
    name: "Cokelat Batang Flores 70% 80g",
    category: "Makanan & Minuman",
    unit: "bar",
    cost: {
      cogs: 36_000n,
      packaging: 3_500n,
      sellerDiscount: 0n,
      adsPerUnit: 1_500n,
      returnsPerUnit: 0n,
      otherFixedPerUnit: 500n,
      completeness: "COMPLETE",
    },
    listings: [
      {
        store: "A",
        externalListingId: "EXT-SIM-A-COKELAT-01",
        externalVariantId: null,
        variantLabel: null,
        providerSku: "SIMA-COKELAT-80",
        title: "Cokelat Batang Flores 70% 80g",
        price: 58_000n,
        stock: "36",
        sold: [18, 24, 21, 26, 29, 31],
      },
    ],
  },
  // 14. Paket Bundling Kopi + Tumbler Promo (MARGIN NEGATIF ~ -5.7% di Sim A!)
  {
    productSku: "DEMO-BUNDLING-KOPI",
    name: "Paket Bundling Kopi + Tumbler Promo",
    category: "Makanan & Minuman",
    unit: "set",
    cost: {
      cogs: 118_000n,
      packaging: 9_000n,
      sellerDiscount: 10_000n,
      adsPerUnit: 6_000n,
      returnsPerUnit: 0n,
      otherFixedPerUnit: 0n,
      completeness: "COMPLETE",
    },
    listings: [
      {
        store: "A",
        externalListingId: "EXT-SIM-A-BUNDLE-01",
        externalVariantId: null,
        variantLabel: null,
        providerSku: "SIMA-BUNDLE-KOPI",
        title: "Paket Bundling Kopi + Tumbler Promo",
        price: 165_000n,
        stock: "14",
        sold: [6, 9, 11, 14, 16, 19],
      },
    ],
  },
  // 15. Hijab Pashmina Ceruty Premium (ESTIMATED cost — margin tipis ~11.8% di Sim A)
  {
    productSku: "DEMO-HIJAB-PASHMINA",
    name: "Hijab Pashmina Ceruty Premium",
    category: "Fashion",
    unit: "pcs",
    cost: {
      cogs: 36_000n,
      packaging: 2_500n,
      sellerDiscount: 2_000n,
      adsPerUnit: 3_500n,
      returnsPerUnit: 1_000n,
      otherFixedPerUnit: 0n,
      completeness: "ESTIMATED",
      assumptions: {
        returnsPerUnit: "Perkiraan biaya retur rata-rata Rp1.000/pcs",
      },
    },
    listings: [
      {
        store: "A",
        externalListingId: "EXT-SIM-A-HIJAB-01",
        externalVariantId: null,
        variantLabel: null,
        providerSku: "SIMA-HIJAB-CERUTY",
        title: "Hijab Pashmina Ceruty Premium",
        price: 65_000n,
        stock: "60",
        sold: [30, 38, 35, 44, 48, 55],
      },
    ],
  },
  // 16. Celana Chino Slim Promo (MARGIN NEGATIF ~ -2.9% di Sim A akibat diskon penjual + ads!)
  {
    productSku: "DEMO-CHINO-SLIM",
    name: "Celana Chino Slim Promo",
    category: "Fashion",
    unit: "pcs",
    cost: {
      cogs: 105_000n,
      packaging: 5_000n,
      sellerDiscount: 12_000n,
      adsPerUnit: 8_000n,
      returnsPerUnit: 0n,
      otherFixedPerUnit: 0n,
      completeness: "COMPLETE",
    },
    listings: [
      {
        store: "A",
        externalListingId: "EXT-SIM-A-CHINO-01",
        externalVariantId: null,
        variantLabel: null,
        providerSku: "SIMA-CHINO-SLIM",
        title: "Celana Chino Slim Promo",
        price: 155_000n,
        stock: "16",
        sold: [10, 12, 15, 18, 20, 22],
      },
    ],
  },
  // 17. Kaus Kaki Katun 3-Pack (ESTIMATED cost — margin tipis ~13.0% di Sim B)
  {
    productSku: "DEMO-KAUSKAKI-3PK",
    name: "Kaus Kaki Katun 3-Pack",
    category: "Fashion",
    unit: "pack",
    cost: {
      cogs: 27_000n,
      packaging: 2_000n,
      sellerDiscount: 0n,
      adsPerUnit: 2_500n,
      returnsPerUnit: 0n,
      otherFixedPerUnit: 500n,
      completeness: "ESTIMATED",
      assumptions: {
        adsPerUnit: "Estimasi biaya iklan Rp2.500/pack",
      },
    },
    listings: [
      {
        store: "B",
        externalListingId: "EXT-SIM-B-KAUSKAKI-01",
        externalVariantId: null,
        variantLabel: null,
        providerSku: "SIMB-KAUSKAKI-3PK",
        title: "Kaus Kaki Katun 3-Pack",
        price: 44_500n,
        stock: "80",
        sold: [28, 34, 30, 38, 42, 46],
      },
    ],
  },
  // 18. Tote Bag Kanvas Premium (Margin sehat ~28.1% di Sim B)
  {
    productSku: "DEMO-TOTEBAG-PREM",
    name: "Tote Bag Kanvas Premium",
    category: "Fashion",
    unit: "pcs",
    cost: {
      cogs: 54_000n,
      packaging: 4_500n,
      sellerDiscount: 0n,
      adsPerUnit: 3_500n,
      returnsPerUnit: 0n,
      otherFixedPerUnit: 0n,
      completeness: "COMPLETE",
    },
    listings: [
      {
        store: "B",
        externalListingId: "EXT-SIM-B-TOTEPREM-01",
        externalVariantId: null,
        variantLabel: null,
        providerSku: "SIMB-TOTE-PREM",
        title: "Tote Bag Kanvas Premium",
        price: 109_000n,
        stock: "24",
        sold: [12, 15, 14, 18, 20, 23],
      },
    ],
  },
  // 19. Sabun Batang Organik Oat 90g (Margin sehat ~32.2% di Sim A)
  {
    productSku: "DEMO-SABUN-OAT",
    name: "Sabun Batang Organik Oat 90g",
    category: "Skincare",
    unit: "pcs",
    cost: {
      cogs: 19_000n,
      packaging: 3_000n,
      sellerDiscount: 0n,
      adsPerUnit: 1_500n,
      returnsPerUnit: 0n,
      otherFixedPerUnit: 500n,
      completeness: "COMPLETE",
    },
    listings: [
      {
        store: "A",
        externalListingId: "EXT-SIM-A-SABUN-01",
        externalVariantId: null,
        variantLabel: null,
        providerSku: "SIMA-SABUN-OAT",
        title: "Sabun Batang Organik Oat 90g",
        price: 49_000n,
        stock: "65",
        sold: [25, 30, 28, 34, 38, 44],
      },
    ],
  },
  // 20. Minyak Kemiri Alami 100ml (Margin sehat ~29.6% di Sim B)
  {
    productSku: "DEMO-KEMIRI-100",
    name: "Minyak Kemiri Alami 100ml",
    category: "Skincare",
    unit: "botol",
    cost: {
      cogs: 35_000n,
      packaging: 4_000n,
      sellerDiscount: 0n,
      adsPerUnit: 2_500n,
      returnsPerUnit: 0n,
      otherFixedPerUnit: 500n,
      completeness: "COMPLETE",
    },
    listings: [
      {
        store: "B",
        externalListingId: "EXT-SIM-B-KEMIRI-01",
        externalVariantId: null,
        variantLabel: null,
        providerSku: "SIMB-KEMIRI-100",
        title: "Minyak Kemiri Alami 100ml",
        price: 75_500n,
        stock: "30",
        sold: [16, 20, 18, 22, 24, 29],
      },
    ],
  },
  // 21. Lip Balm Madu Alami 15g (Margin sehat ~35.4% di Sim A, tanpa riwayat penjualan -> null != 0!)
  {
    productSku: "DEMO-LIPBALM-MADU",
    name: "Lip Balm Madu Alami 15g",
    category: "Skincare",
    unit: "tube",
    cost: {
      cogs: 16_000n,
      packaging: 2_500n,
      sellerDiscount: 0n,
      adsPerUnit: 1_000n,
      returnsPerUnit: 0n,
      otherFixedPerUnit: 500n,
      completeness: "COMPLETE",
    },
    listings: [
      {
        store: "A",
        externalListingId: "EXT-SIM-A-LIPBALM-01",
        externalVariantId: null,
        variantLabel: null,
        providerSku: "SIMA-LIPBALM-15",
        title: "Lip Balm Madu Alami 15g",
        price: 44_000n,
        stock: "48",
        sold: null,
      },
    ],
  },
  // 22. Lilin Aromaterapi Lavender 150g (Margin sehat ~27.8% di Sim A)
  {
    productSku: "DEMO-LILIN-LAVENDER",
    name: "Lilin Aromaterapi Lavender 150g",
    category: "Perlengkapan Rumah",
    unit: "jar",
    cost: {
      cogs: 42_000n,
      packaging: 6_500n,
      sellerDiscount: 0n,
      adsPerUnit: 3_000n,
      returnsPerUnit: 1_000n,
      otherFixedPerUnit: 0n,
      completeness: "COMPLETE",
    },
    listings: [
      {
        store: "A",
        externalListingId: "EXT-SIM-A-LILIN-01",
        externalVariantId: null,
        variantLabel: null,
        providerSku: "SIMA-LILIN-LAV",
        title: "Lilin Aromaterapi Lavender 150g",
        price: 99_000n,
        stock: "26",
        sold: [14, 18, 17, 21, 24, 28],
      },
    ],
  },
  // 23. Tumbler Stainless 500ml (Multi-store sedang: Sim A ~16.6% vs Sim B ~19.1%)
  {
    productSku: "DEMO-TUMBLER-500",
    name: "Tumbler Stainless 500ml",
    category: "Perlengkapan Rumah",
    unit: "pcs",
    cost: {
      cogs: 79_000n,
      packaging: 5_000n,
      sellerDiscount: 0n,
      adsPerUnit: 3_000n,
      returnsPerUnit: 0n,
      otherFixedPerUnit: 0n,
      completeness: "COMPLETE",
    },
    listings: [
      {
        store: "A",
        externalListingId: "EXT-SIM-A-TUMBLER-01",
        externalVariantId: null,
        variantLabel: null,
        providerSku: "SIMA-TUMBLER-500",
        title: "Tumbler Stainless 500ml",
        price: 135_000n,
        stock: "32",
        sold: [19, 23, 21, 27, 26, 31],
      },
      {
        store: "B",
        externalListingId: "EXT-SIM-B-TUMBLER-01",
        externalVariantId: null,
        variantLabel: null,
        providerSku: "SIMB-TUMBLER-500",
        title: "Tumbler Stainless 500ml",
        price: 132_000n,
        stock: "24",
        sold: [11, 14, 13, 17, 16, 20],
      },
    ],
  },
  // 24. Dompet Kulit Sintetis Jahit Tangan (Margin sedang ~18.6% di Sim B)
  {
    productSku: "DEMO-DOMPET-KULIT",
    name: "Dompet Kulit Sintetis Jahit Tangan",
    category: "Kerajinan",
    unit: "pcs",
    cost: {
      cogs: 68_000n,
      packaging: 5_000n,
      sellerDiscount: 0n,
      adsPerUnit: 3_000n,
      returnsPerUnit: 0n,
      otherFixedPerUnit: 1_000n,
      completeness: "COMPLETE",
    },
    listings: [
      {
        store: "B",
        externalListingId: "EXT-SIM-B-DOMPET-01",
        externalVariantId: null,
        variantLabel: null,
        providerSku: "SIMB-DOMPET-KULIT",
        title: "Dompet Kulit Sintetis Jahit Tangan",
        price: 116_000n,
        stock: "19",
        sold: [10, 12, 11, 15, 14, 18],
      },
    ],
  },
  // 25. Tas Kanvas Tenun Kerajinan Lokal (INCOMPLETE cost: cogs = null — sengaja untuk uji null != 0!)
  {
    productSku: "SIMA-TOTE-TENUN",
    name: "Tas Kanvas Tenun Kerajinan Lokal",
    category: "Kerajinan",
    unit: "pcs",
    cost: {
      cogs: null,
      packaging: 6_000n,
      completeness: "INCOMPLETE",
    },
    listings: [
      {
        store: "A",
        externalListingId: "EXT-SIM-A-TOTE-01",
        externalVariantId: null,
        variantLabel: null,
        providerSku: "SIMA-TOTE-TENUN",
        title: "Tas Kanvas Tenun Kerajinan Lokal",
        price: 160_000n,
        stock: null,
        sold: [5, 7, 6, 8, 9, 10],
      },
    ],
  },
  // 26. Syal Batik Cap Kerajinan Cirebon (INCOMPLETE cost: cogs = null!)
  {
    productSku: "SIMB-BATIK-SYAL",
    name: "Syal Batik Cap Kerajinan Cirebon",
    category: "Kerajinan",
    unit: "pcs",
    cost: {
      cogs: null,
      packaging: 4_500n,
      completeness: "INCOMPLETE",
    },
    listings: [
      {
        store: "B",
        externalListingId: "EXT-SIM-B-BATIK-01",
        externalVariantId: null,
        variantLabel: null,
        providerSku: "SIMB-BATIK-SYAL",
        title: "Syal Batik Cap Kerajinan Cirebon",
        price: 135_000n,
        stock: "14",
        sold: [6, 8, 7, 10, 9, 12],
      },
    ],
  },
  // 27. Gelas Keramik Handmade (INCOMPLETE cost: cogs = null!)
  {
    productSku: "DEMO-GELAS-KERAMIK",
    name: "Gelas Keramik Handmade",
    category: "Kerajinan",
    unit: "pcs",
    cost: {
      cogs: null,
      packaging: 7_500n,
      completeness: "INCOMPLETE",
    },
    listings: [
      {
        store: "B",
        externalListingId: "EXT-SIM-B-KERAMIK-01",
        externalVariantId: null,
        variantLabel: null,
        providerSku: "SIMB-GELAS-KERAMIK",
        title: "Gelas Keramik Handmade",
        price: 89_000n,
        stock: "16",
        sold: null,
      },
    ],
  },
];

export async function seedDemoShowcase(existingPrisma?: PrismaClient): Promise<{
  readonly productsReady: number;
  readonly listingsReady: number;
  readonly costsCreated: number;
  readonly salesStatsReady: number;
}> {
  const prisma = existingPrisma ?? new PrismaClient();
  try {
    // Juga menolak lingkungan selain development/test.
    const base = await seedDemoCatalogFixtures(prisma);
    const workspaceId = base.workspaceAId;
    const now = new Date();
    let costsCreated = 0;
    let listingsReady = 0;
    let salesStatsReady = 0;

    for (const productSpec of SHOWCASE_PRODUCTS) {
      const result = await prisma.$transaction(async (tx) => {
        // Resolve product by stable SKU first, or by matching existing listing external IDs (legacy compatibility).
        let product = await tx.product.findFirst({
          where: {
            workspaceId,
            sku: productSpec.productSku,
          },
          select: { id: true },
        });

        if (!product) {
          for (const ls of productSpec.listings) {
            const connId = ls.store === "A" ? base.connectionA1Id : base.connectionA2Id;
            const existingListing = await tx.marketplaceListing.findFirst({
              where: {
                workspaceId,
                connectionId: connId,
                externalListingId: ls.externalListingId,
                externalVariantId: ls.externalVariantId,
              },
              select: { productId: true },
            });
            if (existingListing) {
              product = { id: existingListing.productId };
              break;
            }
          }
        }

        if (!product) {
          product = await tx.product.create({
            data: {
              workspaceId,
              name: productSpec.name,
              sku: productSpec.productSku,
              category: productSpec.category,
              unit: productSpec.unit,
              attributes: { syntheticFixture: true, showcaseSeed: true },
              version: 1,
              status: "ACTIVE",
            },
            select: { id: true },
          });
        }

        let costCreated = false;
        if (productSpec.cost) {
          const latest = await tx.productCost.findFirst({
            where: { workspaceId, productId: product.id },
            orderBy: { version: "desc" },
            select: { version: true, cogs: true },
          });
          // Never overwrite owner-entered COGS; seed only when product has no cost version yet
          // or when promoting an incomplete placeholder to a complete/estimated showcase cost.
          const shouldCreateCost =
            !latest || (latest.cogs === null && productSpec.cost.cogs !== null);
          if (shouldCreateCost) {
            await tx.productCost.create({
              data: {
                workspaceId,
                productId: product.id,
                version: (latest?.version ?? 0) + 1,
                cogs: productSpec.cost.cogs,
                packaging: productSpec.cost.packaging,
                sellerDiscount: productSpec.cost.sellerDiscount ?? null,
                adsPerUnit: productSpec.cost.adsPerUnit ?? null,
                returnsPerUnit: productSpec.cost.returnsPerUnit ?? null,
                otherFixedPerUnit: productSpec.cost.otherFixedPerUnit ?? null,
                completeness: productSpec.cost.completeness,
                source: {
                  ...(productSpec.cost.cogs !== null ? { cogs: "OWNER_INPUT" } : {}),
                  ...(productSpec.cost.packaging !== null ? { packaging: "OWNER_INPUT" } : {}),
                  synthetic: true,
                },
                assumptions: productSpec.cost.assumptions ?? {},
                currencyCode: "IDR",
                createdBy: base.ownerAId,
              },
            });
            costCreated = true;
          }
        }

        let listingCount = 0;
        let salesCount = 0;
        for (const ls of productSpec.listings) {
          const connectionId = ls.store === "A" ? base.connectionA1Id : base.connectionA2Id;
          let listing = await tx.marketplaceListing.findFirst({
            where: {
              workspaceId,
              connectionId,
              externalListingId: ls.externalListingId,
              externalVariantId: ls.externalVariantId,
            },
            select: { id: true },
          });
          if (!listing) {
            listing = await tx.marketplaceListing.create({
              data: {
                workspaceId,
                connectionId,
                productId: product.id,
                externalListingId: ls.externalListingId,
                externalVariantId: ls.externalVariantId,
                variantLabel: ls.variantLabel,
                providerSku: ls.providerSku,
                title: ls.title,
                price: ls.price,
                currencyCode: "IDR",
                stockSnapshot: ls.stock,
                status: "ACTIVE",
                version: 1,
                freshness: "FRESH",
                observedAt: now,
                syncedAt: now,
              },
              select: { id: true },
            });
          }
          listingCount += 1;

          if (ls.sold) {
            for (const [index, units] of ls.sold.entries()) {
              const monthsAgo = ls.sold.length - index;
              const periodStart = new Date(
                Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - monthsAgo, 1),
              );
              const periodEnd = new Date(
                Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - monthsAgo + 1, 0),
              );
              await tx.listingSalesStat.upsert({
                where: {
                  workspaceId_listingId_periodStart_periodEnd_periodType: {
                    workspaceId,
                    listingId: listing.id,
                    periodStart,
                    periodEnd,
                    periodType: "MONTH",
                  },
                },
                update: {},
                create: {
                  workspaceId,
                  listingId: listing.id,
                  periodStart,
                  periodEnd,
                  periodType: "MONTH",
                  units,
                  source: "DEMO_SEED",
                  observedAt: now,
                },
              });
              salesCount += 1;
            }
          }
        }

        return { costCreated, listingCount, salesCount };
      });

      if (result.costCreated) costsCreated += 1;
      listingsReady += result.listingCount;
      salesStatsReady += result.salesCount;
    }

    return {
      productsReady: SHOWCASE_PRODUCTS.length,
      listingsReady,
      costsCreated,
      salesStatsReady,
    };
  } finally {
    if (!existingPrisma) await prisma.$disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  seedDemoShowcase()
    .then((summary) => {
      console.log(
        `Seeded showcase demo data (${summary.productsReady} products, ${summary.listingsReady} listings, ${summary.costsCreated} costs created, ${summary.salesStatsReady} monthly sales stats ready).`,
      );
    })
    .catch((err: unknown) => {
      console.error(`Demo showcase seed failed: ${err instanceof Error ? err.message : "Unknown"}`);
      process.exitCode = 1;
    });
}
