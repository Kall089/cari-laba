import type {
  ClaimedDemoResetContext,
  ClaimedDemoResetOutboxRecord,
  DemoResetProviderAckSnapshot,
  DemoResetSimulatorPort,
  DemoResetWorkerPersistencePort,
  WorkerExecutionPersistencePort,
} from "@carilaba/domain";
import { describe, expect, it, vi } from "vitest";

import { DemoResetProcessor } from "./processors/demo-reset-processor.ts";
import { OutboxPublisher } from "./publisher/outbox-publisher.ts";
import type { PriceExecutionQueuePort } from "./queues/price-execution-queue.ts";
import { ExecutionSweeper } from "./sweeper/execution-sweeper.ts";

const NOW = new Date("2026-12-24T05:00:00.000Z");
const DEADLINE = new Date(NOW.getTime() + 120_000);

const WS_ID = "10000000-0000-4000-8000-000000000010";
const DEMO_RESET_ID = "20000000-0000-4000-8000-000000000010";
const RESET_ID = "30000000-0000-4000-8000-000000000010";
const EVENT_ID = "40000000-0000-4000-8000-000000000010";
const LEASE_TOKEN = "50000000-0000-4000-8000-000000000010";
const CONN_A = "60000000-0000-4000-8000-000000000010";
const CONN_B = "60000000-0000-4000-8000-000000000020";
const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);

function makeAck(provider: "simulator-a" | "simulator-b"): DemoResetProviderAckSnapshot {
  return {
    resetId: RESET_ID,
    provider,
    resetEpoch: 1,
    faultMode: "NORMAL",
    listingCount: provider === "simulator-a" ? 7 : 6,
    fixtureVersion: "v1",
    fixtureDigest: provider === "simulator-a" ? DIGEST_A : DIGEST_B,
    providerRequestId: `req-${provider}`,
    resetAt: NOW.toISOString(),
  };
}

function makeClaimedReset(
  overrides: Partial<ClaimedDemoResetContext> = {},
): ClaimedDemoResetContext {
  return {
    id: DEMO_RESET_ID,
    workspaceId: WS_ID,
    resetId: RESET_ID,
    correlationId: "70000000-0000-4000-8000-000000000010",
    previousEpoch: 0n,
    targetEpoch: 1n,
    simulatorAState: "PENDING",
    simulatorBState: "PENDING",
    simulatorAAck: null,
    simulatorBAck: null,
    simulatorAConnectionId: CONN_A,
    simulatorBConnectionId: CONN_B,
    leaseToken: LEASE_TOKEN,
    leaseUntil: new Date(NOW.getTime() + 60_000),
    deadlineAt: DEADLINE,
    ...overrides,
  };
}

function makeMockResetRepo(
  overrides: Partial<DemoResetWorkerPersistencePort> = {},
): DemoResetWorkerPersistencePort {
  return {
    claimDueDemoResetOutboxBatch: vi.fn(async () => []),
    markDemoResetOutboxPublished: vi.fn(async () => true),
    markDemoResetOutboxPublishFailure: vi.fn(async () => undefined),
    claimDemoResetForProcessing: vi.fn(async () => ({
      outcome: "CLAIMED" as const,
      context: makeClaimedReset(),
    })),
    recordProviderResetAck: vi.fn(async () => true),
    recordProviderReadBackVerified: vi.fn(async () => true),
    finalizeDemoResetSuccess: vi.fn(async () => true),
    releaseDemoResetLeaseForRetry: vi.fn(async () => true),
    markDemoResetFailed: vi.fn(async () => true),
    failExpiredDemoResets: vi.fn(async () => 0),
    recoverExpiredDemoResetLeases: vi.fn(async () => []),
    listResettingWithPublishedOutboxOlderThan: vi.fn(async () => []),
    ...overrides,
  };
}

function makeMockSimulator(
  overrides: Partial<DemoResetSimulatorPort> = {},
): DemoResetSimulatorPort {
  return {
    resetWorkspace: vi.fn(async (ctx) => makeAck(ctx.provider)),
    verifyResetReadBack: vi.fn(async (ctx, expected) => ({
      verified: true,
      observedListingCount: expected.expectedListingCount,
      computedDigest: expected.expectedDigest,
      expectedDigest: expected.expectedDigest,
      observedResetEpoch: expected.resetEpoch,
      observedAt: NOW,
      listings: [
        {
          externalListingId:
            ctx.provider === "simulator-a" ? "EXT-SIM-A-KOPI-01" : "EXT-SIM-B-KOPI-01",
          externalVariantId: ctx.provider === "simulator-b" ? "VAR-250G" : null,
          price: ctx.provider === "simulator-a" ? 100_000n : 105_000n,
          stockSnapshot: ctx.provider === "simulator-a" ? "42.000" : "25.000",
          status: "ACTIVE" as const,
        },
      ],
    })),
    ...overrides,
  };
}

function makeMockExecutionRepo(): WorkerExecutionPersistencePort {
  return {
    claimDueOutboxBatch: vi.fn(async () => []),
    markOutboxPublished: vi.fn(async () => true),
    markOutboxPublishFailure: vi.fn(async () => undefined),
    expirePastDeadlineQueuedExecutions: vi.fn(async () => 0),
    expirePastDeadlineRetryableFailedExecutions: vi.fn(async () => 0),
    transitionExpiredExecutionLeasesToUnknown: vi.fn(async () => 0),
    releaseStaleOutboxClaims: vi.fn(async () => 0),
    listQueuedExecutionsWithPublishedOutboxOlderThan: vi.fn(async () => []),
    claimExecutionForProcessing: vi.fn(async () => ({ outcome: "NOT_FOUND" as const })),
    recordPreWriteObservationOnAttempt: vi.fn(async () => true),
    finalizeClaimedExecution: vi.fn(async () => ({ applied: true })),
    listUnknownExecutionsForReconcile: vi.fn(async () => []),
    claimUnknownExecutionForReconcile: vi.fn(async () => null),
    applyUnknownReconciliationDecision: vi.fn(async () => ({ applied: true })),
    pingDatabase: vi.fn(async () => true),
  };
}

function makeMockQueue(overrides: Partial<PriceExecutionQueuePort> = {}): PriceExecutionQueuePort {
  return {
    enqueuePriceExecutionEvent: vi.fn(async () => undefined),
    enqueueDemoResetEvent: vi.fn(async () => undefined),
    hasActiveOrWaitingJob: vi.fn(async () => false),
    pingRedis: vi.fn(async () => true),
    close: vi.fn(async () => undefined),
    ...overrides,
  };
}

describe("CORE-14 DemoResetProcessor, OutboxPublisher, and ExecutionSweeper unit tests", () => {
  it("completes dual-provider reset + read-back verification before finalizing", async () => {
    const repo = makeMockResetRepo();
    const simulator = makeMockSimulator();
    const proc = new DemoResetProcessor({ repo, simulator, now: () => NOW });

    const outcome = await proc.processJobData({
      eventId: EVENT_ID,
      demoResetId: DEMO_RESET_ID,
      resetId: RESET_ID,
    });

    expect(outcome).toEqual({ status: "COMPLETED" });
    expect(simulator.resetWorkspace).toHaveBeenCalledTimes(2);
    expect(simulator.verifyResetReadBack).toHaveBeenCalledTimes(2);
    expect(repo.recordProviderResetAck).toHaveBeenCalledTimes(2);
    expect(repo.recordProviderReadBackVerified).toHaveBeenCalledTimes(2);
    expect(repo.finalizeDemoResetSuccess).toHaveBeenCalledTimes(1);
    expect(repo.markDemoResetFailed).not.toHaveBeenCalled();
  });

  it("handles single-provider workspaces cleanly when simulator-b is SKIPPED", async () => {
    const repo = makeMockResetRepo({
      claimDemoResetForProcessing: vi.fn(async () => ({
        outcome: "CLAIMED" as const,
        context: makeClaimedReset({
          simulatorBState: "SKIPPED",
          simulatorBConnectionId: null,
        }),
      })),
    });
    const simulator = makeMockSimulator();
    const proc = new DemoResetProcessor({ repo, simulator, now: () => NOW });

    const outcome = await proc.processJobData({
      eventId: EVENT_ID,
      demoResetId: DEMO_RESET_ID,
      resetId: RESET_ID,
    });

    expect(outcome).toEqual({ status: "COMPLETED" });
    expect(simulator.resetWorkspace).toHaveBeenCalledTimes(1);
    expect(simulator.verifyResetReadBack).toHaveBeenCalledTimes(1);
    expect(repo.finalizeDemoResetSuccess).toHaveBeenCalledTimes(1);
  });

  it("resumes partial reset after Sim A ACKed and Sim B failed without re-resetting Sim A", async () => {
    const repo = makeMockResetRepo({
      claimDemoResetForProcessing: vi.fn(async () => ({
        outcome: "CLAIMED" as const,
        context: makeClaimedReset({
          simulatorAState: "ACKED",
          simulatorAAck: makeAck("simulator-a"),
          simulatorBState: "PENDING",
        }),
      })),
    });
    const simulator = makeMockSimulator();
    const proc = new DemoResetProcessor({ repo, simulator, now: () => NOW });

    const outcome = await proc.processJobData({
      eventId: EVENT_ID,
      demoResetId: DEMO_RESET_ID,
      resetId: RESET_ID,
    });

    expect(outcome).toEqual({ status: "COMPLETED" });
    expect(simulator.resetWorkspace).toHaveBeenCalledTimes(1);
    expect(simulator.resetWorkspace).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "simulator-b" }),
      { resetId: RESET_ID, expectedEpoch: 0, newEpoch: 1 },
    );
    expect(simulator.verifyResetReadBack).toHaveBeenCalledTimes(2);
    expect(repo.finalizeDemoResetSuccess).toHaveBeenCalledTimes(1);
  });

  it("fails closed to RESET_FAILED on digest mismatch and never reactivates workspace", async () => {
    const repo = makeMockResetRepo();
    const simulator = makeMockSimulator({
      verifyResetReadBack: vi.fn(async (_ctx, expected) => ({
        verified: false,
        observedListingCount: expected.expectedListingCount,
        computedDigest: "f".repeat(64),
        expectedDigest: expected.expectedDigest,
        observedResetEpoch: expected.resetEpoch,
        observedAt: NOW,
        listings: [],
      })),
    });
    const proc = new DemoResetProcessor({ repo, simulator, now: () => NOW });

    const outcome = await proc.processJobData({
      eventId: EVENT_ID,
      demoResetId: DEMO_RESET_ID,
      resetId: RESET_ID,
    });

    expect(outcome).toEqual({ status: "RESET_FAILED" });
    expect(repo.finalizeDemoResetSuccess).not.toHaveBeenCalled();
    expect(repo.markDemoResetFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        failedProvider: "simulator-a",
        errorCode: "RESET_FAILED",
      }),
    );
  });

  it("releases lease for retry on transient error before 120s deadline, and transitions to RESET_FAILED past deadline", async () => {
    const failSim = makeMockSimulator({
      resetWorkspace: vi.fn(async () => {
        throw new Error("Sim B temporarily offline");
      }),
    });

    const repoRetry = makeMockResetRepo();
    const procRetry = new DemoResetProcessor({
      repo: repoRetry,
      simulator: failSim,
      now: () => new Date(NOW.getTime() + 5_000),
    });
    expect(
      await procRetry.processJobData({
        eventId: EVENT_ID,
        demoResetId: DEMO_RESET_ID,
        resetId: RESET_ID,
      }),
    ).toEqual({ status: "DEFERRED_RETRY" });
    expect(repoRetry.releaseDemoResetLeaseForRetry).toHaveBeenCalledTimes(1);
    expect(repoRetry.finalizeDemoResetSuccess).not.toHaveBeenCalled();

    const repoDead = makeMockResetRepo();
    const procDead = new DemoResetProcessor({
      repo: repoDead,
      simulator: failSim,
      now: () => DEADLINE,
    });
    expect(
      await procDead.processJobData({
        eventId: EVENT_ID,
        demoResetId: DEMO_RESET_ID,
        resetId: RESET_ID,
      }),
    ).toEqual({ status: "RESET_FAILED" });
    expect(repoDead.markDemoResetFailed).toHaveBeenCalledTimes(1);
    expect(repoDead.finalizeDemoResetSuccess).not.toHaveBeenCalled();

    const permFailSim = makeMockSimulator({
      resetWorkspace: vi.fn(async () => {
        const { AppError } = await import("@carilaba/domain");
        throw new AppError({
          code: "RESET_EPOCH_MISMATCH",
          message: "Epoch tidak cocok.",
        });
      }),
    });
    const repoPerm = makeMockResetRepo();
    const procPerm = new DemoResetProcessor({
      repo: repoPerm,
      simulator: permFailSim,
      now: () => new Date(NOW.getTime() + 2_000),
    });
    expect(
      await procPerm.processJobData({
        eventId: EVENT_ID,
        demoResetId: DEMO_RESET_ID,
        resetId: RESET_ID,
      }),
    ).toEqual({ status: "RESET_FAILED" });
    expect(repoPerm.markDemoResetFailed).toHaveBeenCalledTimes(1);
    expect(repoPerm.releaseDemoResetLeaseForRetry).not.toHaveBeenCalled();
  });

  it("OutboxPublisher and ExecutionSweeper publish, recover expired leases, expire deadlines, and recover lost DEMO_RESET jobs", async () => {
    const resetOutboxRow: ClaimedDemoResetOutboxRecord = {
      eventId: EVENT_ID,
      workspaceId: WS_ID,
      demoResetId: DEMO_RESET_ID,
      resetId: RESET_ID,
      type: "DEMO_RESET",
      status: "PENDING",
      attempts: 0,
      claimToken: LEASE_TOKEN,
      demoResetStatus: "RESETTING",
    };

    const resetRepo = makeMockResetRepo({
      claimDueDemoResetOutboxBatch: vi.fn(async () => [resetOutboxRow]),
      failExpiredDemoResets: vi.fn(async () => 1),
      recoverExpiredDemoResetLeases: vi.fn(async () => [
        { eventId: EVENT_ID, workspaceId: WS_ID, demoResetId: DEMO_RESET_ID, resetId: RESET_ID },
      ]),
      listResettingWithPublishedOutboxOlderThan: vi.fn(async () => [
        {
          eventId: "90000000-0000-4000-8000-000000000099",
          workspaceId: WS_ID,
          demoResetId: DEMO_RESET_ID,
          resetId: RESET_ID,
          publishedAt: new Date(NOW.getTime() - 20_000),
        },
      ]),
    });

    const queue = makeMockQueue();
    const pub = new OutboxPublisher({
      repo: makeMockExecutionRepo(),
      demoResetRepo: resetRepo,
      queue,
      now: () => NOW,
    });
    const pubRes = await pub.publishDueBatch();
    expect(pubRes).toEqual({ claimed: 1, published: 1, skippedNonQueued: 0, failed: 0 });
    expect(queue.enqueueDemoResetEvent).toHaveBeenCalledWith({
      eventId: EVENT_ID,
      demoResetId: DEMO_RESET_ID,
      resetId: RESET_ID,
    });
    expect(resetRepo.markDemoResetOutboxPublished).toHaveBeenCalledWith(
      WS_ID,
      EVENT_ID,
      LEASE_TOKEN,
      NOW,
    );

    const sweeper = new ExecutionSweeper({
      repo: makeMockExecutionRepo(),
      demoResetRepo: resetRepo,
      queue,
      now: () => NOW,
    });
    const sweepRes = await sweeper.runSweepCycle();
    expect(sweepRes).toEqual({
      expiredQueuedCount: 0,
      expiredRetryableFailedCount: 0,
      expiredLeaseUnknownCount: 0,
      releasedOutboxClaimsCount: 0,
      recoveredLostJobsCount: 0,
      failedExpiredDemoResetsCount: 1,
      recoveredDemoResetLeasesCount: 1,
      recoveredLostDemoResetJobsCount: 1,
    });
    expect(queue.enqueueDemoResetEvent).toHaveBeenCalledTimes(2);
  });
});
