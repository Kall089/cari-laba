import {
  RISK_SENSITIVITY_DISCLAIMER,
  type ActorContext,
  type ProposalPersistencePort,
  type SummaryPersistenceData,
  type UnitOfWork,
} from "@carilaba/domain";
import { describe, expect, it, vi } from "vitest";

import { ProposalService } from "./proposal-service";

const WS_A = "20000000-0000-4000-8000-000000000001";
const USER_A = "10000000-0000-4000-8000-000000000001";
const RUN_1 = "91000000-0000-4000-8000-000000000001";
const LISTING_1 = "50000000-0000-4000-8000-000000000001";
const LISTING_2 = "50000000-0000-4000-8000-000000000002";
const GROUP_1 = "80000000-0000-4000-8000-000000000001";
const GROUP_2 = "80000000-0000-4000-8000-000000000002";
const NOW = new Date("2026-12-25T10:00:00.000Z");
const FUTURE = new Date("2026-12-25T10:15:00.000Z");
const PAST = new Date("2026-12-25T09:50:00.000Z");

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

function makeServiceWithSummaryData(data: SummaryPersistenceData): ProposalService {
  const proposalRepo = {
    loadSummaryData: vi.fn().mockResolvedValue(data),
  } as unknown as ProposalPersistencePort;
  const unitOfWork = {
    runInTransaction: vi.fn(),
  } as unknown as UnitOfWork;
  return new ProposalService({
    proposalRepo,
    unitOfWork,
    providerConstraintPort: null,
    now: () => NOW,
  });
}

describe("Phase C — ADR-010 §2.2 Summary Matrix (potensiAwal, potensi, disetujui, terbukti)", () => {
  it("PHC-05 (?runId RECOMMEND-only): potensiAwal keeps INITIAL non-noop per listing while potensi uses LATEST active READY non-expired", async () => {
    const service = makeServiceWithSummaryData({
      runId: RUN_1,
      initialRunRecommendations: [
        // Listing 1 initial recommendation (100_000 -> 108_000, delta 200_000)
        {
          listingId: LISTING_1,
          expectedPrice: 100_000n,
          targetPrice: 108_000n,
          status: "STALE",
          expiresAt: FUTURE,
          monthlyDelta: 200_000n,
        },
        // Listing 1 second recommendation in same run (100_000 -> 112_000, delta 350_000, READY)
        {
          listingId: LISTING_1,
          expectedPrice: 100_000n,
          targetPrice: 112_000n,
          status: "READY",
          expiresAt: FUTURE,
          monthlyDelta: 350_000n,
        },
        // Listing 2 expired READY recommendation -> stays in potensiAwal, excluded from potensi
        {
          listingId: LISTING_2,
          expectedPrice: 150_000n,
          targetPrice: 160_000n,
          status: "READY",
          expiresAt: PAST,
          monthlyDelta: 100_000n,
        },
      ],
      proposalVersions: [],
      counters: {
        pendingProposalCount: 0,
        incompleteCostCount: 0,
        lowMarginListingCount: 2,
        freshness: "FRESH",
      },
    });

    const summary = await service.getSummary(actorA, { runId: RUN_1 });
    expect(summary.potensiAwal).toBe("300000"); // 200_000 (initial L1) + 100_000 (initial L2)
    expect(summary.potensi).toBe("350000"); // 350_000 (latest READY non-expired L1); expired L2 excluded
    expect(summary.disetujui).toBe("0");
    expect(summary.terbukti).toBe("0");
    expect(summary.isSensitivitySimulation).toBe(true);
    expect(summary.disclaimer).toBe(RISK_SENSITIVITY_DISCLAIMER);
  });

  it("?runId APPROVED subset: excludes unselected items from potensi/disetujui and excludes UNKNOWN/UNVERIFIED/FAILED/STALE/EXPIRED from terbukti", async () => {
    const service = makeServiceWithSummaryData({
      runId: RUN_1,
      initialRunRecommendations: [
        {
          listingId: LISTING_1,
          expectedPrice: 100_000n,
          targetPrice: 108_000n,
          status: "READY",
          expiresAt: null,
          monthlyDelta: 200_000n,
        },
        {
          listingId: LISTING_2,
          expectedPrice: 150_000n,
          targetPrice: 165_000n,
          status: "READY",
          expiresAt: null,
          monthlyDelta: 300_000n,
        },
      ],
      proposalVersions: [
        {
          proposalId: "71000000-0000-4000-8000-000000000001",
          proposalGroupId: GROUP_1,
          version: 1,
          status: "APPROVED",
          expiresAt: FUTURE,
          agentRunId: RUN_1,
          items: [
            { listingId: LISTING_1, monthlyDelta: 200_000n },
            { listingId: LISTING_2, monthlyDelta: 300_000n },
          ],
          approvalItems: [
            { listingId: LISTING_1, monthlyDelta: 200_000n, executionStatus: "VERIFIED" },
            { listingId: LISTING_2, monthlyDelta: 300_000n, executionStatus: "UNVERIFIED" },
          ],
        },
      ],
      counters: {
        pendingProposalCount: 0,
        incompleteCostCount: 0,
        lowMarginListingCount: 0,
        freshness: "FRESH",
      },
    });

    const summary = await service.getSummary(actorA, { runId: RUN_1 });
    expect(summary.potensiAwal).toBe("500000");
    expect(summary.potensi).toBe("500000");
    expect(summary.disetujui).toBe("500000");
    expect(summary.terbukti).toBe("200000"); // UNVERIFIED strictly excluded from terbukti!

    // Also verify UNKNOWN, FAILED, STALE, EXPIRED all stay out of terbukti
    for (const nonVerified of ["UNKNOWN", "FAILED", "STALE", "EXPIRED"] as const) {
      const s = await makeServiceWithSummaryData({
        runId: RUN_1,
        initialRunRecommendations: [
          {
            listingId: LISTING_1,
            expectedPrice: 100_000n,
            targetPrice: 108_000n,
            status: "READY",
            expiresAt: null,
            monthlyDelta: 200_000n,
          },
        ],
        proposalVersions: [
          {
            proposalId: "71000000-0000-4000-8000-000000000002",
            proposalGroupId: GROUP_1,
            version: 1,
            status: "APPROVED",
            expiresAt: FUTURE,
            agentRunId: RUN_1,
            items: [{ listingId: LISTING_1, monthlyDelta: 200_000n }],
            approvalItems: [
              { listingId: LISTING_1, monthlyDelta: 200_000n, executionStatus: nonVerified },
            ],
          },
        ],
        counters: {
          pendingProposalCount: 0,
          incompleteCostCount: 0,
          lowMarginListingCount: 0,
          freshness: "FRESH",
        },
      }).getSummary(actorA, { runId: RUN_1 });
      expect(s.disetujui).toBe("200000");
      expect(s.terbukti).toBe("0");
    }
  });

  it("PHC-05 (workspace-level): reports excludedWithoutValidVolumeCount when v1 lacked volume (potensiAwal=null) and v2 gained volume, and excludes REJECTED/EXPIRED latest groups", async () => {
    const service = makeServiceWithSummaryData({
      runId: null,
      initialRunRecommendations: [],
      proposalVersions: [
        // Group 1: v1 had null volume -> revised to v2 PENDING with 194_400
        {
          proposalId: "71000000-0000-4000-8000-000000000010",
          proposalGroupId: GROUP_1,
          version: 1,
          status: "SUPERSEDED",
          expiresAt: FUTURE,
          agentRunId: null,
          items: [{ listingId: LISTING_1, monthlyDelta: null }],
          approvalItems: [],
        },
        {
          proposalId: "71000000-0000-4000-8000-000000000011",
          proposalGroupId: GROUP_1,
          version: 2,
          status: "PENDING",
          expiresAt: FUTURE,
          agentRunId: null,
          items: [{ listingId: LISTING_1, monthlyDelta: 194_400n }],
          approvalItems: [],
        },
        // Group 2: v1 superseded by v2 REJECTED -> entire group excluded from active workspace totals
        {
          proposalId: "71000000-0000-4000-8000-000000000020",
          proposalGroupId: GROUP_2,
          version: 1,
          status: "SUPERSEDED",
          expiresAt: FUTURE,
          agentRunId: null,
          items: [{ listingId: LISTING_2, monthlyDelta: 500_000n }],
          approvalItems: [],
        },
        {
          proposalId: "71000000-0000-4000-8000-000000000021",
          proposalGroupId: GROUP_2,
          version: 2,
          status: "REJECTED",
          expiresAt: FUTURE,
          agentRunId: null,
          items: [{ listingId: LISTING_2, monthlyDelta: 450_000n }],
          approvalItems: [],
        },
      ],
      counters: {
        pendingProposalCount: 1,
        incompleteCostCount: 0,
        lowMarginListingCount: 1,
        freshness: "FRESH",
      },
    });

    const summary = await service.getSummary(actorA, {});
    expect(summary.potensiAwal).toBeNull();
    expect(summary.potensi).toBe("194400");
    expect(summary.disetujui).toBe("0");
    expect(summary.terbukti).toBe("0");
    expect(summary.excludedWithoutValidVolumeCount).toBe(1);
  });
});
