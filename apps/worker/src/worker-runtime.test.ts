import type {
  ApplyUnknownReconciliationDecisionInput,
  ClaimedExecutionContext,
  ClaimedOutboxRecord,
  ClaimedUnknownExecutionContext,
  FinalizeClaimedExecutionInput,
  WorkerExecutionPersistencePort,
} from "@carilaba/domain";
import type { MarketplaceAdapter, ObservedPrice, PriceWriteResult } from "@carilaba/integrations";
import { describe, expect, it, vi } from "vitest";

import { PriceExecutionProcessor } from "./processors/price-execution-processor.ts";
import { OutboxPublisher } from "./publisher/outbox-publisher.ts";
import {
  BullMqPriceExecutionQueue,
  type PriceExecutionQueuePort,
} from "./queues/price-execution-queue.ts";
import { UnknownExecutionReconciler } from "./reconciler/unknown-execution-reconciler.ts";
import { ExecutionSweeper } from "./sweeper/execution-sweeper.ts";

const NOW = new Date("2026-12-21T10:00:00.000Z");
const EXECUTE_BY = new Date("2026-12-21T10:15:00.000Z");

const WS_ID = "10000000-0000-4000-8000-000000000001";
const EXEC_ID = "20000000-0000-4000-8000-000000000001";
const EVENT_ID = "30000000-0000-4000-8000-000000000001";
const ATTEMPT_ID = "40000000-0000-4000-8000-000000000001";
const LEASE_TOKEN = "50000000-0000-4000-8000-000000000001";
const LISTING_ID = "60000000-0000-4000-8000-000000000001";
const CONN_ID = "70000000-0000-4000-8000-000000000001";
const PROP_ID = "80000000-0000-4000-8000-000000000001";

function makeClaimedContext(
  overrides: Partial<ClaimedExecutionContext> = {},
): ClaimedExecutionContext {
  return {
    workspaceId: WS_ID,
    executionId: EXEC_ID,
    attemptId: ATTEMPT_ID,
    attemptNumber: 1,
    leaseToken: LEASE_TOKEN,
    leaseUntil: new Date(NOW.getTime() + 60_000),
    executeBy: EXECUTE_BY,
    resetEpoch: 0n,
    proposalId: PROP_ID,
    proposalVersion: 1,
    listingId: LISTING_ID,
    connectionId: CONN_ID,
    provider: "simulator-a",
    externalListingId: "EXT-SIM-A-KOPI-01",
    externalVariantId: null,
    currencyCode: "IDR",
    expectedPrice: 100_000n,
    targetPrice: 112_000n,
    idempotencyKey: `${EXEC_ID}:1`,
    ...overrides,
  };
}

function makeMockRepo(
  overrides: Partial<WorkerExecutionPersistencePort> = {},
): WorkerExecutionPersistencePort {
  return {
    claimDueOutboxBatch: vi.fn(async () => []),
    markOutboxPublished: vi.fn(async () => true),
    markOutboxPublishFailure: vi.fn(async () => undefined),
    expirePastDeadlineQueuedExecutions: vi.fn(async () => 0),
    expirePastDeadlineRetryableFailedExecutions: vi.fn(async () => 0),
    transitionExpiredExecutionLeasesToUnknown: vi.fn(async () => 0),
    releaseStaleOutboxClaims: vi.fn(async () => 0),
    listQueuedExecutionsWithPublishedOutboxOlderThan: vi.fn(async () => []),
    claimExecutionForProcessing: vi.fn(async () => ({
      outcome: "CLAIMED" as const,
      context: makeClaimedContext(),
    })),
    recordPreWriteObservationOnAttempt: vi.fn(async () => true),
    finalizeClaimedExecution: vi.fn(async () => ({ applied: true })),
    listUnknownExecutionsForReconcile: vi.fn(async () => []),
    claimUnknownExecutionForReconcile: vi.fn(async () => null),
    applyUnknownReconciliationDecision: vi.fn(async () => ({ applied: true })),
    pingDatabase: vi.fn(async () => true),
    ...overrides,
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

function makeMockAdapter(overrides: Partial<MarketplaceAdapter> = {}): MarketplaceAdapter {
  const defaultObserved: ObservedPrice = {
    externalListingId: "EXT-SIM-A-KOPI-01",
    externalVariantId: null,
    price: "100000",
    currencyCode: "IDR",
    minPrice: "1000",
    maxPrice: "10000000",
    priceStep: "1000",
    status: "ACTIVE",
    resetEpoch: 0,
    observedAt: NOW,
    providerRequestId: "sim-req-read",
  };
  const defaultWrite: PriceWriteResult = {
    outcome: "ACCEPTED",
    providerRequestId: "sim-req-write",
    acceptedAt: NOW.toISOString(),
    appliedPrice: "112000",
    replayed: false,
  };
  return {
    getCapabilities: vi.fn(() => ["LIST_PRODUCTS", "GET_PRICE", "UPDATE_PRICE"] as const),
    listProducts: vi.fn(async () => {
      throw new Error("not used");
    }),
    getPrice: vi.fn(async () => defaultObserved),
    updatePrice: vi.fn(async () => defaultWrite),
    ...overrides,
  };
}

describe("CORE-11 OutboxPublisher, ExecutionSweeper, and 7-Step PriceExecutionProcessor unit tests", () => {
  it("publishes due outbox rows only after queue ACK and schedules backoff on Redis outage (R01)", async () => {
    const claimedRow: ClaimedOutboxRecord = {
      eventId: EVENT_ID,
      workspaceId: WS_ID,
      executionId: EXEC_ID,
      type: "PRICE_EXECUTION_REQUESTED",
      status: "PENDING",
      attempts: 0,
      claimToken: LEASE_TOKEN,
      executionStatus: "QUEUED",
      executionResetEpoch: 0n,
      workspaceResetEpoch: 0n,
    };

    const failRepo = makeMockRepo({
      claimDueOutboxBatch: vi.fn(async () => [claimedRow]),
    });
    const downQueue = makeMockQueue({
      enqueuePriceExecutionEvent: vi.fn(async () => {
        throw new Error("ECONNREFUSED redis://127.0.0.1:6379");
      }),
    });

    const pubDown = new OutboxPublisher({ repo: failRepo, queue: downQueue, now: () => NOW });
    const downRes = await pubDown.publishDueBatch();
    expect(downRes).toEqual({ claimed: 1, published: 0, skippedNonQueued: 0, failed: 1 });
    expect(failRepo.markOutboxPublished).not.toHaveBeenCalled();
    expect(failRepo.markOutboxPublishFailure).toHaveBeenCalledTimes(1);

    // Once Redis recovers, enqueue ACK marks outbox PUBLISHED
    const okRepo = makeMockRepo({
      claimDueOutboxBatch: vi.fn(async () => [claimedRow]),
    });
    const okQueue = makeMockQueue();
    const pubOk = new OutboxPublisher({ repo: okRepo, queue: okQueue, now: () => NOW });
    const okRes = await pubOk.publishDueBatch();
    expect(okRes).toEqual({ claimed: 1, published: 1, skippedNonQueued: 0, failed: 0 });
    expect(okQueue.enqueuePriceExecutionEvent).toHaveBeenCalledWith({
      eventId: EVENT_ID,
      executionId: EXEC_ID,
    });
    expect(okRepo.markOutboxPublished).toHaveBeenCalledWith(WS_ID, EVENT_ID, LEASE_TOKEN, NOW);
  });

  it("sweeper expires past-deadline QUEUED (R09), transitions expired leases to UNKNOWN, and recovers lost Redis jobs (R06)", async () => {
    const repo = makeMockRepo({
      expirePastDeadlineQueuedExecutions: vi.fn(async () => 2),
      transitionExpiredExecutionLeasesToUnknown: vi.fn(async () => 1),
      releaseStaleOutboxClaims: vi.fn(async () => 1),
      listQueuedExecutionsWithPublishedOutboxOlderThan: vi.fn(async () => [
        {
          eventId: EVENT_ID,
          workspaceId: WS_ID,
          executionId: EXEC_ID,
          publishedAt: new Date(NOW.getTime() - 30_000),
        },
      ]),
    });
    const queue = makeMockQueue({
      hasActiveOrWaitingJob: vi.fn(async () => false),
    });

    const sweeper = new ExecutionSweeper({ repo, queue, now: () => NOW });
    const summary = await sweeper.runSweepCycle();
    expect(summary).toEqual({
      expiredQueuedCount: 2,
      expiredRetryableFailedCount: 0,
      expiredLeaseUnknownCount: 1,
      releasedOutboxClaimsCount: 1,
      recoveredLostJobsCount: 1,
    });
    expect(queue.enqueuePriceExecutionEvent).toHaveBeenCalledWith({
      eventId: EVENT_ID,
      executionId: EXEC_ID,
    });
  });

  it("handles duplicate delivery no-op (R02), pre-write drift STALE (A05), and pre-write already-at-target VERIFIED with 0 updatePrice calls", async () => {
    // R02: duplicate delivery when execution is already VERIFIED
    const dupRepo = makeMockRepo({
      claimExecutionForProcessing: vi.fn(async () => ({
        outcome: "ALREADY_CLAIMED_OR_TERMINAL" as const,
        currentStatus: "VERIFIED" as const,
      })),
    });
    const dupAdapter = makeMockAdapter();
    const dupProc = new PriceExecutionProcessor({
      repo: dupRepo,
      adapter: dupAdapter,
      now: () => NOW,
    });
    expect(await dupProc.processJobData({ eventId: EVENT_ID, executionId: EXEC_ID })).toEqual({
      status: "DUPLICATE_IGNORED",
      currentStatus: "VERIFIED",
    });
    expect(dupAdapter.getPrice).not.toHaveBeenCalled();
    expect(dupAdapter.updatePrice).not.toHaveBeenCalled();

    // A05: pre-write price drifted from 100_000 -> 105_000 => STALE with 0 updatePrice calls
    const staleRepo = makeMockRepo();
    const staleAdapter = makeMockAdapter({
      getPrice: vi.fn(async () => ({
        externalListingId: "EXT-SIM-A-KOPI-01",
        externalVariantId: null,
        price: "105000",
        currencyCode: "IDR" as const,
        minPrice: "1000",
        maxPrice: "10000000",
        priceStep: "1000",
        status: "ACTIVE" as const,
        resetEpoch: 0,
        observedAt: NOW,
        providerRequestId: "sim-req-drift",
      })),
    });
    const staleProc = new PriceExecutionProcessor({
      repo: staleRepo,
      adapter: staleAdapter,
      now: () => NOW,
    });
    expect(await staleProc.processJobData({ eventId: EVENT_ID, executionId: EXEC_ID })).toEqual({
      status: "STALE",
    });
    expect(staleAdapter.updatePrice).not.toHaveBeenCalled();

    // Target already achieved on provider -> VERIFIED without calling updatePrice
    const alreadyTargetRepo = makeMockRepo();
    const alreadyTargetAdapter = makeMockAdapter({
      getPrice: vi.fn(async () => ({
        externalListingId: "EXT-SIM-A-KOPI-01",
        externalVariantId: null,
        price: "112000",
        currencyCode: "IDR" as const,
        minPrice: "1000",
        maxPrice: "10000000",
        priceStep: "1000",
        status: "ACTIVE" as const,
        resetEpoch: 0,
        observedAt: NOW,
        providerRequestId: "sim-req-already-target",
      })),
    });
    const alreadyProc = new PriceExecutionProcessor({
      repo: alreadyTargetRepo,
      adapter: alreadyTargetAdapter,
      now: () => NOW,
    });
    expect(await alreadyProc.processJobData({ eventId: EVENT_ID, executionId: EXEC_ID })).toEqual({
      status: "VERIFIED",
      skippedWrite: true,
    });
    expect(alreadyTargetAdapter.updatePrice).not.toHaveBeenCalled();
  });

  it("enforces ACCEPTED != VERIFIED (requires authoritative read-back) and transitions TIMEOUT_AFTER_WRITE to UNKNOWN with canRetry=false", async () => {
    const finalizedCalls: FinalizeClaimedExecutionInput[] = [];
    const repo = makeMockRepo({
      finalizeClaimedExecution: vi.fn(async (input) => {
        finalizedCalls.push(input);
        return { applied: true };
      }),
    });

    // Write ACCEPTED, then read-back throws timeout -> MUST become UNKNOWN (never VERIFIED)
    let getPriceCalls = 0;
    const adapterReadBackFail = makeMockAdapter({
      getPrice: vi.fn(async () => {
        getPriceCalls += 1;
        if (getPriceCalls === 1) {
          return {
            externalListingId: "EXT-SIM-A-KOPI-01",
            externalVariantId: null,
            price: "100000",
            currencyCode: "IDR" as const,
            minPrice: "1000",
            maxPrice: "10000000",
            priceStep: "1000",
            status: "ACTIVE" as const,
            resetEpoch: 0,
            observedAt: NOW,
            providerRequestId: "sim-pre",
          };
        }
        throw new Error("read-back timeout");
      }),
    });

    const proc1 = new PriceExecutionProcessor({
      repo,
      adapter: adapterReadBackFail,
      now: () => NOW,
    });
    expect(await proc1.processJobData({ eventId: EVENT_ID, executionId: EXEC_ID })).toEqual({
      status: "UNKNOWN",
    });
    expect(finalizedCalls[0]?.executionStatus).toBe("UNKNOWN");
    expect(finalizedCalls[0]?.canRetry).toBe(false);
    expect(finalizedCalls[0]?.unknownAt).toEqual(NOW);
    expect(finalizedCalls[0]?.verifyBy).toEqual(new Date(NOW.getTime() + 60_000));

    // Write returns UNKNOWN + t=0 read-back still sees expectedPrice -> MUST stay UNKNOWN (no blind retry)
    const adapterTimeoutWrite = makeMockAdapter({
      updatePrice: vi.fn(async () => ({
        outcome: "UNKNOWN" as const,
        error: {
          code: "UNKNOWN_OUTCOME" as const,
          safeMessage: "Timeout setelah request dikirim.",
          retryHint: "RECONCILE_FIRST" as const,
          operationMayHaveApplied: true,
        },
      })),
    });

    const proc2 = new PriceExecutionProcessor({
      repo,
      adapter: adapterTimeoutWrite,
      now: () => NOW,
    });
    expect(await proc2.processJobData({ eventId: EVENT_ID, executionId: EXEC_ID })).toEqual({
      status: "UNKNOWN",
    });
    expect(finalizedCalls[1]?.executionStatus).toBe("UNKNOWN");
    expect(finalizedCalls[1]?.canRetry).toBe(false);
  });

  it("UnknownExecutionReconciler resolves targetPrice -> VERIFIED with 0 updatePrice calls (R03) and quarantines UNVERIFIED at verifyBy with 0 GET calls (CF03)", async () => {
    const unknownAt = NOW;
    const verifyBy = new Date(NOW.getTime() + 60_000);
    const makeClaimedUnknown = (
      completedCheckOffsetsSec: readonly number[],
      leaseToken: string,
    ): ClaimedUnknownExecutionContext => ({
      workspaceId: WS_ID,
      executionId: EXEC_ID,
      proposalId: PROP_ID,
      proposalVersion: 1,
      listingId: LISTING_ID,
      connectionId: CONN_ID,
      provider: "simulator-a",
      externalListingId: "EXT-SIM-A-KOPI-01",
      externalVariantId: null,
      expectedPrice: 100_000n,
      targetPrice: 112_000n,
      attempts: 1,
      maxAttempts: 3,
      executeBy: EXECUTE_BY,
      unknownAt,
      verifyBy,
      resetEpoch: 0n,
      workspaceResetEpoch: 0n,
      workspaceResetState: "ACTIVE",
      leaseToken,
      leaseUntil: new Date(NOW.getTime() + 15_000),
      completedCheckOffsetsSec,
      latestAttemptId: ATTEMPT_ID,
    });

    // Case 1 (R03): at t=+20s, getPrice sees targetPrice 112000 -> RESOLVE_VERIFIED, 0 updatePrice calls
    const decisions1: ApplyUnknownReconciliationDecisionInput[] = [];
    const repo1 = makeMockRepo({
      listUnknownExecutionsForReconcile: vi.fn(async () => [
        { workspaceId: WS_ID, executionId: EXEC_ID, unknownAt, verifyBy },
      ]),
      claimUnknownExecutionForReconcile: vi.fn(async (input) =>
        makeClaimedUnknown([0], input.leaseToken),
      ),
      applyUnknownReconciliationDecision: vi.fn(async (input) => {
        decisions1.push(input);
        return { applied: true };
      }),
    });
    const adapterVerified = makeMockAdapter({
      getPrice: vi.fn(async () => ({
        externalListingId: "EXT-SIM-A-KOPI-01",
        externalVariantId: null,
        price: "112000",
        currencyCode: "IDR" as const,
        minPrice: "1000",
        maxPrice: "10000000",
        priceStep: "1000",
        status: "ACTIVE" as const,
        resetEpoch: 0,
        observedAt: new Date(NOW.getTime() + 20_000),
        providerRequestId: "sim-rec-20s",
      })),
    });

    const reconciler1 = new UnknownExecutionReconciler({
      repo: repo1,
      adapter: adapterVerified,
      now: () => new Date(NOW.getTime() + 20_000),
    });
    const summary1 = await reconciler1.runReconcileCycle();
    expect(summary1.verified).toBe(1);
    expect(adapterVerified.updatePrice).not.toHaveBeenCalled();
    expect(adapterVerified.getPrice).toHaveBeenCalledTimes(1);
    expect(decisions1[0]?.action).toBe("RESOLVE_VERIFIED");

    // Case 2 (CF03): past verifyBy (t=+60s) -> EXPIRE_UNVERIFIED immediately with 0 GET and 0 updatePrice calls
    const decisions2: ApplyUnknownReconciliationDecisionInput[] = [];
    const repo2 = makeMockRepo({
      listUnknownExecutionsForReconcile: vi.fn(async () => [
        { workspaceId: WS_ID, executionId: EXEC_ID, unknownAt, verifyBy },
      ]),
      claimUnknownExecutionForReconcile: vi.fn(async (input) =>
        makeClaimedUnknown([0, 20, 40], input.leaseToken),
      ),
      applyUnknownReconciliationDecision: vi.fn(async (input) => {
        decisions2.push(input);
        return { applied: true };
      }),
    });
    const adapterNoCalls = makeMockAdapter();
    const reconciler2 = new UnknownExecutionReconciler({
      repo: repo2,
      adapter: adapterNoCalls,
      now: () => verifyBy,
    });
    const summary2 = await reconciler2.runReconcileCycle();
    expect(summary2.unverifiedQuarantined).toBe(1);
    expect(adapterNoCalls.getPrice).not.toHaveBeenCalled();
    expect(adapterNoCalls.updatePrice).not.toHaveBeenCalled();
    expect(decisions2[0]?.action).toBe("EXPIRE_UNVERIFIED");
  });

  it("ExecutionSweeper expires past-deadline retryable FAILED executions alongside QUEUED executions (PHE-A02 / PHE-B03)", async () => {
    const repo = makeMockRepo({
      expirePastDeadlineQueuedExecutions: vi.fn(async () => 1),
      expirePastDeadlineRetryableFailedExecutions: vi.fn(async () => 2),
    });
    const queue = makeMockQueue();
    const sweeper = new ExecutionSweeper({ repo, queue, now: () => NOW });

    const summary = await sweeper.runSweepCycle();
    expect(repo.expirePastDeadlineRetryableFailedExecutions).toHaveBeenCalledWith(NOW, 50);
    expect(summary.expiredQueuedCount).toBe(1);
    expect(summary.expiredRetryableFailedCount).toBe(2);
  });

  it("BullMqPriceExecutionQueue fails fast on unreachable Redis without hanging pingRedis or enqueuePriceExecutionEvent (PHE-B01)", async () => {
    // Port 1 on localhost is guaranteed closed/refused; producer MUST reject within bounded timeout
    const queue = new BullMqPriceExecutionQueue({
      redisUrl: "redis://127.0.0.1:1",
      queuePrefix: "carilaba-phe-b01-test",
      probeTimeoutMs: 400,
    });
    try {
      const startedPing = Date.now();
      const pingOk = await queue.pingRedis();
      expect(pingOk).toBe(false);
      expect(Date.now() - startedPing).toBeLessThan(2_500);

      const startedEnqueue = Date.now();
      await expect(
        queue.enqueuePriceExecutionEvent({
          eventId: EVENT_ID,
          executionId: EXEC_ID,
        }),
      ).rejects.toThrow();
      expect(Date.now() - startedEnqueue).toBeLessThan(2_500);
    } finally {
      await queue.close().catch(() => undefined);
    }
  });
});
