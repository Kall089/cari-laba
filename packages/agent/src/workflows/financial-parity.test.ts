import {
  evaluateListingProfitability,
  formatDecimalRate,
  formatIdrToString,
  parseDecimalRate,
  toProductCostDto,
  type ActorContext,
  type AgentCatalogReadPort,
  type AgentEventPayload,
  type AgentRecommendationPort,
  type AgentSalesReadPort,
  type ProductCatalogItemDto,
  type RecommendationListingContext,
} from "@carilaba/domain";
import { describe, expect, it, vi } from "vitest";

import { AgentToolExecutor } from "../tools/tool-registry";
import {
  STALE_DATA_DISCLAIMER,
  TrustedNumberRegistry,
  validateNumberGrounding,
} from "../validator/templates-and-grounding";
import { executeFixedWorkflow } from "./margin-review";

const WS_A = "20000000-0000-4000-8000-000000000001";
const USER_A = "10000000-0000-4000-8000-000000000001";
const CONN_A = "30000000-0000-4000-8000-000000000001";
const CONN_INVALID_FEE = "30000000-0000-4000-8000-000000000002";
const CONN_MISSING_FEE = "30000000-0000-4000-8000-000000000004";

const PROD_EXACT_10 = "40000000-0000-4000-8000-000000000001";
const PROD_ABOVE_10_TINY = "40000000-0000-4000-8000-000000000002";
const PROD_ESTIMATED = "40000000-0000-4000-8000-000000000003";
const PROD_INCOMPLETE = "40000000-0000-4000-8000-000000000004";
const PROD_BAD_CURRENCY = "40000000-0000-4000-8000-000000000005";

const LISTING_EXACT_10 = "50000000-0000-4000-8000-000000000001";
const LISTING_ABOVE_10_TINY = "50000000-0000-4000-8000-000000000002";
const LISTING_ESTIMATED = "50000000-0000-4000-8000-000000000003";
const LISTING_INCOMPLETE = "50000000-0000-4000-8000-000000000004";
const LISTING_INVALID_FEE = "50000000-0000-4000-8000-000000000005";
const LISTING_BAD_CURRENCY = "50000000-0000-4000-8000-000000000006";
const LISTING_ZERO_PRICE = "50000000-0000-4000-8000-000000000007";
const LISTING_MISSING_PRICE = "50000000-0000-4000-8000-000000000008";
const LISTING_MISSING_FEE = "50000000-0000-4000-8000-000000000009";

const NOW = new Date("2026-12-21T08:00:00.000Z");

const actorA: ActorContext = {
  userId: USER_A,
  userEmail: "owner@demo.local",
  workspaceId: WS_A,
  workspaceName: "Toko Alpha",
  isDemoWorkspace: true,
  resetEpoch: 1n,
  resetState: "ACTIVE",
  sessionId: "90000000-0000-4000-8000-000000000001",
  role: "OWNER",
  geminiConsentAt: NOW,
  geminiConsentRevokedAt: null,
  geminiConsentPolicyVersion: "2026-12",
};

function buildParityFixture(): {
  readonly products: readonly ProductCatalogItemDto[];
  readonly contexts: Map<string, RecommendationListingContext>;
} {
  const connValid = {
    id: CONN_A,
    workspaceId: WS_A,
    provider: "simulator-a" as const,
    displayName: "Toko Sim A",
    isSimulator: true,
    status: "CONNECTED" as const,
    feeRate: parseDecimalRate("0.19", "r"),
    capabilities: ["LIST_PRODUCTS", "GET_PRICE", "UPDATE_PRICE"] as const,
  };

  const connZeroFee = {
    id: "30000000-0000-4000-8000-000000000003",
    workspaceId: WS_A,
    provider: "simulator-b" as const,
    displayName: "Toko Sim B",
    isSimulator: true,
    status: "CONNECTED" as const,
    feeRate: parseDecimalRate("0", "r"),
    capabilities: ["LIST_PRODUCTS", "GET_PRICE", "UPDATE_PRICE"] as const,
  };

  const connInvalidFee = {
    id: CONN_INVALID_FEE,
    workspaceId: WS_A,
    provider: "simulator-a" as const,
    displayName: "Toko Fee Rusak",
    isSimulator: true,
    status: "CONNECTED" as const,
    feeRate: parseDecimalRate("1.25", "r"), // out of [0, 1)
    capabilities: ["LIST_PRODUCTS", "GET_PRICE", "UPDATE_PRICE"] as const,
  };

  const connMissingFee = {
    id: CONN_MISSING_FEE,
    workspaceId: WS_A,
    provider: "simulator-b" as const,
    displayName: "Toko Tanpa Fee",
    isSimulator: true,
    status: "CONNECTED" as const,
    feeRate: null,
    capabilities: ["LIST_PRODUCTS", "GET_PRICE", "UPDATE_PRICE"] as const,
  };

  const costExact10 = {
    id: "80000000-0000-4000-8000-000000000001",
    workspaceId: WS_A,
    productId: PROD_EXACT_10,
    version: 2,
    cogs: 65_000n,
    packaging: 6_000n,
    sellerDiscount: 0n,
    adsPerUnit: null,
    returnsPerUnit: null,
    otherFixedPerUnit: null,
    currencyCode: "IDR" as const,
    completeness: "COMPLETE" as const,
    source: { cogs: "OWNER_INPUT", packaging: "OWNER_INPUT", sellerDiscount: "OWNER_INPUT" },
    assumptions: {},
    createdBy: USER_A,
    createdAt: NOW,
  };

  // P = 3_000_000, C = 2_699_999, r = 0 => exact margin = 0.100000333... (rounds to 0.100000, strictly > 10%)
  const costAbove10Tiny = {
    id: "80000000-0000-4000-8000-000000000002",
    workspaceId: WS_A,
    productId: PROD_ABOVE_10_TINY,
    version: 1,
    cogs: 2_699_999n,
    packaging: null,
    sellerDiscount: null,
    adsPerUnit: null,
    returnsPerUnit: null,
    otherFixedPerUnit: null,
    currencyCode: "IDR" as const,
    completeness: "COMPLETE" as const,
    source: { cogs: "OWNER_INPUT" },
    assumptions: {},
    createdBy: USER_A,
    createdAt: NOW,
  };

  const costEstimated = {
    id: "80000000-0000-4000-8000-000000000003",
    workspaceId: WS_A,
    productId: PROD_ESTIMATED,
    version: 3,
    cogs: 120_000n,
    packaging: 8_000n,
    sellerDiscount: 5_000n,
    adsPerUnit: null,
    returnsPerUnit: null,
    otherFixedPerUnit: null,
    currencyCode: "IDR" as const,
    completeness: "ESTIMATED" as const,
    source: { cogs: "ESTIMATE", packaging: "OWNER_INPUT", sellerDiscount: "OWNER_INPUT" },
    assumptions: { cogs: "Perkiraan HPP batch awal" },
    createdBy: USER_A,
    createdAt: NOW,
  };

  const costIncomplete = {
    id: "80000000-0000-4000-8000-000000000004",
    workspaceId: WS_A,
    productId: PROD_INCOMPLETE,
    version: 1,
    cogs: null,
    packaging: 5_000n,
    sellerDiscount: null,
    adsPerUnit: null,
    returnsPerUnit: null,
    otherFixedPerUnit: null,
    currencyCode: "IDR" as const,
    completeness: "INCOMPLETE" as const,
    source: { packaging: "OWNER_INPUT" },
    assumptions: {},
    createdBy: USER_A,
    createdAt: NOW,
  };

  const contexts = new Map<string, RecommendationListingContext>([
    [
      LISTING_EXACT_10,
      {
        listing: {
          id: LISTING_EXACT_10,
          workspaceId: WS_A,
          productId: PROD_EXACT_10,
          connectionId: CONN_A,
          externalListingId: "sim-a-kaos",
          externalVariantId: null,
          variantLabel: "Hitam L",
          title: "Kaos Polos Hitam",
          price: 100_000n,
          currencyCode: "IDR",
          status: "ACTIVE",
          version: 4,
          freshness: "FRESH",
          observedAt: NOW,
        },
        product: {
          id: PROD_EXACT_10,
          workspaceId: WS_A,
          name: "Kaos Polos Hitam",
          unit: "pcs",
          status: "ACTIVE",
        },
        connection: connValid,
        latestCost: costExact10,
        latestMonthlySalesStat: {
          id: "91000000-0000-4000-8000-000000000001",
          workspaceId: WS_A,
          listingId: LISTING_EXACT_10,
          periodStart: "2026-11-01",
          periodEnd: "2026-11-30",
          periodType: "MONTH",
          unitsScaled: 12_500n, // fractional 12.5 units to prove REV-03 grounding
          source: "SIMULATOR_SYNTHETIC",
          sourceReference: null,
          observedAt: NOW,
          isEstimated: false,
        },
      },
    ],
    [
      LISTING_ABOVE_10_TINY,
      {
        listing: {
          id: LISTING_ABOVE_10_TINY,
          workspaceId: WS_A,
          productId: PROD_ABOVE_10_TINY,
          connectionId: connZeroFee.id,
          externalListingId: "sim-b-boundary",
          externalVariantId: null,
          variantLabel: null,
          title: "Jaket Kulit Boundary",
          price: 3_000_000n,
          currencyCode: "IDR",
          status: "ACTIVE",
          version: 1,
          freshness: "FRESH",
          observedAt: NOW,
        },
        product: {
          id: PROD_ABOVE_10_TINY,
          workspaceId: WS_A,
          name: "Jaket Kulit Boundary",
          unit: "pcs",
          status: "ACTIVE",
        },
        connection: connZeroFee,
        latestCost: costAbove10Tiny,
        latestMonthlySalesStat: null,
      },
    ],
    [
      LISTING_ESTIMATED,
      {
        listing: {
          id: LISTING_ESTIMATED,
          workspaceId: WS_A,
          productId: PROD_ESTIMATED,
          connectionId: CONN_A,
          externalListingId: "sim-a-kemeja",
          externalVariantId: null,
          variantLabel: "Putih M",
          title: "Kemeja Linen Putih",
          price: 180_000n,
          currencyCode: "IDR",
          status: "ACTIVE",
          version: 2,
          freshness: "STALE",
          observedAt: NOW,
        },
        product: {
          id: PROD_ESTIMATED,
          workspaceId: WS_A,
          name: "Kemeja Linen Putih",
          unit: "pcs",
          status: "ACTIVE",
        },
        connection: connValid,
        latestCost: costEstimated,
        latestMonthlySalesStat: null,
      },
    ],
    [
      LISTING_INCOMPLETE,
      {
        listing: {
          id: LISTING_INCOMPLETE,
          workspaceId: WS_A,
          productId: PROD_INCOMPLETE,
          connectionId: CONN_A,
          externalListingId: "sim-a-celana",
          externalVariantId: null,
          variantLabel: null,
          title: "Celana Chino",
          price: 140_000n,
          currencyCode: "IDR",
          status: "ACTIVE",
          version: 1,
          freshness: "FRESH",
          observedAt: NOW,
        },
        product: {
          id: PROD_INCOMPLETE,
          workspaceId: WS_A,
          name: "Celana Chino",
          unit: "pcs",
          status: "ACTIVE",
        },
        connection: connValid,
        latestCost: costIncomplete,
        latestMonthlySalesStat: null,
      },
    ],
    [
      LISTING_INVALID_FEE,
      {
        listing: {
          id: LISTING_INVALID_FEE,
          workspaceId: WS_A,
          productId: PROD_EXACT_10,
          connectionId: CONN_INVALID_FEE,
          externalListingId: "sim-bad-fee",
          externalVariantId: null,
          variantLabel: "BadFee",
          title: "Kaos Fee Invalid",
          price: 100_000n,
          currencyCode: "IDR",
          status: "ACTIVE",
          version: 1,
          freshness: "FRESH",
          observedAt: NOW,
        },
        product: {
          id: PROD_EXACT_10,
          workspaceId: WS_A,
          name: "Kaos Polos Hitam",
          unit: "pcs",
          status: "ACTIVE",
        },
        connection: connInvalidFee,
        latestCost: costExact10,
        latestMonthlySalesStat: null,
      },
    ],
    [
      LISTING_BAD_CURRENCY,
      {
        listing: {
          id: LISTING_BAD_CURRENCY,
          workspaceId: WS_A,
          productId: PROD_BAD_CURRENCY,
          connectionId: CONN_A,
          externalListingId: "sim-bad-curr",
          externalVariantId: null,
          variantLabel: null,
          title: "Produk USD",
          price: 100_000n,
          currencyCode: "USD" as "IDR",
          status: "ACTIVE",
          version: 1,
          freshness: "FRESH",
          observedAt: NOW,
        },
        product: {
          id: PROD_BAD_CURRENCY,
          workspaceId: WS_A,
          name: "Produk USD",
          unit: "pcs",
          status: "ACTIVE",
        },
        connection: connValid,
        latestCost: { ...costExact10, productId: PROD_BAD_CURRENCY },
        latestMonthlySalesStat: null,
      },
    ],
    [
      LISTING_ZERO_PRICE,
      {
        listing: {
          id: LISTING_ZERO_PRICE,
          workspaceId: WS_A,
          productId: PROD_EXACT_10,
          connectionId: CONN_A,
          externalListingId: "sim-zero-price",
          externalVariantId: null,
          variantLabel: "ZeroPrice",
          title: "Kaos Harga Nol",
          price: 0n,
          currencyCode: "IDR",
          status: "ACTIVE",
          version: 1,
          freshness: "FRESH",
          observedAt: NOW,
        },
        product: {
          id: PROD_EXACT_10,
          workspaceId: WS_A,
          name: "Kaos Polos Hitam",
          unit: "pcs",
          status: "ACTIVE",
        },
        connection: connValid,
        latestCost: costExact10,
        latestMonthlySalesStat: null,
      },
    ],
    [
      LISTING_MISSING_PRICE,
      {
        listing: {
          id: LISTING_MISSING_PRICE,
          workspaceId: WS_A,
          productId: PROD_EXACT_10,
          connectionId: CONN_A,
          externalListingId: "sim-missing-price",
          externalVariantId: null,
          variantLabel: "NullPrice",
          title: "Kaos Tanpa Harga",
          price: null,
          currencyCode: "IDR",
          status: "ACTIVE",
          version: 1,
          freshness: "UNKNOWN",
          observedAt: null,
        },
        product: {
          id: PROD_EXACT_10,
          workspaceId: WS_A,
          name: "Kaos Polos Hitam",
          unit: "pcs",
          status: "ACTIVE",
        },
        connection: connValid,
        latestCost: costExact10,
        latestMonthlySalesStat: null,
      },
    ],
    [
      LISTING_MISSING_FEE,
      {
        listing: {
          id: LISTING_MISSING_FEE,
          workspaceId: WS_A,
          productId: PROD_EXACT_10,
          connectionId: CONN_MISSING_FEE,
          externalListingId: "sim-missing-fee",
          externalVariantId: null,
          variantLabel: "NullFee",
          title: "Kaos Tanpa Fee",
          price: 100_000n,
          currencyCode: "IDR",
          status: "ACTIVE",
          version: 1,
          freshness: "FRESH",
          observedAt: NOW,
        },
        product: {
          id: PROD_EXACT_10,
          workspaceId: WS_A,
          name: "Kaos Polos Hitam",
          unit: "pcs",
          status: "ACTIVE",
        },
        connection: connMissingFee,
        latestCost: costExact10,
        latestMonthlySalesStat: null,
      },
    ],
  ]);

  const toProductDto = (
    productId: string,
    name: string,
    listingIds: readonly string[],
    hasMoreListings = false,
  ): ProductCatalogItemDto => {
    const firstCtx = contexts.get(listingIds[0]!)!;
    return {
      id: productId,
      name,
      sku: null,
      category: "fashion",
      unit: "pcs",
      status: "ACTIVE",
      cost: firstCtx.latestCost ? toProductCostDto(firstCtx.latestCost) : null,
      hasMoreListings,
      listings: listingIds.map((lid) => {
        const ctx = contexts.get(lid)!;
        return {
          id: lid,
          connectionId: ctx.connection.id,
          provider: ctx.connection.provider,
          connectionDisplayName: ctx.connection.displayName,
          externalListingId: ctx.listing.externalListingId,
          externalVariantId: ctx.listing.externalVariantId,
          variantLabel: ctx.listing.variantLabel,
          providerSku: null,
          title: ctx.listing.title,
          price: ctx.listing.price !== null ? ctx.listing.price.toString(10) : null,
          currencyCode: ctx.listing.currencyCode,
          stockSnapshot: null,
          status: ctx.listing.status,
          freshness: ctx.listing.freshness,
          observedAt: ctx.listing.observedAt ? ctx.listing.observedAt.toISOString() : null,
          version: ctx.listing.version,
          requiresReconciliation: false,
        };
      }),
    };
  };

  const products: ProductCatalogItemDto[] = [
    toProductDto(PROD_EXACT_10, "Kaos Polos Hitam", [
      LISTING_EXACT_10,
      LISTING_INVALID_FEE,
      LISTING_ZERO_PRICE,
      LISTING_MISSING_PRICE,
      LISTING_MISSING_FEE,
    ]),
    toProductDto(PROD_ABOVE_10_TINY, "Jaket Kulit Boundary", [LISTING_ABOVE_10_TINY]),
    toProductDto(PROD_ESTIMATED, "Kemeja Linen Putih", [LISTING_ESTIMATED]),
    toProductDto(PROD_INCOMPLETE, "Celana Chino", [LISTING_INCOMPLETE]),
    toProductDto(PROD_BAD_CURRENCY, "Produk USD", [LISTING_BAD_CURRENCY]),
  ];

  return { products, contexts };
}

describe("Phase B — Financial Engine Caller Parity (Domain vs FIXED vs AGENT)", () => {
  it("matches exact 10% boundary inclusion, unrounded >10% exclusion, and partial invalid-listing resilience identically across Domain, FIXED, and AGENT", async () => {
    const { products, contexts } = buildParityFixture();

    const catalogPort: AgentCatalogReadPort = {
      listConnections: vi.fn().mockResolvedValue([
        {
          id: CONN_A,
          provider: "simulator-a",
          displayName: "Toko Sim A",
          isSimulator: true,
          status: "CONNECTED",
          feeRate: "0.19",
          capabilities: {
            listProducts: true,
            getPrice: true,
            updatePrice: true,
            readOrders: false,
            readStock: false,
            updateStock: false,
            readAnalytics: false,
          },
          lastSyncAt: NOW.toISOString(),
          freshness: "FRESH",
        },
      ]),
      listCatalogProducts: vi.fn().mockResolvedValue(products),
      loadListingContexts: vi.fn().mockImplementation(async (_wsId: string, ids: string[]) => {
        const subset = new Map<string, RecommendationListingContext>();
        for (const id of ids) {
          const item = contexts.get(id);
          if (item) {
            subset.set(id, item);
          }
        }
        return subset;
      }),
    };
    const recommendationPort: AgentRecommendationPort = {
      generateRecommendations: vi.fn(),
    };

    // 1. Domain direct reference calculation for Kaos Polos Hitam & Kemeja Linen Putih
    const domainExact10 = evaluateListingProfitability({
      sellingPrice: 100_000n,
      costRecord: contexts.get(LISTING_EXACT_10)!.latestCost!,
      effectiveFeeRate: contexts.get(LISTING_EXACT_10)!.connection.feeRate!,
      listingCurrencyCode: "IDR",
      productUnit: "pcs",
    });
    const domainEstimated = evaluateListingProfitability({
      sellingPrice: 180_000n,
      costRecord: contexts.get(LISTING_ESTIMATED)!.latestCost!,
      effectiveFeeRate: contexts.get(LISTING_ESTIMATED)!.connection.feeRate!,
      listingCurrencyCode: "IDR",
      productUnit: "pcs",
    });

    // 2. FIXED workflow execution (`margin_review` ANALYSIS_ONLY with maxMarginPct = "0.10")
    const fixedEvents: AgentEventPayload[] = [];
    const fixedOutcome = await executeFixedWorkflow({
      actor: actorA,
      runId: "99000000-0000-4000-8000-000000000001",
      request: {
        message: "Cari produk dengan margin maksimal 10%",
        mode: "FIXED",
        workflow: {
          type: "margin_review",
          action: "ANALYSIS_ONLY",
          maxMarginPct: "0.10",
        },
      },
      correlationId: "corr-parity-1",
      catalogPort,
      recommendationPort,
      proposalCreationPort: null,
      emitEvent: async (ev) => {
        fixedEvents.push(ev);
      },
      recordToolCall: vi.fn(),
      checkDeadline: vi.fn(),
    });

    expect(fixedOutcome.finalStatus).toBe("COMPLETED");
    const fixedSummary = fixedEvents.find((e) => e.type === "response_summary");
    expect(fixedSummary).toBeDefined();
    if (!fixedSummary || fixedSummary.type !== "response_summary") {
      throw new Error("Expected response_summary event");
    }

    const fixedItems = fixedSummary.facts.items as Array<Record<string, unknown>>;
    const fixedIncludedIds = fixedItems.map((i) => i.listingId).sort();
    // Exact 10% (Kaos) + 7.1111% (Kemeja ESTIMATED) MUST be included.
    // 10.0000333% (Jaket Boundary) MUST be excluded despite rounding to 0.100000!
    // Invalid fee, bad currency, zero price, INCOMPLETE MUST NOT crash the run!
    expect(fixedIncludedIds).toEqual([LISTING_EXACT_10, LISTING_ESTIMATED].sort());

    const fixedSkipped = fixedSummary.facts.skippedListings as Array<{
      listingId: string;
      reason: string;
    }>;
    expect(fixedSkipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ listingId: LISTING_INCOMPLETE, reason: "COST_INCOMPLETE" }),
        expect.objectContaining({ listingId: LISTING_INVALID_FEE, reason: "INVALID_FEE_RATE" }),
        expect.objectContaining({
          listingId: LISTING_BAD_CURRENCY,
          reason: "INVALID_COST_OR_CURRENCY",
        }),
        expect.objectContaining({ listingId: LISTING_ZERO_PRICE, reason: "INVALID_PRICE" }),
        expect.objectContaining({ listingId: LISTING_MISSING_PRICE, reason: "MISSING_PRICE" }),
        expect.objectContaining({ listingId: LISTING_MISSING_FEE, reason: "MISSING_FEE_RATE" }),
      ]),
    );
    expect(fixedSummary.facts.invalidDataCount).toBe(2);
    expect(fixedSummary.facts.invalidPriceCount).toBe(1);
    expect(fixedSummary.facts.missingPriceCount).toBe(1);
    expect(fixedSummary.facts.missingFeeCount).toBe(1);
    expect(fixedSummary.facts.staleListingCount).toBe(1);
    expect(fixedSummary.disclaimers).toContain(STALE_DATA_DISCLAIMER);

    // 3. AGENT ToolExecutor: `get_products(maxMarginPct: "0.10")` + `calculate_margins` on ALL 9 listings
    const registry = new TrustedNumberRegistry();
    const executor = new AgentToolExecutor({
      actor: actorA,
      runId: "99000000-0000-4000-8000-000000000002",
      userMessage: "Cari produk dengan margin maksimal 10%",
      correlationId: "corr-parity-2",
      registry,
      catalogPort,
      salesPort: null,
      costConfigPort: null,
      recommendationPort,
      proposalReadPort: null,
      proposalCreationPort: null,
      activityPort: null,
      verifyWorkspaceActive: async () => undefined,
      now: () => NOW,
    });

    const getProductsRes = await executor.executeToolCall("get_products", {
      maxMarginPct: "0.10",
    });
    expect(getProductsRes.ok).toBe(true);
    // REV-06: incomplete (INCOMPLETE cost + MISSING_FEE) vs invalid (INVALID_FEE + BAD_CURRENCY + ZERO_PRICE + MISSING_PRICE)
    expect(getProductsRes.responsePayload.skippedIncompleteCount).toBe(2);
    expect(getProductsRes.responsePayload.skippedInvalidCount).toBe(4);
    const agentProducts = getProductsRes.responsePayload.items as Array<{
      hasMoreListings: boolean;
      listings: Array<{ listingId: string; currentMargin: string; currentContribution: string }>;
    }>;
    expect(agentProducts.every((p) => typeof p.hasMoreListings === "boolean")).toBe(true);
    const agentIncludedIds = agentProducts
      .flatMap((p) => p.listings.map((l) => l.listingId))
      .sort();

    // 100% parity between FIXED and AGENT threshold selection!
    expect(agentIncludedIds).toEqual(fixedIncludedIds);

    const calcRes = await executor.executeToolCall("calculate_margins", {
      listingIds: [
        LISTING_EXACT_10,
        LISTING_ABOVE_10_TINY,
        LISTING_ESTIMATED,
        LISTING_INCOMPLETE,
        LISTING_INVALID_FEE,
        LISTING_BAD_CURRENCY,
        LISTING_ZERO_PRICE,
        LISTING_MISSING_PRICE,
        LISTING_MISSING_FEE,
      ],
    });
    expect(calcRes.ok).toBe(true);
    expect(calcRes.responsePayload.evaluatedCount).toBe(3);
    expect(calcRes.responsePayload.skippedCount).toBe(6);

    const agentCalcResults = calcRes.responsePayload.results as Array<Record<string, unknown>>;
    const agentExact10 = agentCalcResults.find((r) => r.listingId === LISTING_EXACT_10)!;
    const agentEstimated = agentCalcResults.find((r) => r.listingId === LISTING_ESTIMATED)!;

    // 100% numeric & canonical ADR-006 decimal-string parity between Domain, FIXED, and AGENT!
    const fixedExact10 = fixedItems.find((i) => i.listingId === LISTING_EXACT_10)!;
    const fixedEstimated = fixedItems.find((i) => i.listingId === LISTING_ESTIMATED)!;

    expect(agentExact10.sellingPrice).toBe(formatIdrToString(domainExact10.current.sellingPrice));
    expect(agentExact10.unitCost).toBe(formatIdrToString(domainExact10.fixedUnitCost));
    expect(agentExact10.feeAmount).toBe(formatIdrToString(domainExact10.current.feeAmount));
    expect(agentExact10.contributionPerUnit).toBe(
      formatIdrToString(domainExact10.current.contribution),
    );
    expect(agentExact10.margin).toBe(formatDecimalRate(domainExact10.current.margin));
    expect(agentExact10.breakEvenPrice).toBe(
      formatIdrToString(domainExact10.breakEven.breakEvenPrice),
    );
    expect(fixedExact10.currentContribution).toBe(agentExact10.contributionPerUnit);
    expect(fixedExact10.currentMargin).toBe(agentExact10.margin);
    expect(fixedExact10.feeRate).toBe(agentExact10.feeRate);
    expect(fixedExact10.breakEvenPrice).toBe(agentExact10.breakEvenPrice);
    expect(fixedExact10.freshness).toBe("FRESH");
    expect(fixedExact10.asOf).toBe(NOW.toISOString());

    // Enriched §4.6 provenance & REV-03 grounding on fractional monthlySalesUnits ("12.5")
    expect(agentExact10.connectionId).toBe(CONN_A);
    expect(agentExact10.provider).toBe("simulator-a");
    expect(agentExact10.currencyCode).toBe("IDR");
    expect(agentExact10.snapshotVersion).toBe(4);
    expect(agentExact10.priceObservedAt).toBe(NOW.toISOString());
    expect(agentExact10.asOf).toBe(NOW.toISOString());
    expect(agentExact10.freshness).toBe("FRESH");
    expect(agentExact10.isEstimated).toBe(false);
    expect(agentExact10.monthlySalesUnits).toBe("12.5");
    expect(agentExact10.salesPeriod).toBe("2026-11-01..2026-11-30");
    expect(agentExact10.salesVolumeSource).toBe("SIMULATOR_SYNTHETIC");
    expect(
      validateNumberGrounding(
        ["Kaos Polos Hitam terjual 12,5 unit per bulan dengan margin 10%."],
        registry,
      ).valid,
    ).toBe(true);

    expect(agentEstimated.contributionPerUnit).toBe(
      formatIdrToString(domainEstimated.current.contribution),
    );
    expect(fixedEstimated.currentContribution).toBe(agentEstimated.contributionPerUnit);
    expect(fixedEstimated.currentMargin).toBe(agentEstimated.margin);
    expect(fixedEstimated.freshness).toBe("STALE");
    expect(fixedEstimated.asOf).toBe(NOW.toISOString());
    expect(agentEstimated.isEstimated).toBe(true);
    expect(agentEstimated.assumptions).toEqual({ cogs: "Perkiraan HPP batch awal" });
    expect(agentEstimated.freshness).toBe("STALE");
    expect(agentEstimated.monthlySalesUnits).toBeNull();
    expect(agentEstimated.salesPeriod).toBeNull();
    expect(agentEstimated.salesVolumeSource).toBeNull();
    expect(executor.sawEstimatedCost).toBe(true);
    expect(executor.sawStaleOrUnavailableData).toBe(true);

    // Partial failure exclusions carry explicit reason codes (no silent drop, no batch crash)
    const agentSkipped = calcRes.responsePayload.skipped as Array<{
      listingId: string;
      reason: string;
    }>;
    expect(agentSkipped).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ listingId: LISTING_INCOMPLETE, reason: "COST_INCOMPLETE" }),
        expect.objectContaining({ listingId: LISTING_INVALID_FEE, reason: "INVALID_FEE_RATE" }),
        expect.objectContaining({ listingId: LISTING_BAD_CURRENCY, reason: "COST_INVALID" }),
        expect.objectContaining({ listingId: LISTING_ZERO_PRICE, reason: "INVALID_PRICE" }),
        expect.objectContaining({ listingId: LISTING_MISSING_PRICE, reason: "MISSING_PRICE" }),
        expect.objectContaining({ listingId: LISTING_MISSING_FEE, reason: "MISSING_FEE_RATE" }),
      ]),
    );
  });

  it("REV-05: handles nestedListingsTruncatedCount > 0 without crashing TrustedNumberRegistry when maxMarginPct is not 10%", async () => {
    const { products, contexts } = buildParityFixture();
    const truncatedProducts = products.map((p, idx) =>
      idx === 0 ? { ...p, hasMoreListings: true } : p,
    );
    const catalogPort: AgentCatalogReadPort = {
      listConnections: vi.fn().mockResolvedValue([]),
      listCatalogProducts: vi.fn().mockResolvedValue(truncatedProducts),
      loadListingContexts: vi.fn().mockImplementation(async (_wsId: string, ids: string[]) => {
        const subset = new Map<string, RecommendationListingContext>();
        for (const id of ids) {
          const item = contexts.get(id);
          if (item) subset.set(id, item);
        }
        return subset;
      }),
    };

    const events: AgentEventPayload[] = [];
    const outcome = await executeFixedWorkflow({
      actor: actorA,
      runId: "99000000-0000-4000-8000-000000000003",
      request: {
        message: "Cari produk dengan margin maksimal 15%",
        mode: "FIXED",
        workflow: {
          type: "margin_review",
          action: "ANALYSIS_ONLY",
          maxMarginPct: "0.15", // 10 is NOT registered via threshold
        },
      },
      correlationId: "corr-rev-05",
      catalogPort,
      recommendationPort: { generateRecommendations: vi.fn() },
      proposalCreationPort: null,
      emitEvent: async (ev) => {
        events.push(ev);
      },
      recordToolCall: vi.fn(),
      checkDeadline: vi.fn(),
    });

    expect(outcome.finalStatus).toBe("COMPLETED");
    const summary = events.find((e) => e.type === "response_summary");
    expect(summary?.type).toBe("response_summary");
    if (summary?.type === "response_summary") {
      expect(summary.body).toContain("lebih dari 10 listing");
      expect(summary.facts.nestedListingsTruncatedCount).toBe(1);
    }
  });

  it("REV-02 + REV-03: preserves periodType in get_sales_summary and grounds fractional unitsSold", async () => {
    const { products, contexts } = buildParityFixture();
    const registry = new TrustedNumberRegistry();
    const salesPort: AgentSalesReadPort = {
      getSalesSummary: vi.fn().mockResolvedValue({
        period: "30d",
        coverageStatus: "PARTIAL",
        items: [
          {
            listingId: LISTING_EXACT_10,
            productId: PROD_EXACT_10,
            productName: "Kaos Polos Hitam",
            variantLabel: "Hitam L",
            connectionId: CONN_A,
            connectionDisplayName: "Toko Sim A",
            provider: "simulator-a",
            unitsSold: "12.5",
            periodType: "MONTH",
            periodStart: "2026-11-01",
            periodEnd: "2026-11-30",
            source: "SIMULATOR_SYNTHETIC",
            observedAt: NOW.toISOString(),
            freshness: "FRESH",
          },
          {
            listingId: LISTING_ESTIMATED,
            productId: PROD_ESTIMATED,
            productName: "Kemeja Linen Putih",
            variantLabel: "Putih M",
            connectionId: CONN_A,
            connectionDisplayName: "Toko Sim A",
            provider: "simulator-a",
            unitsSold: null,
            periodType: null,
            periodStart: null,
            periodEnd: null,
            source: null,
            observedAt: null,
            freshness: "FRESH",
          },
        ],
      }),
    };

    const executor = new AgentToolExecutor({
      actor: actorA,
      runId: "99000000-0000-4000-8000-000000000004",
      userMessage: "Berapa penjualan 30 hari?",
      correlationId: "corr-rev-02",
      registry,
      catalogPort: {
        listConnections: vi.fn().mockResolvedValue([]),
        listCatalogProducts: vi.fn().mockResolvedValue(products),
        loadListingContexts: vi.fn().mockResolvedValue(contexts),
      },
      salesPort,
      costConfigPort: null,
      recommendationPort: { generateRecommendations: vi.fn() },
      proposalReadPort: null,
      proposalCreationPort: null,
      activityPort: null,
      verifyWorkspaceActive: async () => undefined,
      now: () => NOW,
    });

    const res = await executor.executeToolCall("get_sales_summary", { period: "30d" });
    expect(res.ok).toBe(true);
    const items = res.responsePayload.items as Array<Record<string, unknown>>;
    expect(items[0]?.periodType).toBe("MONTH");
    expect(items[0]?.unitsSold).toBe("12.5");
    expect(items[1]?.periodType).toBeNull();
    expect(items[1]?.unitsSold).toBeNull();
    expect(validateNumberGrounding(["Penjualan 30 hari sebanyak 12,5 unit."], registry).valid).toBe(
      true,
    );
  });
});
