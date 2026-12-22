import { describe, expect, it } from "vitest";

import {
  classifyPostWriteOutcome,
  classifyPreWritePriceObservation,
  computeOutboxBackoffMs,
  EXECUTION_FINAL_SLA_MS,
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
});
