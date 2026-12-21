import { describe, expect, it, vi } from "vitest";
import {
  parseUnitIntervalDecimalRate,
  type ActorContext,
  type AgentCatalogReadPort,
  type AgentEventPayload,
  type AgentRecommendationPort,
  type ProductCatalogItemDto,
  type ProposalCreationPort,
  type RecommendationListingContext,
} from "@carilaba/domain";

import { executeFixedWorkflow } from "./margin-review";

const WS_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "22222222-2222-4222-8222-222222222222";
const RUN_ID = "33333333-3333-4333-8333-333333333333";
const CONN_A_ID = "44444444-4444-4444-8444-444444444444";
const PROD_1_ID = "55555555-5555-4555-8555-555555555555";
const PROD_2_ID = "66666666-6666-4666-8666-666666666666";
const LISTING_LOW_ID = "77777777-7777-4777-8777-777777777777";
const LISTING_INCOMPLETE_ID = "88888888-8888-4888-8888-888888888888";
const REC_1_ID = "99999999-9999-4999-8999-999999999999";
const PROP_1_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

const ACTOR: ActorContext = {
  userId: USER_ID,
  userEmail: "owner@example.test",
  workspaceId: WS_ID,
  workspaceName: "Toko Demo",
  isDemoWorkspace: true,
  resetEpoch: 1n,
  resetState: "ACTIVE",
  sessionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  role: "OWNER",
  geminiConsentAt: null,
  geminiConsentRevokedAt: null,
  geminiConsentPolicyVersion: null,
};

function makeListingContext(overrides: {
  listingId: string;
  productId: string;
  productName: string;
  price: bigint;
  cogs: bigint | null;
  completeness: "COMPLETE" | "ESTIMATED" | "INCOMPLETE";
}): RecommendationListingContext {
  return {
    listing: {
      id: overrides.listingId,
      workspaceId: WS_ID,
      connectionId: CONN_A_ID,
      productId: overrides.productId,
      externalListingId: `ext-${overrides.listingId.slice(0, 6)}`,
      externalVariantId: null,
      variantLabel: "Reguler",
      title: overrides.productName,
      price: overrides.price,
      currencyCode: "IDR",
      status: "ACTIVE",
      version: 1,
      freshness: "FRESH",
      observedAt: new Date("2026-12-21T07:00:00.000Z"),
    },
    product: {
      id: overrides.productId,
      workspaceId: WS_ID,
      name: overrides.productName,
      unit: "pcs",
      status: "ACTIVE",
    },
    connection: {
      id: CONN_A_ID,
      workspaceId: WS_ID,
      provider: "simulator-a",
      displayName: "Toko Simulator A",
      isSimulator: true,
      status: "CONNECTED",
      feeRate: parseUnitIntervalDecimalRate("0.10"),
      capabilities: ["LIST_PRODUCTS", "GET_PRICE", "UPDATE_PRICE"],
    },
    latestCost:
      overrides.completeness === "INCOMPLETE"
        ? {
            id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
            workspaceId: WS_ID,
            productId: overrides.productId,
            version: 1,
            currencyCode: "IDR",
            cogs: null,
            packaging: null,
            sellerDiscount: null,
            adsPerUnit: null,
            returnsPerUnit: null,
            otherFixedPerUnit: null,
            completeness: "INCOMPLETE",
            source: {},
            assumptions: {},
            createdBy: USER_ID,
            createdAt: new Date("2026-12-21T06:00:00.000Z"),
          }
        : {
            id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
            workspaceId: WS_ID,
            productId: overrides.productId,
            version: 1,
            currencyCode: "IDR",
            cogs: overrides.cogs,
            packaging: 2_000n,
            sellerDiscount: 0n,
            adsPerUnit: 0n,
            returnsPerUnit: 0n,
            otherFixedPerUnit: 0n,
            completeness: overrides.completeness,
            source: { cogs: overrides.completeness === "ESTIMATED" ? "ESTIMATED" : "MANUAL" },
            assumptions: overrides.completeness === "ESTIMATED" ? { note: "Perkiraan HPP" } : {},
            createdBy: USER_ID,
            createdAt: new Date("2026-12-21T06:00:00.000Z"),
          },
    latestMonthlySalesStat: null,
  };
}

function makeCatalogProducts(): ProductCatalogItemDto[] {
  return [
    {
      id: PROD_1_ID,
      sku: "KMJ-001",
      name: "Kemeja Polos 2026",
      category: "Fashion",
      unit: "pcs",
      status: "ACTIVE",
      cost: null,
      listings: [
        {
          id: LISTING_LOW_ID,
          connectionId: CONN_A_ID,
          provider: "simulator-a",
          externalListingId: "ext-low",
          externalVariantId: null,
          variantLabel: "Reguler",
          providerSku: "KMJ-001-A",
          title: "Kemeja Polos 2026",
          price: "100000",
          currencyCode: "IDR",
          stockSnapshot: null,
          status: "ACTIVE",
          freshness: "FRESH",
          observedAt: "2026-12-21T07:00:00.000Z",
          requiresReconciliation: false,
        },
      ],
      hasMoreListings: false,
    },
    {
      id: PROD_2_ID,
      sku: "KMJ-002",
      name: "Kemeja Linen",
      category: "Fashion",
      unit: "pcs",
      status: "ACTIVE",
      cost: null,
      listings: [
        {
          id: LISTING_INCOMPLETE_ID,
          connectionId: CONN_A_ID,
          provider: "simulator-a",
          externalListingId: "ext-inc",
          externalVariantId: null,
          variantLabel: "Reguler",
          providerSku: "KMJ-002-A",
          title: "Kemeja Linen",
          price: "120000",
          currencyCode: "IDR",
          stockSnapshot: null,
          status: "ACTIVE",
          freshness: "FRESH",
          observedAt: "2026-12-21T07:00:00.000Z",
          requiresReconciliation: false,
        },
      ],
      hasMoreListings: false,
    },
  ];
}

function makePorts(): {
  catalogPort: AgentCatalogReadPort;
  recommendationPort: AgentRecommendationPort;
} {
  const ctxMap = new Map<string, RecommendationListingContext>([
    [
      LISTING_LOW_ID,
      makeListingContext({
        listingId: LISTING_LOW_ID,
        productId: PROD_1_ID,
        productName: "Kemeja Polos 2026",
        price: 100_000n,
        cogs: 83_000n, // total cost 85_000, net rev 90_000 => contrib 5_000 => 5% margin
        completeness: "ESTIMATED",
      }),
    ],
    [
      LISTING_INCOMPLETE_ID,
      makeListingContext({
        listingId: LISTING_INCOMPLETE_ID,
        productId: PROD_2_ID,
        productName: "Kemeja Linen",
        price: 120_000n,
        cogs: null,
        completeness: "INCOMPLETE",
      }),
    ],
  ]);

  const catalogPort: AgentCatalogReadPort = {
    listConnections: vi.fn().mockResolvedValue([
      {
        id: CONN_A_ID,
        provider: "simulator-a",
        displayName: "Toko Simulator A",
        isSimulator: true,
        status: "CONNECTED",
        capabilities: {
          readProducts: true,
          readPrice: true,
          writePrice: true,
          readOrders: false,
          readStock: false,
          writeStock: false,
        },
        lastSyncedAt: "2026-12-21T07:00:00.000Z",
        lastSyncErrorCode: null,
      },
    ]),
    listCatalogProducts: vi.fn().mockResolvedValue(makeCatalogProducts()),
    loadListingContexts: vi.fn().mockResolvedValue(ctxMap),
  };

  const recommendationPort: AgentRecommendationPort = {
    generateRecommendations: vi.fn().mockResolvedValue({
      workspaceId: WS_ID,
      mode: "TARGET_MARGIN",
      items: [
        {
          listingId: LISTING_LOW_ID,
          outcome: "READY",
          targetAlreadyMet: false,
          recommendation: {
            id: REC_1_ID,
            workspaceId: WS_ID,
            listingId: LISTING_LOW_ID,
            productId: PROD_1_ID,
            agentRunId: RUN_ID,
            mode: "TARGET_MARGIN",
            targetMarginPct: parseUnitIntervalDecimalRate("0.15"),
            explicitPrice: null,
            relativePricePct: null,
            expectedPrice: 100_000n,
            targetPrice: 114_000n,
            feeRate: parseUnitIntervalDecimalRate("0.10"),
            unitCost: 85_000n,
            currentContribution: 5_000n,
            targetContribution: 17_600n,
            currentMargin: parseUnitIntervalDecimalRate("0.05"),
            targetMargin: parseUnitIntervalDecimalRate("0.154386"),
            monthlyUnitsScaled: null,
            monthlyDelta: null,
            costVersion: 1,
            snapshotVersion: 1,
            costCompleteness: "ESTIMATED",
            currencyCode: "IDR",
            assumptions: {},
            riskScenarios: [],
            inputProvenance: {},
            status: "READY",
            expiresAt: null,
            createdAt: new Date("2026-12-21T08:00:00.000Z"),
          },
        },
      ],
      summary: {
        requestedCount: 1,
        readyCount: 1,
        rejectedCount: 0,
        aggregatedMonthlyImpact: {
          available: false,
          unavailableReason: "MISSING_VOLUME",
          totalMonthlyDelta: null,
          includedListingCount: 0,
          excludedListingCount: 1,
          periodStart: null,
          periodEnd: null,
          currencyCode: "IDR",
        },
      },
      correlationId: "corr-1",
    }),
  };

  return { catalogPort, recommendationPort };
}

describe("CP-03 deterministic margin_review workflow", () => {
  it("handles C01 greeting with zero tool calls", async () => {
    const { catalogPort, recommendationPort } = makePorts();
    const events: AgentEventPayload[] = [];
    const tools: string[] = [];

    const outcome = await executeFixedWorkflow({
      actor: ACTOR,
      runId: RUN_ID,
      request: { message: "Halo!", mode: "FIXED" },
      correlationId: "corr-greet",
      catalogPort,
      recommendationPort,
      proposalCreationPort: null,
      emitEvent: async (e) => {
        events.push(e);
      },
      recordToolCall: (t) => tools.push(t),
      checkDeadline: () => {},
    });

    expect(outcome.finalStatus).toBe("COMPLETED");
    expect(tools).toEqual([]);
    expect(catalogPort.listCatalogProducts).not.toHaveBeenCalled();
    expect(events.some((e) => e.type === "response_summary" && e.templateId === "greet")).toBe(
      true,
    );
  });

  it("evaluates ANALYSIS_ONLY deterministically, skips INCOMPLETE without coercing to 0, and tags ESTIMATED", async () => {
    const { catalogPort, recommendationPort } = makePorts();
    const events: AgentEventPayload[] = [];
    const tools: string[] = [];

    const outcome = await executeFixedWorkflow({
      actor: ACTOR,
      runId: RUN_ID,
      request: { message: "Halo, cek margin produk di bawah 10%", mode: "FIXED" },
      correlationId: "corr-analysis",
      catalogPort,
      recommendationPort,
      proposalCreationPort: null,
      emitEvent: async (e) => {
        events.push(e);
      },
      recordToolCall: (t) => tools.push(t),
      checkDeadline: () => {},
    });

    expect(outcome.finalStatus).toBe("COMPLETED");
    expect(tools).toEqual(["get_products", "get_cost_config", "calculate_margins"]);
    const summary = events.find((e) => e.type === "response_summary");
    expect(summary?.type).toBe("response_summary");
    if (summary?.type === "response_summary") {
      expect(summary.templateId).toBe("margin_list");
      expect(summary.body).toContain("ESTIMATED");
      expect(summary.body).toContain("INCOMPLETE");
      expect(summary.facts.incompleteCount).toBe(1);
      expect(summary.facts.lowMarginCount).toBe(1);
    }
  });

  it("emits WAITING_CLARIFICATION when product query is ambiguous across multiple products", async () => {
    const { catalogPort, recommendationPort } = makePorts();
    const events: AgentEventPayload[] = [];

    const outcome = await executeFixedWorkflow({
      actor: ACTOR,
      runId: RUN_ID,
      request: { message: 'Cek margin produk "Kemeja"', mode: "FIXED" },
      correlationId: "corr-ambig",
      catalogPort,
      recommendationPort,
      proposalCreationPort: null,
      emitEvent: async (e) => {
        events.push(e);
      },
      recordToolCall: () => {},
      checkDeadline: () => {},
    });

    expect(outcome.finalStatus).toBe("WAITING_CLARIFICATION");
    const clarification = events.find((e) => e.type === "clarification");
    expect(clarification?.type).toBe("clarification");
    if (clarification?.type === "clarification") {
      expect(clarification.kind).toBe("product");
      expect(clarification.options).toHaveLength(2);
      expect(clarification.requiresReplyToRunId).toBe(RUN_ID);
    }
  });

  it("never emits fake proposal_ref on PROPOSE when proposalCreationPort is null (DG-CORE-07-C)", async () => {
    const { catalogPort, recommendationPort } = makePorts();
    const events: AgentEventPayload[] = [];

    const outcome = await executeFixedWorkflow({
      actor: ACTOR,
      runId: RUN_ID,
      request: {
        message: "Buat proposal target margin 15%",
        mode: "FIXED",
        workflow: {
          type: "margin_review",
          action: "PROPOSE",
          maxMarginPct: "0.10",
          targetMarginPct: "0.15",
        },
      },
      correlationId: "corr-propose-null",
      catalogPort,
      recommendationPort,
      proposalCreationPort: null,
      emitEvent: async (e) => {
        events.push(e);
      },
      recordToolCall: () => {},
      checkDeadline: () => {},
    });

    expect(outcome.finalStatus).toBe("COMPLETED");
    expect(events.some((e) => e.type === "proposal_ref")).toBe(false);
    const summary = events.find((e) => e.type === "response_summary");
    expect(summary?.type).toBe("response_summary");
    if (summary?.type === "response_summary") {
      expect(summary.templateId).toBe("recommendation_ready");
      expect(summary.facts.proposalCreated).toBe(false);
    }
  });

  it("emits real proposal_ref only when ProposalCreationPort is wired and persists a proposal", async () => {
    const { catalogPort, recommendationPort } = makePorts();
    const events: AgentEventPayload[] = [];
    const proposalPort: ProposalCreationPort = {
      createDraftProposalFromRecommendations: vi.fn().mockResolvedValue({
        proposalId: PROP_1_ID,
        version: 1,
        itemCount: 1,
        expiresAt: new Date("2026-12-21T08:15:00.000Z"),
        status: "PENDING",
      }),
    };

    const outcome = await executeFixedWorkflow({
      actor: ACTOR,
      runId: RUN_ID,
      request: {
        message: "Buat proposal",
        mode: "FIXED",
        workflow: {
          type: "margin_review",
          action: "PROPOSE",
          maxMarginPct: "0.10",
          targetMarginPct: "0.15",
        },
      },
      correlationId: "corr-propose-wired",
      catalogPort,
      recommendationPort,
      proposalCreationPort: proposalPort,
      emitEvent: async (e) => {
        events.push(e);
      },
      recordToolCall: () => {},
      checkDeadline: () => {},
    });

    expect(outcome.finalStatus).toBe("COMPLETED");
    const propEvt = events.find((e) => e.type === "proposal_ref");
    expect(propEvt?.type).toBe("proposal_ref");
    if (propEvt?.type === "proposal_ref") {
      expect(propEvt.proposalId).toBe(PROP_1_ID);
      expect(propEvt.version).toBe(1);
    }
  });

  it("CP12-F01: discloses an incomplete catalog when the read cap is reached without matches", async () => {
    const { recommendationPort } = makePorts();
    let pageNumber = 0;
    const catalogPort: AgentCatalogReadPort = {
      listConnections: vi.fn().mockResolvedValue([]),
      listCatalogProducts: vi.fn().mockResolvedValue([]),
      listCatalogProductsPage: vi.fn(async () => {
        pageNumber += 1;
        return {
          items: [],
          nextCursor: `page-${pageNumber}`,
          hasMore: true,
        };
      }),
      loadListingContexts: vi.fn().mockResolvedValue(new Map()),
    };
    const events: AgentEventPayload[] = [];

    const outcome = await executeFixedWorkflow({
      actor: ACTOR,
      runId: RUN_ID,
      request: { message: "Cek margin produk", mode: "FIXED" },
      correlationId: "corr-catalog-truncated-no-match",
      catalogPort,
      recommendationPort,
      proposalCreationPort: null,
      emitEvent: async (event) => {
        events.push(event);
      },
      recordToolCall: () => {},
      checkDeadline: () => {},
    });

    expect(outcome.finalStatus).toBe("COMPLETED");
    expect(catalogPort.listCatalogProductsPage).toHaveBeenCalledTimes(20);
    const summary = events.find((event) => event.type === "response_summary");
    expect(summary?.type).toBe("response_summary");
    if (summary?.type === "response_summary") {
      expect(summary.facts.catalogTruncated).toBe(true);
      expect(summary.title).toContain("Belum Lengkap");
      expect(summary.body).toContain("hasil bersifat parsial");
      expect(summary.body).toContain("bagian katalog yang diperiksa");
    }
  });

  it("CP08-F01 + CP08-F02: follows cursor pagination beyond 100 products, expands hasMoreListings (>10 variants), rejects repeated cursors, and excludes ARCHIVED/INACTIVE/UNMAPPED entities", async () => {
    const { recommendationPort } = makePorts();
    const PROD_P2_ID = "e1111111-1111-4111-8111-111111111111";
    const PROD_ARCH_ID = "e2222222-2222-4222-8222-222222222222";
    const LISTING_ACTIVE_ID = "e3333333-3333-4333-8333-333333333333";
    const LISTING_INACTIVE_ID = "e4444444-4444-4444-8444-444444444444";
    const LISTING_EXTRA_11 = "e5555555-5555-4555-8555-555555555555";

    const ctxMap = new Map<string, RecommendationListingContext>([
      [
        LISTING_ACTIVE_ID,
        makeListingContext({
          listingId: LISTING_ACTIVE_ID,
          productId: PROD_P2_ID,
          productName: "Produk Halaman 2",
          price: 100_000n,
          cogs: 83_000n,
          completeness: "COMPLETE",
        }),
      ],
      [
        LISTING_EXTRA_11,
        makeListingContext({
          listingId: LISTING_EXTRA_11,
          productId: PROD_P2_ID,
          productName: "Produk Halaman 2",
          price: 100_000n,
          cogs: 83_000n,
          completeness: "COMPLETE",
        }),
      ],
      [
        LISTING_INACTIVE_ID,
        {
          ...makeListingContext({
            listingId: LISTING_INACTIVE_ID,
            productId: PROD_P2_ID,
            productName: "Produk Halaman 2",
            price: 100_000n,
            cogs: 83_000n,
            completeness: "COMPLETE",
          }),
          listing: {
            ...makeListingContext({
              listingId: LISTING_INACTIVE_ID,
              productId: PROD_P2_ID,
              productName: "Produk Halaman 2",
              price: 100_000n,
              cogs: 83_000n,
              completeness: "COMPLETE",
            }).listing,
            status: "INACTIVE",
          },
        },
      ],
    ]);

    const catalogPort: AgentCatalogReadPort = {
      listConnections: vi.fn().mockResolvedValue([]),
      listCatalogProducts: vi.fn().mockResolvedValue([]),
      listCatalogProductsPage: vi
        .fn()
        .mockResolvedValueOnce({
          items: [
            {
              id: PROD_ARCH_ID,
              sku: "ARC-1",
              name: "Produk Arsip",
              category: null,
              unit: "pcs",
              status: "ARCHIVED",
              cost: null,
              listings: [],
              hasMoreListings: false,
            },
          ],
          nextCursor: PROD_ARCH_ID,
          hasMore: true,
        })
        .mockResolvedValueOnce({
          items: [
            {
              id: PROD_P2_ID,
              sku: "P2-001",
              name: "Produk Halaman 2",
              category: null,
              unit: "pcs",
              status: "ACTIVE",
              cost: null,
              listings: [
                {
                  id: LISTING_ACTIVE_ID,
                  connectionId: CONN_A_ID,
                  provider: "simulator-a",
                  externalListingId: "ext-p2-1",
                  externalVariantId: null,
                  variantLabel: "40",
                  providerSku: null,
                  title: "Produk Halaman 2",
                  price: "100000",
                  currencyCode: "IDR",
                  stockSnapshot: null,
                  status: "ACTIVE",
                  freshness: "FRESH",
                  observedAt: "2026-12-21T07:00:00.000Z",
                  requiresReconciliation: false,
                },
                {
                  id: LISTING_INACTIVE_ID,
                  connectionId: CONN_A_ID,
                  provider: "simulator-a",
                  externalListingId: "ext-p2-2",
                  externalVariantId: null,
                  variantLabel: "42",
                  providerSku: null,
                  title: "Produk Halaman 2",
                  price: "100000",
                  currencyCode: "IDR",
                  stockSnapshot: null,
                  status: "INACTIVE",
                  freshness: "FRESH",
                  observedAt: "2026-12-21T07:00:00.000Z",
                  requiresReconciliation: false,
                },
              ],
              hasMoreListings: true,
            },
          ],
          nextCursor: null,
          hasMore: false,
        }),
      listActiveListingIdsByProductIds: vi
        .fn()
        .mockResolvedValue([LISTING_ACTIVE_ID, LISTING_EXTRA_11]),
      loadListingContexts: vi.fn().mockResolvedValue(ctxMap),
    };

    const events: AgentEventPayload[] = [];
    const outcome = await executeFixedWorkflow({
      actor: ACTOR,
      runId: RUN_ID,
      request: { message: "Cek margin produk di bawah target.", mode: "FIXED" },
      correlationId: "corr-cp08-page",
      catalogPort,
      recommendationPort,
      proposalCreationPort: null,
      emitEvent: async (e) => {
        events.push(e);
      },
      recordToolCall: () => {},
      checkDeadline: () => {},
    });

    expect(outcome.finalStatus).toBe("COMPLETED");
    expect(catalogPort.listCatalogProductsPage).toHaveBeenCalledTimes(2);
    expect(catalogPort.listActiveListingIdsByProductIds).toHaveBeenCalledWith(
      WS_ID,
      [PROD_P2_ID],
      undefined,
    );
    const summary = events.find((e) => e.type === "response_summary");
    expect(summary?.type).toBe("response_summary");
    if (summary?.type === "response_summary") {
      expect(summary.facts.lowMarginCount).toBe(2);
      expect(summary.facts.evaluatedCount).toBe(2);
    }

    // Repeated cursor fails cleanly with INTERNAL_ERROR (never infinite loops)
    const badCursorPort: AgentCatalogReadPort = {
      listConnections: vi.fn().mockResolvedValue([]),
      listCatalogProducts: vi.fn().mockResolvedValue([]),
      listCatalogProductsPage: vi.fn().mockResolvedValue({
        items: [],
        nextCursor: PROD_ARCH_ID,
        hasMore: true,
      }),
      loadListingContexts: vi.fn().mockResolvedValue(new Map()),
    };
    await expect(
      executeFixedWorkflow({
        actor: ACTOR,
        runId: RUN_ID,
        request: { message: "Cek margin produk", mode: "FIXED" },
        correlationId: "corr-bad-cursor",
        catalogPort: badCursorPort,
        recommendationPort,
        proposalCreationPort: null,
        emitEvent: async () => {},
        recordToolCall: () => {},
        checkDeadline: () => {},
      }),
    ).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
  });

  it("CP08-F03: preserves explicit user listing selection (14% margin) without hidden 10% filter, and applies filter only when explicit", async () => {
    const HIGH_MARGIN_ID = "f1111111-1111-4111-8111-111111111111";
    const highMarginCtx = makeListingContext({
      listingId: HIGH_MARGIN_ID,
      productId: PROD_1_ID,
      productName: "Jaket Premium",
      price: 100_000n,
      cogs: 74_000n, // unit cost 76_000, net 90_000 => contrib 14_000 => 14% margin
      completeness: "COMPLETE",
    });

    const { recommendationPort } = makePorts();
    const catalogPort: AgentCatalogReadPort = {
      listConnections: vi.fn().mockResolvedValue([]),
      listCatalogProducts: vi.fn().mockResolvedValue([]),
      loadListingContexts: vi.fn().mockResolvedValue(new Map([[HIGH_MARGIN_ID, highMarginCtx]])),
    };

    // Without explicit maxMarginPct -> 14% listing is shown (not dropped as no_data!)
    const eventsNoFilter: AgentEventPayload[] = [];
    await executeFixedWorkflow({
      actor: ACTOR,
      runId: RUN_ID,
      request: {
        message: "Cek margin listing ini",
        mode: "FIXED",
        workflow: {
          type: "margin_review",
          action: "ANALYSIS_ONLY",
          listingIds: [HIGH_MARGIN_ID],
        },
      },
      correlationId: "corr-explicit-no-filter",
      catalogPort,
      recommendationPort,
      proposalCreationPort: null,
      emitEvent: async (e) => {
        eventsNoFilter.push(e);
      },
      recordToolCall: () => {},
      checkDeadline: () => {},
    });
    const summary1 = eventsNoFilter.find((e) => e.type === "response_summary");
    expect(summary1?.type).toBe("response_summary");
    if (summary1?.type === "response_summary") {
      expect(summary1.templateId).toBe("margin_list");
      expect(summary1.body).toContain("14%");
    }

    // With explicit maxMarginPct: "0.10" -> 14% listing IS filtered out
    const eventsFiltered: AgentEventPayload[] = [];
    await executeFixedWorkflow({
      actor: ACTOR,
      runId: RUN_ID,
      request: {
        message: "Cek margin listing ini di bawah 10%",
        mode: "FIXED",
        workflow: {
          type: "margin_review",
          action: "ANALYSIS_ONLY",
          maxMarginPct: "0.10",
          listingIds: [HIGH_MARGIN_ID],
        },
      },
      correlationId: "corr-explicit-filtered",
      catalogPort,
      recommendationPort,
      proposalCreationPort: null,
      emitEvent: async (e) => {
        eventsFiltered.push(e);
      },
      recordToolCall: () => {},
      checkDeadline: () => {},
    });
    const summary2 = eventsFiltered.find((e) => e.type === "response_summary");
    expect(summary2?.type).toBe("response_summary");
    if (summary2?.type === "response_summary") {
      expect(summary2.templateId).toBe("no_data");
    }
  });

  it("CP08-F04: never forwards targetAlreadyMet / expectedPrice===targetPrice no-op recommendations to ProposalCreationPort", async () => {
    const { catalogPort } = makePorts();
    const REC_NOOP_ID = "99999999-9999-4999-8999-999999999998";
    const proposalPort: ProposalCreationPort = {
      createDraftProposalFromRecommendations: vi.fn().mockResolvedValue({
        proposalId: PROP_1_ID,
        version: 1,
        itemCount: 1,
        expiresAt: new Date("2026-12-21T08:15:00.000Z"),
        status: "PENDING",
      }),
    };

    const allNoopRecPort: AgentRecommendationPort = {
      generateRecommendations: vi.fn().mockResolvedValue({
        workspaceId: WS_ID,
        mode: "TARGET_MARGIN",
        items: [
          {
            listingId: LISTING_LOW_ID,
            outcome: "READY",
            targetAlreadyMet: true,
            recommendation: {
              id: REC_NOOP_ID,
              workspaceId: WS_ID,
              listingId: LISTING_LOW_ID,
              productId: PROD_1_ID,
              agentRunId: RUN_ID,
              mode: "TARGET_MARGIN",
              targetMarginPct: parseUnitIntervalDecimalRate("0.15"),
              explicitPrice: null,
              relativePricePct: null,
              expectedPrice: 100_000n,
              targetPrice: 100_000n,
              feeRate: parseUnitIntervalDecimalRate("0.10"),
              unitCost: 70_000n,
              currentContribution: 20_000n,
              targetContribution: 20_000n,
              currentMargin: parseUnitIntervalDecimalRate("0.20"),
              targetMargin: parseUnitIntervalDecimalRate("0.20"),
              monthlyUnitsScaled: null,
              monthlyDelta: null,
              costVersion: 1,
              snapshotVersion: 1,
              costCompleteness: "COMPLETE",
              currencyCode: "IDR",
              assumptions: {},
              riskScenarios: [],
              inputProvenance: {},
              status: "READY",
              expiresAt: null,
              createdAt: new Date("2026-12-21T08:00:00.000Z"),
            },
          },
        ],
        summary: {
          requestedCount: 1,
          readyCount: 1,
          rejectedCount: 0,
          aggregatedMonthlyImpact: {
            available: false,
            unavailableReason: "MISSING_VOLUME",
            totalMonthlyDelta: null,
            includedListingCount: 0,
            excludedListingCount: 1,
            periodStart: null,
            periodEnd: null,
            currencyCode: "IDR",
          },
        },
        correlationId: "corr-noop",
      }),
    };

    const events: AgentEventPayload[] = [];
    await executeFixedWorkflow({
      actor: ACTOR,
      runId: RUN_ID,
      request: {
        message: "Buat proposal",
        mode: "FIXED",
        workflow: {
          type: "margin_review",
          action: "PROPOSE",
          listingIds: [LISTING_LOW_ID],
          targetMarginPct: "0.15",
        },
      },
      correlationId: "corr-noop",
      catalogPort,
      recommendationPort: allNoopRecPort,
      proposalCreationPort: proposalPort,
      emitEvent: async (e) => {
        events.push(e);
      },
      recordToolCall: () => {},
      checkDeadline: () => {},
    });

    expect(proposalPort.createDraftProposalFromRecommendations).not.toHaveBeenCalled();
    expect(events.some((e) => e.type === "proposal_ref")).toBe(false);
  });

  it("CP08-F05 + CP08-F06 + CP08-F07: bounds long labels (<=240) and body (<=4000), discloses missing fee/price & bullet truncation, and emits failed progress on calculation error", async () => {
    const { recommendationPort } = makePorts();
    const longName = `${"Kemeja Flanel Super Panjang ".repeat(9)}\nINJECT`;
    const longVariant = "Ukuran 40 ".repeat(18);
    const longConn = "Toko Marketplace Sangat Panjang ".repeat(6);

    // Build 12 low-margin listings + 1 missing fee + 1 missing price -> tests bullet truncation (>10), label clamping, body <=4000, skip disclosure
    const ctxMap = new Map<string, RecommendationListingContext>();
    const allIds: string[] = [];
    for (let i = 1; i <= 12; i += 1) {
      const id = `a0000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
      allIds.push(id);
      const base = makeListingContext({
        listingId: id,
        productId: PROD_1_ID,
        productName: longName,
        price: 140_000n,
        cogs: 120_000n,
        completeness: "COMPLETE",
      });
      ctxMap.set(id, {
        ...base,
        listing: { ...base.listing, variantLabel: longVariant },
        connection: { ...base.connection, displayName: longConn },
      });
    }
    const missingFeeId = "a0000000-0000-4000-8000-000000000098";
    const missingPriceId = "a0000000-0000-4000-8000-000000000099";
    allIds.push(missingFeeId, missingPriceId);
    const mfBase = makeListingContext({
      listingId: missingFeeId,
      productId: PROD_1_ID,
      productName: "Produk Tanpa Fee",
      price: 100_000n,
      cogs: 70_000n,
      completeness: "COMPLETE",
    });
    ctxMap.set(missingFeeId, { ...mfBase, connection: { ...mfBase.connection, feeRate: null } });
    const mpBase = makeListingContext({
      listingId: missingPriceId,
      productId: PROD_1_ID,
      productName: "Produk Tanpa Harga",
      price: 100_000n,
      cogs: 70_000n,
      completeness: "COMPLETE",
    });
    ctxMap.set(missingPriceId, { ...mpBase, listing: { ...mpBase.listing, price: null } });

    const catalogPort: AgentCatalogReadPort = {
      listConnections: vi.fn().mockResolvedValue([]),
      listCatalogProducts: vi.fn().mockResolvedValue([
        {
          id: PROD_1_ID,
          sku: "LONG-SKU",
          name: longName,
          category: null,
          unit: "pcs",
          status: "ACTIVE",
          cost: null,
          listings: allIds.map((id) => ({
            id,
            connectionId: CONN_A_ID,
            provider: "simulator-a",
            externalListingId: `ext-${id.slice(-4)}`,
            externalVariantId: null,
            variantLabel: longVariant,
            providerSku: null,
            title: longName,
            price: "140000",
            currencyCode: "IDR",
            stockSnapshot: null,
            status: "ACTIVE",
            freshness: "FRESH",
            observedAt: "2026-12-21T07:00:00.000Z",
            requiresReconciliation: false,
          })),
          hasMoreListings: false,
        },
      ]),
      loadListingContexts: vi.fn().mockResolvedValue(ctxMap),
    };

    // 1) ANALYSIS_ONLY: body <= 4000, discloses >10 bullets, missing fee, and missing price
    const analysisEvents: AgentEventPayload[] = [];
    await executeFixedWorkflow({
      actor: ACTOR,
      runId: RUN_ID,
      request: { message: "Cek margin produk di bawah 10%", mode: "FIXED" },
      correlationId: "corr-long-analysis",
      catalogPort,
      recommendationPort,
      proposalCreationPort: null,
      emitEvent: async (e) => {
        analysisEvents.push(e);
      },
      recordToolCall: () => {},
      checkDeadline: () => {},
    });
    const summary = analysisEvents.find((e) => e.type === "response_summary");
    expect(summary?.type).toBe("response_summary");
    if (summary?.type === "response_summary") {
      expect(summary.body.length).toBeLessThanOrEqual(4000);
      expect(summary.body).toContain("Menampilkan 10 dari 12 listing");
      expect(summary.body).toContain("tarif fee koneksi belum dikonfigurasi");
      expect(summary.body).toContain("harga listing belum tersedia");
      expect(summary.facts.missingFeeCount).toBe(1);
      expect(summary.facts.missingPriceCount).toBe(1);
    }

    // 2) RECOMMEND with >10 eligible listings -> clarification options bounded <= 240 chars & newline-sanitized
    const scopeEvents: AgentEventPayload[] = [];
    const scopeOutcome = await executeFixedWorkflow({
      actor: ACTOR,
      runId: RUN_ID,
      request: {
        message: "Rekomendasi target 15%",
        mode: "FIXED",
        workflow: { type: "margin_review", action: "RECOMMEND", targetMarginPct: "0.15" },
      },
      correlationId: "corr-scope-bound",
      catalogPort,
      recommendationPort,
      proposalCreationPort: null,
      emitEvent: async (e) => {
        scopeEvents.push(e);
      },
      recordToolCall: () => {},
      checkDeadline: () => {},
    });
    expect(scopeOutcome.finalStatus).toBe("WAITING_CLARIFICATION");
    const clarify = scopeEvents.find((e) => e.type === "clarification");
    expect(clarify?.type).toBe("clarification");
    if (clarify?.type === "clarification") {
      expect(clarify.options.every((o) => o.label.length <= 240 && !o.label.includes("\n"))).toBe(
        true,
      );
    }

    // 3) CP08-F07: Calculation failure inside calculate_margins emits failed progress and never done
    const brokenCtx = makeListingContext({
      listingId: LISTING_LOW_ID,
      productId: PROD_1_ID,
      productName: "Produk Invalid",
      price: 100_000n,
      cogs: 0n, // invalid zero unit cost triggers evaluateListingProfitability error
      completeness: "COMPLETE",
    });
    const brokenCost = { ...brokenCtx.latestCost!, packaging: 0n };
    const brokenCatalogPort: AgentCatalogReadPort = {
      listConnections: vi.fn().mockResolvedValue([]),
      listCatalogProducts: vi.fn().mockResolvedValue([]),
      loadListingContexts: vi
        .fn()
        .mockResolvedValue(new Map([[LISTING_LOW_ID, { ...brokenCtx, latestCost: brokenCost }]])),
    };
    const failEvents: AgentEventPayload[] = [];
    const toolStatuses: string[] = [];
    await expect(
      executeFixedWorkflow({
        actor: ACTOR,
        runId: RUN_ID,
        request: {
          message: "Cek margin",
          mode: "FIXED",
          workflow: {
            type: "margin_review",
            action: "ANALYSIS_ONLY",
            listingIds: [LISTING_LOW_ID],
          },
        },
        correlationId: "corr-calc-fail",
        catalogPort: brokenCatalogPort,
        recommendationPort,
        proposalCreationPort: null,
        emitEvent: async (e) => {
          failEvents.push(e);
        },
        recordToolCall: (t, s) => toolStatuses.push(`${t}:${s}`),
        checkDeadline: () => {},
      }),
    ).rejects.toThrow();

    expect(toolStatuses).toContain("calculate_margins:failed");
    expect(
      failEvents.some(
        (e) => e.type === "progress" && e.toolName === "calculate_margins" && e.status === "failed",
      ),
    ).toBe(true);
    expect(
      failEvents.some(
        (e) => e.type === "progress" && e.toolName === "calculate_margins" && e.status === "done",
      ),
    ).toBe(false);
  });
});
