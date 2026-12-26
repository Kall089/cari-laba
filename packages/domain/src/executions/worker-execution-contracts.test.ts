import { describe, expect, it } from "vitest";

import {
  classifyPostWriteOutcome,
  classifyPreWritePriceObservation,
  classifyUnknownReconcileReadBack,
  computeOutboxBackoffMs,
  evaluateUnknownReconciliationSchedule,
  EXECUTION_FINAL_SLA_MS,
  UNKNOWN_RECONCILE_OFFSETS_SEC,
  UNKNOWN_RECONCILE_POLL_MS,
  UNKNOWN_VERIFICATION_WINDOW_MS,
} from "./worker-execution-contracts";

const BASE_NOW = new Date("2026-12-21T10:00:00.000Z");
const EXECUTE_BY = new Date("2026-12-21T10:15:00.000Z");

describe("CORE-11 worker execution domain contracts (ADR-012)", () => {
  it("locks ratified Council Fix SLA constant (120_000 ms) and bounded outbox backoff", () => {
    expect(EXECUTION_FINAL_SLA_MS).toBe(120_000);
    expect(computeOutboxBackoffMs(1)).toBe(1_000);
    expect(computeOutboxBackoffMs(2)).toBe(2_000);
    expect(computeOutboxBackoffMs(3)).toBe(4_000);
    expect(computeOutboxBackoffMs(10)).toBe(60_000);
  });

  it("classifies pre-write observations deterministically (PROCEED, VERIFY_WITHOUT_WRITE, STALE A05, EPOCH)", () => {
    expect(
      classifyPreWritePriceObservation({
        observedPrice: 100_000n,
        observedResetEpoch: 0n,
        observedListingStatus: "ACTIVE",
        expectedPrice: 100_000n,
        targetPrice: 110_000n,
        expectedResetEpoch: 0n,
      }),
    ).toEqual({ action: "PROCEED_TO_WRITE" });

    expect(
      classifyPreWritePriceObservation({
        observedPrice: 110_000n,
        observedResetEpoch: 0n,
        observedListingStatus: "ACTIVE",
        expectedPrice: 100_000n,
        targetPrice: 110_000n,
        expectedResetEpoch: 0n,
      }).action,
    ).toBe("VERIFY_WITHOUT_WRITE");

    expect(
      classifyPreWritePriceObservation({
        observedPrice: 105_000n,
        observedResetEpoch: 0n,
        observedListingStatus: "ACTIVE",
        expectedPrice: 100_000n,
        targetPrice: 110_000n,
        expectedResetEpoch: 0n,
      }).action,
    ).toBe("MARK_STALE");

    expect(
      classifyPreWritePriceObservation({
        observedPrice: 100_000n,
        observedResetEpoch: 2n,
        observedListingStatus: "ACTIVE",
        expectedPrice: 100_000n,
        targetPrice: 110_000n,
        expectedResetEpoch: 1n,
      }).action,
    ).toBe("ABORT_EPOCH_MISMATCH");
  });

  it("never marks ACCEPTED as VERIFIED without authoritative read-back proving targetPrice", () => {
    const verified = classifyPostWriteOutcome({
      writeOutcome: "ACCEPTED",
      writeProviderRequestId: "req-write-1",
      readBack: {
        ok: true,
        observedPrice: 110_000n,
        observedResetEpoch: 0n,
        observedAt: BASE_NOW,
        providerRequestId: "req-read-1",
      },
      expectedPrice: 100_000n,
      targetPrice: 110_000n,
      expectedResetEpoch: 0n,
      attemptNumber: 1,
      executeBy: EXECUTE_BY,
      now: BASE_NOW,
    });
    expect(verified.executionStatus).toBe("VERIFIED");
    expect(verified.canRetry).toBe(false);
    expect(verified.readBackPrice).toBe(110_000n);
    expect(verified.comparisonResult).toBe("MATCHED_TARGET");

    // Read-back failure after ACCEPTED MUST transition to UNKNOWN (never VERIFIED, never blind retry)
    const unknownAfterAccept = classifyPostWriteOutcome({
      writeOutcome: "ACCEPTED",
      writeProviderRequestId: "req-write-2",
      readBack: {
        ok: false,
        errorCode: "UPSTREAM_TIMEOUT",
        safeMessage: "Timeout",
      },
      expectedPrice: 100_000n,
      targetPrice: 110_000n,
      expectedResetEpoch: 0n,
      attemptNumber: 1,
      executeBy: EXECUTE_BY,
      now: BASE_NOW,
    });
    expect(unknownAfterAccept.executionStatus).toBe("UNKNOWN");
    expect(unknownAfterAccept.canRetry).toBe(false);
    expect(unknownAfterAccept.unknownAt).toEqual(BASE_NOW);
    expect(unknownAfterAccept.verifyBy).toEqual(
      new Date(BASE_NOW.getTime() + UNKNOWN_VERIFICATION_WINDOW_MS),
    );

    // PHE-B04: ACCEPTED write + read-back observing expectedPrice or other price MUST stay UNKNOWN
    // (never retryable FAILED or premature STALE while accepted write effect is unproven stopped)
    for (const observedPrice of [100_000n, 105_000n]) {
      const ambiguousAccept = classifyPostWriteOutcome({
        writeOutcome: "ACCEPTED",
        writeProviderRequestId: "req-write-async",
        readBack: {
          ok: true,
          observedPrice,
          observedResetEpoch: 0n,
          observedAt: BASE_NOW,
          providerRequestId: "req-read-lag",
        },
        expectedPrice: 100_000n,
        targetPrice: 110_000n,
        expectedResetEpoch: 0n,
        attemptNumber: 1,
        executeBy: EXECUTE_BY,
        now: BASE_NOW,
      });
      expect(ambiguousAccept.executionStatus).toBe("UNKNOWN");
      expect(ambiguousAccept.attemptStatus).toBe("UNKNOWN");
      expect(ambiguousAccept.canRetry).toBe(false);
      expect(ambiguousAccept.comparisonResult).toBe("AMBIGUOUS_UNKNOWN");
      expect(ambiguousAccept.readBackPrice).toBe(observedPrice);
      expect(ambiguousAccept.readBackAt).toEqual(BASE_NOW);
      expect(ambiguousAccept.unknownAt).toEqual(BASE_NOW);
      expect(ambiguousAccept.verifyBy).toEqual(
        new Date(BASE_NOW.getTime() + UNKNOWN_VERIFICATION_WINDOW_MS),
      );
    }
  });

  it("handles REJECTED (FAIL_BEFORE_WRITE / FAIL_ONCE) retryability and 3rd-attempt ceiling (R10)", () => {
    const attempt1 = classifyPostWriteOutcome({
      writeOutcome: "REJECTED",
      writeErrorCode: "PROVIDER_UNAVAILABLE",
      writeOperationMayHaveApplied: false,
      readBack: {
        ok: true,
        observedPrice: 100_000n,
        observedResetEpoch: 0n,
        observedAt: BASE_NOW,
        providerRequestId: "req-read-fail-1",
      },
      expectedPrice: 100_000n,
      targetPrice: 110_000n,
      expectedResetEpoch: 0n,
      attemptNumber: 1,
      executeBy: EXECUTE_BY,
      now: BASE_NOW,
    });
    expect(attempt1.executionStatus).toBe("FAILED");
    expect(attempt1.canRetry).toBe(true);

    const attempt3 = classifyPostWriteOutcome({
      writeOutcome: "REJECTED",
      writeErrorCode: "PROVIDER_UNAVAILABLE",
      writeOperationMayHaveApplied: false,
      readBack: {
        ok: true,
        observedPrice: 100_000n,
        observedResetEpoch: 0n,
        observedAt: BASE_NOW,
        providerRequestId: "req-read-fail-3",
      },
      expectedPrice: 100_000n,
      targetPrice: 110_000n,
      expectedResetEpoch: 0n,
      attemptNumber: 3,
      executeBy: EXECUTE_BY,
      now: BASE_NOW,
    });
    expect(attempt3.executionStatus).toBe("FAILED");
    expect(attempt3.canRetry).toBe(false);
  });

  it("handles UNKNOWN write outcomes safely: verifies only if t=0 read-back proves target, otherwise stays UNKNOWN with canRetry=false", () => {
    const resolvedByT0 = classifyPostWriteOutcome({
      writeOutcome: "UNKNOWN",
      writeErrorCode: "UNKNOWN_OUTCOME",
      readBack: {
        ok: true,
        observedPrice: 110_000n,
        observedResetEpoch: 0n,
        observedAt: BASE_NOW,
        providerRequestId: "req-t0-target",
      },
      expectedPrice: 100_000n,
      targetPrice: 110_000n,
      expectedResetEpoch: 0n,
      attemptNumber: 1,
      executeBy: EXECUTE_BY,
      now: BASE_NOW,
    });
    expect(resolvedByT0.executionStatus).toBe("VERIFIED");

    const staysUnknown = classifyPostWriteOutcome({
      writeOutcome: "UNKNOWN",
      writeErrorCode: "UNKNOWN_OUTCOME",
      readBack: {
        ok: true,
        observedPrice: 100_000n,
        observedResetEpoch: 0n,
        observedAt: BASE_NOW,
        providerRequestId: "req-t0-expected",
      },
      expectedPrice: 100_000n,
      targetPrice: 110_000n,
      expectedResetEpoch: 0n,
      attemptNumber: 1,
      executeBy: EXECUTE_BY,
      now: BASE_NOW,
    });
    expect(staysUnknown.executionStatus).toBe("UNKNOWN");
    expect(staysUnknown.canRetry).toBe(false);
    expect(staysUnknown.unknownAt).toEqual(BASE_NOW);
    expect(staysUnknown.verifyBy).toEqual(
      new Date(BASE_NOW.getTime() + UNKNOWN_VERIFICATION_WINDOW_MS),
    );
  });

  it("evaluates bounded t=0/20/40s UNKNOWN reconciliation schedule and expires immediately at verifyBy", () => {
    expect(UNKNOWN_RECONCILE_POLL_MS).toBe(5_000);
    expect(UNKNOWN_RECONCILE_OFFSETS_SEC).toEqual([0, 20, 40]);

    const unknownAt = new Date("2026-12-22T10:00:00.000Z");
    const verifyBy = new Date("2026-12-22T10:01:00.000Z");

    expect(
      evaluateUnknownReconciliationSchedule({
        unknownAt,
        verifyBy,
        now: unknownAt,
        completedCheckOffsetsSec: [],
      }),
    ).toEqual({ action: "CHECK_DUE", dueOffsetSec: 0 });

    expect(
      evaluateUnknownReconciliationSchedule({
        unknownAt,
        verifyBy,
        now: new Date(unknownAt.getTime() + 10_000),
        completedCheckOffsetsSec: [0],
      }),
    ).toEqual({ action: "WAIT" });

    expect(
      evaluateUnknownReconciliationSchedule({
        unknownAt,
        verifyBy,
        now: new Date(unknownAt.getTime() + 20_000),
        completedCheckOffsetsSec: [0],
      }),
    ).toEqual({ action: "CHECK_DUE", dueOffsetSec: 20 });

    expect(
      evaluateUnknownReconciliationSchedule({
        unknownAt,
        verifyBy,
        now: new Date(unknownAt.getTime() + 45_000),
        completedCheckOffsetsSec: [0, 20],
      }),
    ).toEqual({ action: "CHECK_DUE", dueOffsetSec: 40 });

    // All 3 checks completed before verifyBy -> WAIT (0 extra GET calls)
    expect(
      evaluateUnknownReconciliationSchedule({
        unknownAt,
        verifyBy,
        now: new Date(unknownAt.getTime() + 50_000),
        completedCheckOffsetsSec: [0, 20, 40],
      }),
    ).toEqual({ action: "WAIT" });

    // At or past verifyBy -> EXPIRE_UNVERIFIED immediately BEFORE any GET
    expect(
      evaluateUnknownReconciliationSchedule({
        unknownAt,
        verifyBy,
        now: verifyBy,
        completedCheckOffsetsSec: [0],
      }),
    ).toEqual({ action: "EXPIRE_UNVERIFIED" });
  });

  it("classifies UNKNOWN read-back safely without false FAILED when prior write effect is unproven (CF03)", () => {
    const unknownAt = new Date("2026-12-22T10:00:00.000Z");
    const verifyBy = new Date("2026-12-22T10:01:00.000Z");
    const midWindow = new Date("2026-12-22T10:00:25.000Z");

    expect(
      classifyUnknownReconcileReadBack({
        observedPrice: 110_000n,
        expectedPrice: 100_000n,
        targetPrice: 110_000n,
        observedResetEpoch: 0n,
        expectedResetEpoch: 0n,
        providerProvesPriorWriteStopped: false,
        now: midWindow,
        verifyBy,
      }),
    ).toBe("RESOLVE_VERIFIED");

    // Epoch mismatch MUST NOT verify even if price numerically equals targetPrice
    expect(
      classifyUnknownReconcileReadBack({
        observedPrice: 110_000n,
        expectedPrice: 100_000n,
        targetPrice: 110_000n,
        observedResetEpoch: 1n,
        expectedResetEpoch: 0n,
        providerProvesPriorWriteStopped: true,
        now: midWindow,
        verifyBy,
      }),
    ).toBe("KEEP_UNKNOWN");

    // Observed expectedPrice WITHOUT proof prior write stopped MUST stay UNKNOWN (never FAILED)
    expect(
      classifyUnknownReconcileReadBack({
        observedPrice: 100_000n,
        expectedPrice: 100_000n,
        targetPrice: 110_000n,
        observedResetEpoch: 0n,
        expectedResetEpoch: 0n,
        providerProvesPriorWriteStopped: false,
        now: midWindow,
        verifyBy,
      }),
    ).toBe("KEEP_UNKNOWN");

    // Observed expectedPrice WITH explicit provider proof prior write stopped -> RESOLVE_FAILED
    expect(
      classifyUnknownReconcileReadBack({
        observedPrice: 100_000n,
        expectedPrice: 100_000n,
        targetPrice: 110_000n,
        observedResetEpoch: 0n,
        expectedResetEpoch: 0n,
        providerProvesPriorWriteStopped: true,
        now: midWindow,
        verifyBy,
      }),
    ).toBe("RESOLVE_FAILED");

    // Drifted price WITH proof -> RESOLVE_STALE; WITHOUT proof -> KEEP_UNKNOWN
    expect(
      classifyUnknownReconcileReadBack({
        observedPrice: 105_000n,
        expectedPrice: 100_000n,
        targetPrice: 110_000n,
        observedResetEpoch: 0n,
        expectedResetEpoch: 0n,
        providerProvesPriorWriteStopped: true,
        now: midWindow,
        verifyBy,
      }),
    ).toBe("RESOLVE_STALE");

    expect(
      classifyUnknownReconcileReadBack({
        observedPrice: 100_000n,
        expectedPrice: 100_000n,
        targetPrice: 110_000n,
        observedResetEpoch: 0n,
        expectedResetEpoch: 0n,
        providerProvesPriorWriteStopped: false,
        now: verifyBy,
        verifyBy,
      }),
    ).toBe("EXPIRE_UNVERIFIED");
  });
});
