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
});
