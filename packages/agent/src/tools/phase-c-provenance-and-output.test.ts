import {
  parseDecimalRate,
  RISK_SENSITIVITY_DISCLAIMER,
  type ActorContext,
  type AgentCatalogReadPort,
  type AgentRecommendationPort,
} from "@carilaba/domain";
import { describe, expect, it, vi } from "vitest";

import { routeLocalFixedRequest } from "../router/local-router";
import {
  TrustedNumberRegistry,
  validateNumberGrounding,
} from "../validator/templates-and-grounding";
import {
  extractExplicitIdrMentions,
  extractExplicitRelativeChangeMentions,
  extractExplicitTargetMarginMentions,
  verifyRecommendPriceProvenance,
} from "./provenance-parser";
import { AgentToolExecutor } from "./tool-registry";

const WS_A = "20000000-0000-4000-8000-000000000001";
const USER_A = "10000000-0000-4000-8000-000000000001";
const LISTING_A = "50000000-0000-4000-8000-000000000001";
const PROD_A = "40000000-0000-4000-8000-000000000001";
const REC_A = "60000000-0000-4000-8000-000000000001";
const NOW = new Date("2026-12-25T10:00:00.000Z");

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

describe("Phase C — Provenance Parser Hardening, Router Inversion & recommend_price Output Quality", () => {
  describe("PHC-02: Zero 3-digit truncation & zero TARGET_MARGIN <-> RELATIVE_PRICE confusion", () => {
    it("never truncates 3-digit percentages (115%, 120%) or grouped IDR shorthands (10.500rb)", () => {
      expect(extractExplicitTargetMarginMentions("Target margin 115%").size).toBe(0);
      expect(extractExplicitRelativeChangeMentions("Naikkan harga 120%").size).toBe(0);
      expect(extractExplicitIdrMentions("Ubah harga jadi 10.500rb").has("500000")).toBe(false);

      expect(
        verifyRecommendPriceProvenance(
          { mode: "TARGET_MARGIN", targetMargin: "0.15" },
          { userMessage: "Target margin 115%" },
        ).valid,
      ).toBe(false);
      expect(
        verifyRecommendPriceProvenance(
          { mode: "RELATIVE_PRICE", relativePriceChange: "0.20" },
          { userMessage: "Naikkan harga 120%" },
        ).valid,
      ).toBe(false);
    });

    it("prevents TARGET_MARGIN phrasings from passing RELATIVE_PRICE provenance", () => {
      for (const msg of [
        "Naikkan margin jadi 15%",
        "Naikkan margin Kemeja Linen jadi 15%",
        "Naikkan untung Kaos jadi 15%",
      ]) {
        expect(extractExplicitTargetMarginMentions(msg).has("0.15")).toBe(true);
        expect(extractExplicitRelativeChangeMentions(msg).has("0.15")).toBe(false);
        expect(
          verifyRecommendPriceProvenance(
            { mode: "RELATIVE_PRICE", relativePriceChange: "0.15" },
            { userMessage: msg },
          ).valid,
        ).toBe(false);
      }
    });

    it("prevents RELATIVE_PRICE phrasings from passing TARGET_MARGIN provenance", () => {
      for (const [msg, expected] of [
        ["Naikkan harga Kaos A 10%", "0.1"],
        ["Turunkan harga Kaos Polos 5%", "-0.05"],
      ] as const) {
        expect(extractExplicitRelativeChangeMentions(msg).has(expected)).toBe(true);
        expect(extractExplicitTargetMarginMentions(msg).size).toBe(0);
        expect(
          verifyRecommendPriceProvenance(
            { mode: "TARGET_MARGIN", targetMargin: expected.replace("-", "") },
            { userMessage: msg },
          ).valid,
        ).toBe(false);
      }
    });

    it("rejects ambiguous bare 'Naikkan 10%' for both modes so clarification is enforced", () => {
      expect(extractExplicitTargetMarginMentions("Naikkan 10%").size).toBe(0);
      expect(extractExplicitRelativeChangeMentions("Naikkan 10%").size).toBe(0);
      expect(
        verifyRecommendPriceProvenance(
          { mode: "RELATIVE_PRICE", relativePriceChange: "0.10" },
          { userMessage: "Naikkan 10%" },
        ).valid,
      ).toBe(false);
      expect(
        verifyRecommendPriceProvenance(
          { mode: "TARGET_MARGIN", targetMargin: "0.10" },
          { userMessage: "Naikkan 10%" },
        ).valid,
      ).toBe(false);
    });

    it("accepts structuredWorkflowPricing derived from workflow.targetMarginPct", () => {
      const check = verifyRecommendPriceProvenance(
        { mode: "TARGET_MARGIN", targetMargin: "0.18" },
        {
          userMessage: "Tolong review margin toko saya",
          structuredWorkflowPricing: { mode: "TARGET_MARGIN", targetMargin: "0.18" },
        },
      );
      expect(check.valid).toBe(true);
    });
  });

  describe("PHC-07: local-router rejects threshold/target inversion against workflow defaults", () => {
    it("returns clarification_needed (target_below_threshold) when explicit target < 10% default or explicit max > 15% default", () => {
      const r1 = routeLocalFixedRequest({
        message: "Rekomendasi harga target margin 8%",
      });
      expect(r1.kind).toBe("clarification_needed");
      if (r1.kind === "clarification_needed") {
        expect(r1.reason).toBe("target_below_threshold");
      }

      const r2 = routeLocalFixedRequest({
        message: "Rekomendasi harga margin di bawah 20%",
      });
      expect(r2.kind).toBe("clarification_needed");
      if (r2.kind === "clarification_needed") {
        expect(r2.reason).toBe("target_below_threshold");
      }

      // ANALYSIS_ONLY with margin di bawah 20% remains allowed (no pricing target applied)
      const r3 = routeLocalFixedRequest({
        message: "Cek produk margin di bawah 20%",
      });
      expect(r3.kind).toBe("guided_margin_review");
    });
  });

  describe("PHC-04: recommend_price tool output includes rationale, break-even, volume provenance, sensitivity scenarios & grounding", () => {
    it("exposes full recommendation rationale & registers break-even, units, and scenario numbers in TrustedNumberRegistry", async () => {
      const registry = new TrustedNumberRegistry();
      const catalogPort: AgentCatalogReadPort = {
        listConnections: vi.fn().mockResolvedValue([]),
        listCatalogProducts: vi.fn().mockResolvedValue([]),
        loadListingContexts: vi.fn().mockResolvedValue(new Map()),
      };
      const recommendationPort: AgentRecommendationPort = {
        generateRecommendations: vi.fn().mockResolvedValue({
          workspaceId: WS_A,
          mode: "TARGET_MARGIN",
          correlationId: "corr-phc-04",
          items: [
            {
              listingId: LISTING_A,
              outcome: "READY",
              targetAlreadyMet: false,
              recommendation: {
                id: REC_A,
                workspaceId: WS_A,
                listingId: LISTING_A,
                productId: PROD_A,
                agentRunId: "99000000-0000-4000-8000-000000000001",
                mode: "TARGET_MARGIN",
                targetMarginPct: parseDecimalRate("0.15", "m"),
                explicitPrice: null,
                relativePricePct: null,
                expectedPrice: 100_000n,
                targetPrice: 108_000n,
                feeRate: parseDecimalRate("0.19", "r"),
                unitCost: 71_000n,
                currentContribution: 10_000n,
                targetContribution: 16_480n,
                currentMargin: parseDecimalRate("0.1", "cm"),
                targetMargin: parseDecimalRate("0.152593", "tm"),
                monthlyUnitsScaled: 12_500n,
                monthlyDelta: 81_000n,
                costVersion: 2,
                snapshotVersion: 3,
                costCompleteness: "COMPLETE",
                currencyCode: "IDR",
                assumptions: {
                  breakEvenPriceIdr: "87655",
                  breakEvenDropRate: "0.393204",
                  volumePeriodStart: "2026-11-01",
                  volumePeriodEnd: "2026-11-30",
                  volumeSource: "SIMULATOR_SYNTHETIC",
                  volumeObservedAt: NOW.toISOString(),
                  isEstimatedVolume: false,
                  riskDisclaimer: RISK_SENSITIVITY_DISCLAIMER,
                },
                riskScenarios: [
                  {
                    volumeDropRate: "0",
                    volumeDropLabel: "Volume tetap (0%)",
                    scenarioUnits: "12.5",
                    scenarioMonthlyContribution: "206000",
                    scenarioMonthlyDelta: "81000",
                    isSensitivitySimulation: true,
                    disclaimer: RISK_SENSITIVITY_DISCLAIMER,
                  },
                  {
                    volumeDropRate: "0.2",
                    volumeDropLabel: "Volume turun 20%",
                    scenarioUnits: "10",
                    scenarioMonthlyContribution: "164800",
                    scenarioMonthlyDelta: "39800",
                    isSensitivitySimulation: true,
                    disclaimer: RISK_SENSITIVITY_DISCLAIMER,
                  },
                  {
                    volumeDropRate: "0.4",
                    volumeDropLabel: "Volume turun 40%",
                    scenarioUnits: "7.5",
                    scenarioMonthlyContribution: "123600",
                    scenarioMonthlyDelta: "-1400",
                    isSensitivitySimulation: true,
                    disclaimer: RISK_SENSITIVITY_DISCLAIMER,
                  },
                ],
                inputProvenance: { source: "AGENT_TOOL_INPUT" },
                status: "READY",
                expiresAt: null,
                createdAt: NOW,
              },
            },
          ],
          summary: {
            requestedCount: 1,
            readyCount: 1,
            rejectedCount: 0,
            aggregatedMonthlyImpact: {
              currencyCode: "IDR",
              periodType: "MONTH",
              includedCount: 1,
              excludedWithoutValidVolumeCount: 0,
              totalCurrentMonthlyContribution: 125_000n,
              totalTargetMonthlyContribution: 206_000n,
              totalMonthlyDelta: 81_000n,
              isSensitivitySimulation: true,
              disclaimer: RISK_SENSITIVITY_DISCLAIMER,
            },
          },
        }),
      };

      const executor = new AgentToolExecutor({
        actor: actorA,
        runId: "99000000-0000-4000-8000-000000000001",
        userMessage: "Naikkan target margin ke 15%",
        correlationId: "corr-phc-04",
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

      const res = await executor.executeToolCall("recommend_price", {
        listingIds: [LISTING_A],
        pricing: { mode: "TARGET_MARGIN", targetMargin: "0.15" },
      });
      expect(res.ok).toBe(true);
      expect(res.responsePayload.isSensitivitySimulation).toBe(true);
      expect(res.responsePayload.disclaimer).toBe(RISK_SENSITIVITY_DISCLAIMER);
      expect(res.responsePayload.excludedWithoutValidVolumeCount).toBe(0);

      const items = res.responsePayload.items as Array<Record<string, unknown>>;
      const first = items[0]!;
      expect(first.breakEvenPrice).toBe("87655");
      expect(first.unitCost).toBe("71000");
      expect(first.feeRate).toBe("0.19");
      expect(first.snapshotVersion).toBe(3);
      expect(first.monthlyUnits).toBe("12.5");
      expect(first.volumePeriod).toBe("2026-11-01..2026-11-30");
      expect(first.volumeSource).toBe("SIMULATOR_SYNTHETIC");
      expect(first.breakEvenDropRate).toBe("0.393204");
      expect(first.isSensitivitySimulation).toBe(true);
      expect(first.disclaimer).toBe(RISK_SENSITIVITY_DISCLAIMER);
      expect(first.riskScenarios).toHaveLength(3);

      // Verify C08 number grounding accepts break-even, fractional units, and -20%/-40% sensitivity deltas!
      const grounding = validateNumberGrounding(
        [
          "Harga impas Rp87.655; volume 12,5 unit/bulan; jika volume turun 20% (10 unit), tambahan kontribusi Rp39.800; jika turun 40% (7,5 unit), perubahan -Rp1.400.",
        ],
        registry,
      );
      expect(grounding.valid).toBe(true);
    });
  });
});
