import { pathToFileURL } from "node:url";

import { PrismaClient } from "@prisma/client";

import { seedDemoCatalogFixtures } from "./demo-catalog.ts";

/**
 * Data contoh tambahan untuk demo di Workspace A: modal beberapa produk dan jumlah terjual enam
 * bulan terakhir, supaya potensi untung dan grafik Beranda bisa dihitung backend. ID eksternal dan
 * harga sama dengan fixture simulator v1, jadi "Ambil data terbaru" memperbarui harga yang sama,
 * bukan membuat salinan.
 *
 * Terpisah dari `demo-catalog.ts` karena integration test bergantung pada isi seed itu. Semua nilai
 * sintetis. Aman dijalankan berulang: modal yang sudah diisi pemilik tidak pernah ditimpa. Tas,
 * syal, dan produk tanpa harga sengaja dibiarkan tanpa modal (biaya kosong bukan nol).
 */
interface ShowcaseItem {
  readonly store: "A" | "B";
  readonly externalListingId: string;
  readonly externalVariantId: string | null;
  readonly variantLabel: string | null;
  readonly sku: string;
  readonly name: string;
  readonly category: string;
  readonly price: bigint;
  readonly stock: string;
  /** Null: modal produk ini sudah diurus `demo-catalog.ts`. */
  readonly cost: { readonly cogs: bigint; readonly packaging: bigint } | null;
  /** Jumlah terjual enam bulan terakhir, dari yang paling lama sampai bulan lalu. */
  readonly sold: readonly [number, number, number, number, number, number];
}

const SHOWCASE_ITEMS: readonly ShowcaseItem[] = [
  {
    store: "A",
    externalListingId: "EXT-SIM-A-KOPI-01",
    externalVariantId: null,
    variantLabel: null,
    sku: "SIMA-KOPI-250",
    name: "Kopi Arabika Gayo 250g",
    category: "Makanan & Minuman",
    price: 100_000n,
    stock: "42",
    cost: null,
    sold: [23, 31, 25, 35, 32, 40],
  },
  {
    store: "B",
    externalListingId: "EXT-SIM-B-KOPI-01",
    externalVariantId: "VAR-250G",
    variantLabel: "250g Medium Roast",
    sku: "SIMB-KOPI-250",
    name: "Kopi Arabika Gayo 250g",
    category: "Makanan & Minuman",
    price: 105_000n,
    stock: "25",
    cost: null,
    sold: [13, 19, 16, 22, 19, 25],
  },
  {
    store: "A",
    externalListingId: "EXT-SIM-A-KAOS-01",
    externalVariantId: "VAR-M",
    variantLabel: "Ukuran M - Hitam",
    sku: "SIMA-KAOS-M",
    name: "Kaos Polos Katun Combed 30s (Ukuran M)",
    category: "Fashion",
    price: 85_000n,
    stock: "30",
    cost: { cogs: 58_000n, packaging: 4_000n },
    sold: [34, 46, 37, 50, 49, 60],
  },
  {
    store: "A",
    externalListingId: "EXT-SIM-A-KAOS-01",
    externalVariantId: "VAR-L",
    variantLabel: "Ukuran L - Hitam",
    sku: "SIMA-KAOS-L",
    name: "Kaos Polos Katun Combed 30s (Ukuran L)",
    category: "Fashion",
    price: 90_000n,
    stock: "20",
    cost: { cogs: 59_000n, packaging: 4_000n },
    sold: [20, 26, 23, 31, 27, 35],
  },
  {
    store: "A",
    externalListingId: "EXT-SIM-A-MADU-01",
    externalVariantId: null,
    variantLabel: null,
    sku: "SIMA-MADU-500",
    name: "Madu Hutan 500ml",
    category: "Makanan & Minuman",
    price: 120_000n,
    stock: "15",
    cost: { cogs: 77_000n, packaging: 5_000n },
    sold: [11, 13, 12, 14, 15, 18],
  },
  {
    store: "A",
    externalListingId: "EXT-SIM-A-SERUM-01",
    externalVariantId: null,
    variantLabel: null,
    sku: "SIMA-SERUM-20",
    name: "Serum Vitamin C Lokal 20ml",
    category: "Skincare",
    price: 145_000n,
    stock: "18",
    cost: { cogs: 82_000n, packaging: 4_000n },
    sold: [12, 17, 13, 20, 18, 22],
  },
  {
    store: "B",
    externalListingId: "EXT-SIM-B-KEMEJA-01",
    externalVariantId: null,
    variantLabel: null,
    sku: "SIMB-KEMEJA-LINEN",
    name: "Kemeja Linen Kasual UMKM",
    category: "Fashion",
    price: 175_000n,
    stock: "9",
    cost: { cogs: 130_000n, packaging: 5_000n },
    sold: [12, 18, 16, 20, 18, 24],
  },
  {
    store: "B",
    externalListingId: "EXT-SIM-B-MASKER-01",
    externalVariantId: null,
    variantLabel: null,
    sku: "SIMB-MASKER-100",
    name: "Masker Clay Teh Hijau 100g",
    category: "Skincare",
    price: 78_500n,
    stock: "40",
    cost: { cogs: 45_000n, packaging: 3_000n },
    sold: [24, 36, 28, 40, 35, 45],
  },
];

export async function seedDemoShowcase(existingPrisma?: PrismaClient): Promise<{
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

    for (const item of SHOWCASE_ITEMS) {
      const connectionId = item.store === "A" ? base.connectionA1Id : base.connectionA2Id;
      const created = await prisma.$transaction(async (tx) => {
        let listing = await tx.marketplaceListing.findFirst({
          where: {
            workspaceId,
            connectionId,
            externalListingId: item.externalListingId,
            externalVariantId: item.externalVariantId,
          },
          select: { id: true, productId: true },
        });
        if (!listing) {
          const product = await tx.product.create({
            data: {
              workspaceId,
              name: item.name,
              sku: item.sku,
              category: item.category,
              unit: "pcs",
              attributes: { syntheticFixture: true },
              version: 1,
              status: "ACTIVE",
            },
            select: { id: true },
          });
          listing = await tx.marketplaceListing.create({
            data: {
              workspaceId,
              connectionId,
              productId: product.id,
              externalListingId: item.externalListingId,
              externalVariantId: item.externalVariantId,
              variantLabel: item.variantLabel,
              providerSku: item.sku,
              title: item.name,
              price: item.price,
              currencyCode: "IDR",
              stockSnapshot: item.stock,
              status: "ACTIVE",
              version: 1,
              freshness: "FRESH",
              observedAt: now,
              syncedAt: now,
            },
            select: { id: true, productId: true },
          });
        }

        let costCreated = false;
        if (item.cost) {
          const latest = await tx.productCost.findFirst({
            where: { workspaceId, productId: listing.productId },
            orderBy: { version: "desc" },
            select: { version: true, cogs: true },
          });
          if (!latest || latest.cogs === null) {
            await tx.productCost.create({
              data: {
                workspaceId,
                productId: listing.productId,
                version: (latest?.version ?? 0) + 1,
                cogs: item.cost.cogs,
                packaging: item.cost.packaging,
                completeness: "COMPLETE",
                source: { cogs: "OWNER_INPUT", packaging: "OWNER_INPUT", synthetic: true },
                assumptions: {},
                currencyCode: "IDR",
                createdBy: base.ownerAId,
              },
            });
            costCreated = true;
          }
        }

        for (const [index, units] of item.sold.entries()) {
          const monthsAgo = item.sold.length - index;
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
        }
        return costCreated;
      });
      if (created) costsCreated += 1;
    }

    return {
      costsCreated,
      salesStatsReady: SHOWCASE_ITEMS.reduce((sum, item) => sum + item.sold.length, 0),
    };
  } finally {
    if (!existingPrisma) await prisma.$disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  seedDemoShowcase()
    .then((summary) => {
      console.log(
        `Seeded showcase demo data (${summary.costsCreated} costs created, ${summary.salesStatsReady} monthly sales stats ready).`,
      );
    })
    .catch((err: unknown) => {
      console.error(`Demo showcase seed failed: ${err instanceof Error ? err.message : "Unknown"}`);
      process.exitCode = 1;
    });
}
