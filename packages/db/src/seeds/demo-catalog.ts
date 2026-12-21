import { pathToFileURL } from "node:url";

import { PrismaClient } from "@prisma/client";

const ALLOWED_SEED_ENVIRONMENTS = new Set(["development", "test"]);

export interface DemoCatalogSeedSummary {
  readonly workspaceAId: string;
  readonly workspaceBId: string;
  readonly ownerAId: string;
  readonly ownerBId: string;
  readonly connectionA1Id: string;
  readonly connectionA2Id: string;
  readonly connectionB1Id: string;
  readonly productA1Id: string;
  readonly productA2Id: string;
  readonly productB1Id: string;
  readonly listingA1Id: string;
  readonly listingA2Id: string;
  readonly listingB1Id: string;
  readonly connectionsSeeded: number;
  readonly productsSeeded: number;
  readonly listingsSeeded: number;
}

const DEMO_OWNER_A_EMAIL = "owner-a@demo.carilaba.local";
const DEMO_OWNER_B_EMAIL = "owner-b@demo.carilaba.local";

function assertAllowedSeedEnvironment(): void {
  const nodeEnv = process.env.NODE_ENV ?? "";
  if (!ALLOWED_SEED_ENVIRONMENTS.has(nodeEnv)) {
    throw new Error(
      `Refusing to execute demo catalog seed outside development/test environments (NODE_ENV="${nodeEnv || "unset"}").`,
    );
  }
}

async function resolveOwnerWorkspace(
  prisma: PrismaClient,
  emailNormalized: string,
): Promise<{ readonly userId: string; readonly workspaceId: string } | null> {
  const user = await prisma.user.findUnique({
    where: { emailNormalized },
    include: {
      memberships: {
        orderBy: { createdAt: "asc" },
        take: 1,
      },
    },
  });

  const membership = user?.memberships[0];
  if (!user || !membership) {
    return null;
  }

  return {
    userId: user.id,
    workspaceId: membership.workspaceId,
  };
}

/**
 * Idempotent synthetic UMKM catalog & simulator connection seed for CORE-02.
 * - Guarded strictly to development/test environments (never runs in production/staging).
 * - Resolves synthetic demo workspaces created by demo-auth dynamically by normalized owner email.
 * - Uses deterministic non-PII synthetic data across diverse UMKM categories (F&B + Fashion).
 * - Includes an explicit INCOMPLETE cost product (cogs = null) to enforce null != 0 invariants.
 * - Never deletes, truncates, or resets existing development data.
 */
export async function seedDemoCatalogFixtures(
  existingPrisma?: PrismaClient,
): Promise<DemoCatalogSeedSummary> {
  assertAllowedSeedEnvironment();

  const prisma = existingPrisma ?? new PrismaClient();
  const shouldDisconnect = !existingPrisma;

  try {
    const [ownerA, ownerB] = await Promise.all([
      resolveOwnerWorkspace(prisma, DEMO_OWNER_A_EMAIL),
      resolveOwnerWorkspace(prisma, DEMO_OWNER_B_EMAIL),
    ]);

    if (!ownerA || !ownerB) {
      throw new Error(
        "Demo auth workspaces not found. Run demo-auth seed before demo-catalog seed.",
      );
    }

    const workspaceAId = ownerA.workspaceId;
    const workspaceBId = ownerB.workspaceId;
    const ownerAId = ownerA.userId;
    const ownerBId = ownerB.userId;

    const ensureConnection = async (input: {
      workspaceId: string;
      provider: string;
      externalShopId: string;
      displayName: string;
      feeRate: string;
    }): Promise<string> => {
      const existing = await prisma.marketplaceConnection.findFirst({
        where: {
          workspaceId: input.workspaceId,
          provider: input.provider,
          externalShopId: input.externalShopId,
        },
        select: { id: true },
      });
      if (existing) {
        return existing.id;
      }
      const created = await prisma.marketplaceConnection.create({
        data: {
          workspaceId: input.workspaceId,
          provider: input.provider,
          externalShopId: input.externalShopId,
          displayName: input.displayName,
          feeRate: input.feeRate,
          currencyCode: "IDR",
          capabilities: ["LIST_PRODUCTS", "GET_PRICE", "UPDATE_PRICE"],
          status: "CONNECTED",
          isSimulator: true,
          simulatorFailMode: "NORMAL",
        },
        select: { id: true },
      });
      return created.id;
    };

    const connectionA1Id = await ensureConnection({
      workspaceId: workspaceAId,
      provider: "simulator-a",
      externalShopId: "sim-a-shop-demo-a",
      displayName: "Toko Simulator A (Demo)",
      feeRate: "0.190000",
    });

    const connectionA2Id = await ensureConnection({
      workspaceId: workspaceAId,
      provider: "simulator-b",
      externalShopId: "sim-b-shop-demo-a",
      displayName: "Toko Simulator B (Demo)",
      feeRate: "0.150000",
    });

    const connectionB1Id = await ensureConnection({
      workspaceId: workspaceBId,
      provider: "simulator-a",
      externalShopId: "sim-a-shop-demo-b",
      displayName: "Toko Simulator A (Workspace B)",
      feeRate: "0.180000",
    });

    const ensureProduct = async (input: {
      workspaceId: string;
      name: string;
      sku: string;
      category: string;
      unit: string;
      attributes: Record<string, string | boolean>;
    }): Promise<string> => {
      const existing = await prisma.product.findFirst({
        where: {
          workspaceId: input.workspaceId,
          sku: input.sku,
        },
        select: { id: true },
      });
      if (existing) {
        return existing.id;
      }
      const created = await prisma.product.create({
        data: {
          workspaceId: input.workspaceId,
          name: input.name,
          sku: input.sku,
          category: input.category,
          unit: input.unit,
          attributes: input.attributes,
          version: 1,
          status: "ACTIVE",
        },
        select: { id: true },
      });
      return created.id;
    };

    // Synthetic diverse UMKM products: F&B (Complete), Fashion (Incomplete cost = null), Workspace B isolated product
    const productA1Id = await ensureProduct({
      workspaceId: workspaceAId,
      name: "Kopi Arabika Gayo Bubuk 250g (Demo)",
      sku: "DEMO-KOPI-250",
      category: "Makanan & Minuman",
      unit: "pack",
      attributes: { roast: "medium", syntheticFixture: true },
    });

    const productA2Id = await ensureProduct({
      workspaceId: workspaceAId,
      name: "Kaos Polos Katun Combed (Demo — Biaya Belum Lengkap)",
      sku: "DEMO-KAOS-001",
      category: "Fashion",
      unit: "pcs",
      attributes: { material: "cotton", syntheticFixture: true },
    });

    const productB1Id = await ensureProduct({
      workspaceId: workspaceBId,
      name: "Madu Hutan Botol 500ml (Workspace B Demo)",
      sku: "DEMO-MADU-500",
      category: "Makanan & Minuman",
      unit: "botol",
      attributes: { syntheticFixture: true },
    });

    // Canonical 6-component ProductCost versions (DG-2.1)
    await prisma.productCost.upsert({
      where: {
        workspaceId_productId_version: {
          workspaceId: workspaceAId,
          productId: productA1Id,
          version: 1,
        },
      },
      update: {},
      create: {
        workspaceId: workspaceAId,
        productId: productA1Id,
        version: 1,
        cogs: 71_000n,
        packaging: 5_000n,
        sellerDiscount: 0n,
        adsPerUnit: null,
        returnsPerUnit: null,
        otherFixedPerUnit: 0n,
        completeness: "COMPLETE",
        source: { cogs: "OWNER_INPUT", packaging: "OWNER_INPUT", synthetic: true },
        assumptions: {},
        currencyCode: "IDR",
        createdBy: ownerAId,
      },
    });

    // Explicit INCOMPLETE cost version: missing cogs MUST remain NULL (never 0)
    await prisma.productCost.upsert({
      where: {
        workspaceId_productId_version: {
          workspaceId: workspaceAId,
          productId: productA2Id,
          version: 1,
        },
      },
      update: {},
      create: {
        workspaceId: workspaceAId,
        productId: productA2Id,
        version: 1,
        cogs: null,
        packaging: 4_000n,
        sellerDiscount: null,
        adsPerUnit: null,
        returnsPerUnit: null,
        otherFixedPerUnit: null,
        completeness: "INCOMPLETE",
        source: { packaging: "OWNER_INPUT", synthetic: true },
        assumptions: {},
        currencyCode: "IDR",
        createdBy: ownerAId,
      },
    });

    const ensureListing = async (input: {
      workspaceId: string;
      connectionId: string;
      productId: string;
      externalListingId: string;
      externalVariantId: string | null;
      variantLabel: string | null;
      providerSku: string;
      title: string;
      price: bigint;
      stockSnapshot: string;
    }): Promise<string> => {
      const existing = await prisma.marketplaceListing.findFirst({
        where: {
          workspaceId: input.workspaceId,
          connectionId: input.connectionId,
          externalListingId: input.externalListingId,
          externalVariantId: input.externalVariantId,
        },
        select: { id: true },
      });
      if (existing) {
        return existing.id;
      }
      const created = await prisma.marketplaceListing.create({
        data: {
          workspaceId: input.workspaceId,
          connectionId: input.connectionId,
          productId: input.productId,
          externalListingId: input.externalListingId,
          externalVariantId: input.externalVariantId,
          variantLabel: input.variantLabel,
          providerSku: input.providerSku,
          title: input.title,
          price: input.price,
          currencyCode: "IDR",
          stockSnapshot: input.stockSnapshot,
          status: "ACTIVE",
          version: 1,
          freshness: "FRESH",
          observedAt: new Date("2026-12-20T00:00:00.000Z"),
          syncedAt: new Date("2026-12-20T00:00:00.000Z"),
        },
        select: { id: true },
      });
      return created.id;
    };

    const listingA1Id = await ensureListing({
      workspaceId: workspaceAId,
      connectionId: connectionA1Id,
      productId: productA1Id,
      externalListingId: "EXT-SIM-A-KOPI-01",
      externalVariantId: null,
      variantLabel: null,
      providerSku: "SIMA-KOPI-250",
      title: "Kopi Arabika Gayo 250g",
      price: 100_000n,
      stockSnapshot: "42.000",
    });

    const listingA2Id = await ensureListing({
      workspaceId: workspaceAId,
      connectionId: connectionA2Id,
      productId: productA1Id,
      externalListingId: "EXT-SIM-B-KOPI-01",
      externalVariantId: "VAR-250G",
      variantLabel: "250g Medium Roast",
      providerSku: "SIMB-KOPI-250",
      title: "Kopi Arabika Gayo 250g",
      price: 105_000n,
      stockSnapshot: "25.000",
    });

    const listingB1Id = await ensureListing({
      workspaceId: workspaceBId,
      connectionId: connectionB1Id,
      productId: productB1Id,
      externalListingId: "EXT-SIM-A-MADU-01",
      externalVariantId: null,
      variantLabel: null,
      providerSku: "SIMA-MADU-500",
      title: "Madu Hutan 500ml",
      price: 120_000n,
      stockSnapshot: "15.000",
    });

    return {
      workspaceAId,
      workspaceBId,
      ownerAId,
      ownerBId,
      connectionA1Id,
      connectionA2Id,
      connectionB1Id,
      productA1Id,
      productA2Id,
      productB1Id,
      listingA1Id,
      listingA2Id,
      listingB1Id,
      connectionsSeeded: 3,
      productsSeeded: 3,
      listingsSeeded: 3,
    };
  } finally {
    if (shouldDisconnect) {
      await prisma.$disconnect();
    }
  }
}

const isDirectExecution =
  typeof process.argv[1] === "string" && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectExecution) {
  seedDemoCatalogFixtures()
    .then((summary) => {
      console.log(
        `Seeded synthetic CORE-02 catalog fixtures (${summary.connectionsSeeded} connections, ${summary.productsSeeded} products, ${summary.listingsSeeded} listings across 2 isolated workspaces).`,
      );
    })
    .catch((err: unknown) => {
      const safeMessage = err instanceof Error ? err.message : "Unknown seed error";
      console.error(`Demo catalog seed failed: ${safeMessage}`);
      process.exitCode = 1;
    });
}
