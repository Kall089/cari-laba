import { describe, expect, it } from "vitest";

import { EXECUTION_STATUSES } from "../enums/domain-enums";
import { AppError } from "../errors/app-error";
import {
  buildAttemptIdempotencyKey,
  canManualRetryExecution,
  canTransitionExecutionStatus,
  canTransitionProposalStatus,
  deriveProposalExecutionOutcome,
  isExecutionHoldingReservation,
  isExecutionSuccess,
  isExecutionTerminal,
  isExecutionUncertain,
  verificationEvidenceSchema,
} from "./execution-evidence";

describe("ADR-004 ExecutionAttempt, VerificationEvidence & Execution safety guards", () => {
  it("builds deterministic attempt idempotency keys and rejects invalid attempt numbers", () => {
    expect(buildAttemptIdempotencyKey("exec-123", 1)).toBe("exec-123:1");
    expect(buildAttemptIdempotencyKey("exec-123", 2)).toBe("exec-123:2");
    expect(buildAttemptIdempotencyKey("exec-123", 3)).toBe("exec-123:3");

    expect(() => buildAttemptIdempotencyKey("   ", 1)).toThrow(AppError);
    expect(() => buildAttemptIdempotencyKey("exec-123", 4 as 3)).toThrow(AppError);
    expect(() => buildAttemptIdempotencyKey("exec-123", 0 as 1)).toThrow(AppError);
  });

  it("enforces strict allowlist schema on verification_evidence JSONB (rejects raw headers/secrets)", () => {
    const valid = {
      source: "ADAPTER_GET_PRICE" as const,
      listingId: "11111111-1111-4111-8111-111111111111",
      connectionId: "22222222-2222-4222-8222-222222222222",
      observedPrice: "116000",
      expectedPrice: "100000",
      targetPrice: "116000",
      observedAt: "2026-12-20T10:00:00.000Z",
      providerRequestId: "sim-req-001",
      resetEpochObserved: 0,
      comparisonResult: "MATCHED_TARGET" as const,
      reason: "Read-back price matched approved target.",
      verificationCheckOffsetsSec: [0, 20],
    };

    expect(verificationEvidenceSchema.safeParse(valid).success).toBe(true);

    const leaked = {
      ...valid,
      authorizationHeader: "Bearer secret-simulator-token",
    };
    expect(verificationEvidenceSchema.safeParse(leaked).success).toBe(false);
  });

  it("guarantees UNKNOWN and UNVERIFIED are NEVER treated as success or eligible for manual retry", () => {
    const now = new Date("2026-12-20T10:05:00.000Z");
    const executeBy = new Date("2026-12-20T10:15:00.000Z");

    for (const status of EXECUTION_STATUSES) {
      expect(isExecutionSuccess(status)).toBe(status === "VERIFIED");
    }

    expect(isExecutionUncertain("UNKNOWN")).toBe(true);
    expect(isExecutionUncertain("UNVERIFIED")).toBe(true);
    expect(isExecutionUncertain("VERIFIED")).toBe(false);
    expect(isExecutionUncertain("FAILED")).toBe(false);

    // UNKNOWN & UNVERIFIED MUST NEVER allow blind manual retry even if canRetry were erroneously true
    expect(
      canManualRetryExecution({ status: "UNKNOWN", canRetry: true, attempts: 1, executeBy, now }),
    ).toBe(false);
    expect(
      canManualRetryExecution({
        status: "UNVERIFIED",
        canRetry: true,
        attempts: 1,
        executeBy,
        now,
      }),
    ).toBe(false);
    expect(
      canManualRetryExecution({ status: "VERIFIED", canRetry: true, attempts: 1, executeBy, now }),
    ).toBe(false);

    // Only FAILED with canRetry=true, attempts in [1,2], before executeBy is eligible
    expect(
      canManualRetryExecution({ status: "FAILED", canRetry: true, attempts: 1, executeBy, now }),
    ).toBe(true);
    expect(
      canManualRetryExecution({ status: "FAILED", canRetry: true, attempts: 2, executeBy, now }),
    ).toBe(true);
    // 4th attempt rejected (attempts >= 3)
    expect(
      canManualRetryExecution({ status: "FAILED", canRetry: true, attempts: 3, executeBy, now }),
    ).toBe(false);
    // Abandoned / retry-disabled rejected
    expect(
      canManualRetryExecution({ status: "FAILED", canRetry: false, attempts: 1, executeBy, now }),
    ).toBe(false);
    // Expired executeBy rejected
    expect(
      canManualRetryExecution({
        status: "FAILED",
        canRetry: true,
        attempts: 1,
        executeBy,
        now: executeBy,
      }),
    ).toBe(false);
  });

  it("enforces execution and proposal state machine transitions and reservation rules", () => {
    // Forbidden blind retry transitions
    expect(canTransitionExecutionStatus("UNKNOWN", "QUEUED")).toBe(false);
    expect(canTransitionExecutionStatus("UNVERIFIED", "QUEUED")).toBe(false);
    expect(canTransitionExecutionStatus("VERIFIED", "QUEUED")).toBe(false);
    expect(canTransitionExecutionStatus("VERIFIED", "FAILED")).toBe(false);

    // Allowed lifecycle transitions
    expect(canTransitionExecutionStatus("QUEUED", "EXECUTING")).toBe(true);
    expect(canTransitionExecutionStatus("QUEUED", "EXPIRED")).toBe(true);
    expect(canTransitionExecutionStatus("EXECUTING", "VERIFIED")).toBe(true);
    expect(canTransitionExecutionStatus("EXECUTING", "UNKNOWN")).toBe(true);
    expect(canTransitionExecutionStatus("UNKNOWN", "VERIFIED")).toBe(true);
    expect(canTransitionExecutionStatus("UNKNOWN", "UNVERIFIED")).toBe(true);
    expect(canTransitionExecutionStatus("FAILED", "QUEUED")).toBe(true);

    // Proposal transitions
    expect(canTransitionProposalStatus("PENDING", "APPROVED")).toBe(true);
    expect(canTransitionProposalStatus("PENDING", "SUPERSEDED")).toBe(true);
    expect(canTransitionProposalStatus("APPROVED", "PENDING")).toBe(false);
    expect(canTransitionProposalStatus("EXPIRED", "APPROVED")).toBe(false);

    // Active reservation / quarantine retention
    expect(isExecutionHoldingReservation("QUEUED", false)).toBe(true);
    expect(isExecutionHoldingReservation("EXECUTING", false)).toBe(true);
    expect(isExecutionHoldingReservation("UNKNOWN", false)).toBe(true);
    expect(isExecutionHoldingReservation("UNVERIFIED", false)).toBe(true);
    expect(isExecutionHoldingReservation("FAILED", true)).toBe(true);
    expect(isExecutionHoldingReservation("FAILED", false)).toBe(false);
    expect(isExecutionHoldingReservation("VERIFIED", false)).toBe(false);
    expect(isExecutionHoldingReservation("STALE", false)).toBe(false);
    expect(isExecutionHoldingReservation("EXPIRED", false)).toBe(false);

    expect(isExecutionTerminal("FAILED", true)).toBe(false);
    expect(isExecutionTerminal("FAILED", false)).toBe(true);
    expect(isExecutionTerminal("UNVERIFIED", false)).toBe(true);
  });

  it("derives aggregate proposal outcomes without collapsing UNVERIFIED into VERIFIED", () => {
    expect(deriveProposalExecutionOutcome(["VERIFIED", "VERIFIED"])).toBe("VERIFIED");
    expect(deriveProposalExecutionOutcome(["VERIFIED", "FAILED"])).toBe("PARTIAL");
    expect(deriveProposalExecutionOutcome(["VERIFIED", "STALE"])).toBe("PARTIAL");
    expect(deriveProposalExecutionOutcome(["VERIFIED", "UNVERIFIED"])).toBe("UNVERIFIED");
    expect(deriveProposalExecutionOutcome(["FAILED", "EXPIRED"])).toBe("FAILED");
    expect(deriveProposalExecutionOutcome(["VERIFIED", "QUEUED"])).toBe("IN_PROGRESS");
    expect(deriveProposalExecutionOutcome(["VERIFIED", "UNKNOWN"])).toBe("IN_PROGRESS");
    expect(() => deriveProposalExecutionOutcome([])).toThrow(AppError);
  });
});
