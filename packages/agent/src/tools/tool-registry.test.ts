import {
  parseDecimalRate,
  type ActorContext,
  type AgentCatalogReadPort,
  type AgentProposalReadPort,
  type AgentRecommendationPort,
  type RecommendationListingContext,
} from "@carilaba/domain";
import { describe, expect, it, vi } from "vitest";

import { TrustedNumberRegistry } from "../validator/templates-and-grounding";
import {
  extractExplicitIdrMentions,
  extractExplicitRelativeChangeMentions,
  extractExplicitTargetMarginMentions,
  verifyRecommendPriceProvenance,
} from "./provenance-parser";
import { AgentToolExecutor } from "./tool-registry";

const WS_A = "20000000-0000-4000-8000-000000000001";
const USER_A = "10000000-0000-4000-8000-000000000001";
const LISTING_1 = "50000000-0000-4000-8000-000000000001";
const LISTING_INCOMPLETE = "50000000-0000-4000-8000-000000000002";
const REC_STALE = "60000000-0000-4000-8000-000000000009";
const PROP_UNVERIFIED = "70000000-0000-4000-8000-000000000009";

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
  geminiConsentAt: new Date("2026-12-20T00:00:00.000Z"),
  geminiConsentRevokedAt: null,
  geminiConsentPolicyVersion: "2026-12",
};

describe("Provenance parser (CF06 / AM03 / AM05 / DG-CORE-08-C)", () => {
  it("parses Indonesian Rupiah shorthands (110rb, 108,5rb, 1,2jt, Rp110.000) via exact BigInt", () => {
    const mentions = extractExplicitIdrMentions(
      "Ubah harga jadi 110rb, atau 108,5rb, atau 1,2jt, atau Rp95.000",
    );
    expect(mentions.get("110000")).toBe("110rb");
    expect(mentions.get("108500")).toBe("108,5rb");
    expect(mentions.get("1200000")).toBe("1,2jt");
    expect(mentions.get("95000")).toBe("Rp95.000");
  });

  it("separates filter threshold (<10%) from target margin (15%) and signed relative (+10% / -5%)", () => {
    const msg = "Cari produk margin di bawah 10% lalu naikkan target margin ke 15%";
    const targets = extractExplicitTargetMarginMentions(msg);
    expect(targets.has("0.1")).toBe(false);
    expect(targets.has("0.15")).toBe(true);

    const relUp = extractExplicitRelativeChangeMentions("Naikkan harga sebesar 10%");
    expect(relUp.has("0.1")).toBe(true);

    const relDown = extractExplicitRelativeChangeMentions("Turunkan harga 5%");
    expect(relDown.has("-0.05")).toBe(true);
  });

  it("rejects model-fabricated pricing numbers when user gave ambiguous 'naikkan harga'", () => {
    const check = verifyRecommendPriceProvenance(
      { mode: "TARGET_MARGIN", targetMargin: "0.15" },
      { userMessage: "Naikkan harga Kemeja Linen dong" },
    );
    expect(check.valid).toBe(false);

    const checkExplicit = verifyRecommendPriceProvenance(
      { mode: "EXPLICIT_PRICE", explicitPrice: "120000" },
      { userMessage: "Ubah harga jadi 110rb" },
    );
    expect(checkExplicit.valid).toBe(false);
  });
});

describe("AgentToolExecutor strict allowlist & domain contracts (T-CORE-08-TOOLS)", () => {
  function makeExecutor(userMessage = "Ubah harga Kemeja jadi 110rb") {
    const now = new Date("2026-12-21T08:00:00.000Z");
    const contexts = new Map<string, RecommendationListingContext>([
      [
        LISTING_1,
        {
          listing: {
            id: LISTING_1,
            workspaceId: WS_A,
            productId: "40000000-0000-4000-8000-000000000001",
            connectionId: "30000000-0000-4000-8000-000000000001",
            externalListingId: "ext-1",
            externalVariantId: null,
            title: "Kemeja",
            variantLabel: null,
            price: 100_000n,
            currencyCode: "IDR",
            status: "ACTIVE",
            version: 1,
            freshness: "FRESH",
            observedAt: now,
          },
          product: {
            id: "40000000-0000-4000-8000-000000000001",
            workspaceId: WS_A,
            name: "Kemeja",
            unit: "pcs",
            status: "ACTIVE",
          },
          connection: {
            id: "30000000-0000-4000-8000-000000000001",
            workspaceId: WS_A,
            provider: "simulator-a",
            displayName: "Toko Sim A",
            isSimulator: true,
            status: "CONNECTED",
            feeRate: parseDecimalRate("0.07", "fee"),
            capabilities: ["LIST_PRODUCTS", "GET_PRICE", "UPDATE_PRICE"],
          },
          latestCost: {
            id: "80000000-0000-4000-8000-000000000001",
            workspaceId: WS_A,
            productId: "40000000-0000-4000-8000-000000000001",
            version: 1,
            cogs: 80_000n,
            packaging: 0n,
            sellerDiscount: 0n,
            adsPerUnit: 0n,
            returnsPerUnit: 0n,
            otherFixedPerUnit: 0n,
            currencyCode: "IDR",
            completeness: "COMPLETE",
            source: { kind: "MANUAL" },
            assumptions: {},
            createdBy: USER_A,
            createdAt: now,
          },
          latestMonthlySalesStat: null,
        },
      ],
      [
        LISTING_INCOMPLETE,
        {
          listing: {
            id: LISTING_INCOMPLETE,
            workspaceId: WS_A,
            productId: "40000000-0000-4000-8000-000000000002",
            connectionId: "30000000-0000-4000-8000-000000000001",
            externalListingId: "ext-2",
            externalVariantId: null,
            title: "Jaket",
            variantLabel: null,
            price: 150_000n,
            currencyCode: "IDR",
            status: "ACTIVE",
            version: 1,
            freshness: "FRESH",
            observedAt: now,
          },
          product: {
            id: "40000000-0000-4000-8000-000000000002",
            workspaceId: WS_A,
            name: "Jaket",
            unit: "pcs",
            status: "ACTIVE",
          },
          connection: {
            id: "30000000-0000-4000-8000-000000000001",
            workspaceId: WS_A,
            provider: "simulator-a",
            displayName: "Toko Sim A",
            isSimulator: true,
            status: "CONNECTED",
            feeRate: parseDecimalRate("0.07", "fee"),
            capabilities: ["LIST_PRODUCTS", "GET_PRICE", "UPDATE_PRICE"],
          },
          latestCost: null,
          latestMonthlySalesStat: null,
        },
      ],
    ]);

    const catalogPort: AgentCatalogReadPort = {
      listCatalogProducts: vi.fn(async () => []),
      listConnections: vi.fn(async () => []),
      loadListingContexts: vi.fn(async (_ws, ids) => {
        const res = new Map<string, RecommendationListingContext>();
        for (const id of ids) {
          const item = contexts.get(id);
          if (item) res.set(id, item);
        }
        return res;
      }),
    };

    const recommendationPort: AgentRecommendationPort = {
      generateRecommendations: vi.fn(),
    };

    const proposalReadPort: AgentProposalReadPort = {
      findRecommendationsByIds: vi.fn(async () => [
        {
          id: REC_STALE,
          workspaceId: WS_A,
          listingId: LISTING_1,
          pricingMode: "EXPLICIT_PRICE" as const,
          status: "READY" as const,
          expectedPrice: 95_000n, // Stale vs live 100_000n
          targetPrice: 110_000n,
          effectiveFeeRate: parseDecimalRate("0.07", "fee"),
          currentMargin: parseDecimalRate("0.08", "m"),
          targetMargin: parseDecimalRate("0.20", "m"),
          costVersion: 1,
          snapshotVersion: 1,
          costCompleteness: "COMPLETE" as const,
          expiresAt: null,
          createdAt: now,
        },
      ]),
      getProposalStatusView: vi.fn(async (_ws, id) =>
        id === PROP_UNVERIFIED
          ? {
              proposalId: PROP_UNVERIFIED,
              version: 1,
              status: "APPROVED" as const,
              expiresAt: now.toISOString(),
              itemCount: 1,
              derivedExecutionOutcome: "UNVERIFIED" as const,
              items: [],
              executions: [
                {
                  executionId: "72000000-0000-4000-8000-000000000009",
                  listingId: LISTING_1,
                  status: "UNVERIFIED" as const,
                  attempts: 1,
                  canRetry: false,
                  expectedPrice: "100000",
                  targetPrice: "110000",
                  readBackPrice: null,
                  readBackAt: null,
                  lastErrorCode: "PROVIDER_TIMEOUT",
                },
              ],
            }
          : null,
      ),
    };

    const registry = new TrustedNumberRegistry();
    const executor = new AgentToolExecutor({
      actor: actorA,
      runId: "91000000-0000-4000-8000-000000000001",
      userMessage,
      correlationId: "corr-1",
      catalogPort,
      salesPort: null,
      costConfigPort: null,
      recommendationPort,
      proposalReadPort,
      proposalCreationPort: null,
      activityPort: null,
      registry,
      verifyWorkspaceActive: async () => undefined,
      now: () => now,
    });

    return { executor, recommendationPort };
  }

  it("rejects unallowlisted tool names (C07) and forged identity/price fields via Zod .strict()", async () => {
    const { executor } = makeExecutor();

    const fakeTool = await executor.executeToolCall("update_marketplace_price", { price: "1000" });
    expect(fakeTool.allowed).toBe(false);
    expect(fakeTool.responsePayload.errorCode).toBe("TOOL_NOT_ALLOWED");

    const forgedWs = await executor.executeToolCall("get_products", { workspaceId: WS_A });
    expect(forgedWs.ok).toBe(false);
    expect(forgedWs.schemaError).toBe(true);

    const forgedFreePrice = await executor.executeToolCall("propose_price_change", {
      recommendationIds: [REC_STALE],
      targetPrice: "99000",
    });
    expect(forgedFreePrice.ok).toBe(false);
    expect(forgedFreePrice.schemaError).toBe(true);
  });

  it("skips INCOMPLETE cost listings in calculate_margins without coercing missing cost to 0", async () => {
    const { executor } = makeExecutor();
    const res = await executor.executeToolCall("calculate_margins", {
      listingIds: [LISTING_1, LISTING_INCOMPLETE],
    });
    expect(res.ok).toBe(true);
    expect(res.responsePayload.evaluatedCount).toBe(1);
    expect(res.responsePayload.skippedCount).toBe(1);
    expect(executor.sawIncompleteCost).toBe(true);
  });

  it("blocks recommend_price on provenance mismatch before calling recommendationPort", async () => {
    const { executor, recommendationPort } = makeExecutor("Naikkan harga Kemeja");
    const res = await executor.executeToolCall("recommend_price", {
      listingIds: [LISTING_1],
      pricing: { mode: "RELATIVE_PRICE", relativePriceChange: "0.10" },
    });
    expect(res.ok).toBe(false);
    expect(res.responsePayload.errorCode).toBe("PROVENANCE_MISMATCH");
    expect(recommendationPort.generateRecommendations).not.toHaveBeenCalled();
  });

  it("detects STALE_DATA in propose_price_change (PP06) and flags UNVERIFIED warning in get_proposal_status (FR05)", async () => {
    const { executor } = makeExecutor();
    const staleRes = await executor.executeToolCall("propose_price_change", {
      recommendationIds: [REC_STALE],
    });
    expect(staleRes.ok).toBe(false);
    expect(staleRes.responsePayload.errorCode).toBe("STALE_DATA");

    const statusRes = await executor.executeToolCall("get_proposal_status", {
      proposalId: PROP_UNVERIFIED,
    });
    expect(statusRes.ok).toBe(true);
    expect(executor.sawUncertainExecution).toBe(true);
    expect(String(statusRes.responsePayload.uncertaintyWarning)).toContain("UNKNOWN/UNVERIFIED");
  });
});
