import { describe, expect, it } from "vitest";

import {
  DEMO_RESET_DEADLINE_MS,
  demoResetOutboxPayloadSchema,
  demoResetRequestSchema,
  deriveDemoResetProgress,
  isDemoResetDeadlineExceeded,
  toDemoResetAcceptedResponse,
  toDemoResetStatusResponse,
  type DemoResetRecord,
} from "./demo-reset-contracts";

const WORKSPACE_ID = "11111111-1111-4111-8111-111111111111";
const RESET_ID = "22222222-2222-4222-8222-222222222222";
const DEMO_RESET_ID = "33333333-3333-4333-8333-333333333333";
const EVENT_ID = "44444444-4444-4444-8444-444444444444";

function makeRecord(overrides: Partial<DemoResetRecord> = {}): DemoResetRecord {
  const startedAt = new Date("2026-12-24T04:00:00.000Z");
  return {
    id: DEMO_RESET_ID,
    workspaceId: WORKSPACE_ID,
    resetId: RESET_ID,
    requestedBy: "55555555-5555-4555-8555-555555555555",
    correlationId: "66666666-6666-4666-8666-666666666666",
    previousEpoch: 0n,
    targetEpoch: 1n,
    status: "RESETTING",
    applicationState: "COMPLETED",
    simulatorAState: "PENDING",
    simulatorBState: "PENDING",
    simulatorAAck: null,
    simulatorBAck: null,
    verificationSummary: null,
    leaseToken: null,
    leaseUntil: null,
    deadlineAt: new Date(startedAt.getTime() + DEMO_RESET_DEADLINE_MS),
    errorCode: null,
    errorMessageSafe: null,
    startedAt,
    completedAt: null,
    failedAt: null,
    updatedAt: startedAt,
    ...overrides,
  };
}

describe("CORE-14 Demo Reset Domain Contracts", () => {
  it("validates strict POST /api/demo/reset request body and rejects confirm=false or extra keys", () => {
    expect(demoResetRequestSchema.safeParse({ confirm: true, resetId: RESET_ID }).success).toBe(
      true,
    );
    expect(demoResetRequestSchema.safeParse({ confirm: false, resetId: RESET_ID }).success).toBe(
      false,
    );
    expect(demoResetRequestSchema.safeParse({ confirm: true, resetId: "not-a-uuid" }).success).toBe(
      false,
    );
    expect(
      demoResetRequestSchema.safeParse({
        confirm: true,
        resetId: RESET_ID,
        workspaceId: WORKSPACE_ID,
      }).success,
    ).toBe(false);
  });

  it("validates outbox payload strictly", () => {
    expect(
      demoResetOutboxPayloadSchema.safeParse({
        eventId: EVENT_ID,
        demoResetId: DEMO_RESET_ID,
        resetId: RESET_ID,
      }).success,
    ).toBe(true);
    expect(
      demoResetOutboxPayloadSchema.safeParse({
        eventId: EVENT_ID,
        demoResetId: DEMO_RESET_ID,
        resetId: RESET_ID,
        secret: "leak",
      }).success,
    ).toBe(false);
  });

  it("derives progress across A+B, A-only/B-SKIPPED, partial ack, RESET_FAILED, and COMPLETED states", () => {
    expect(deriveDemoResetProgress(makeRecord())).toEqual({
      applicationState: "COMPLETED",
      simulatorState: "PENDING",
      verificationState: "PENDING",
    });

    expect(
      deriveDemoResetProgress(
        makeRecord({ simulatorAState: "ACKED", simulatorBState: "PENDING" }),
      ),
    ).toEqual({
      applicationState: "COMPLETED",
      simulatorState: "IN_PROGRESS",
      verificationState: "IN_PROGRESS",
    });

    expect(
      deriveDemoResetProgress(
        makeRecord({ simulatorAState: "ACKED", simulatorBState: "SKIPPED" }),
      ),
    ).toEqual({
      applicationState: "COMPLETED",
      simulatorState: "COMPLETED",
      verificationState: "IN_PROGRESS",
    });

    expect(
      deriveDemoResetProgress(
        makeRecord({
          status: "RESET_FAILED",
          simulatorAState: "VERIFIED",
          simulatorBState: "FAILED",
        }),
      ),
    ).toEqual({
      applicationState: "COMPLETED",
      simulatorState: "FAILED",
      verificationState: "FAILED",
    });

    expect(
      deriveDemoResetProgress(
        makeRecord({
          status: "COMPLETED",
          simulatorAState: "VERIFIED",
          simulatorBState: "SKIPPED",
        }),
      ),
    ).toEqual({
      applicationState: "COMPLETED",
      simulatorState: "COMPLETED",
      verificationState: "COMPLETED",
    });
  });

  it("evaluates 120s deadline boundary deterministically", () => {
    const deadlineAt = new Date("2026-12-24T04:02:00.000Z");
    expect(isDemoResetDeadlineExceeded(deadlineAt, new Date("2026-12-24T04:01:59.999Z"))).toBe(
      false,
    );
    expect(isDemoResetDeadlineExceeded(deadlineAt, new Date("2026-12-24T04:02:00.000Z"))).toBe(
      true,
    );
  });

  it("serializes accepted and status DTOs consistently", () => {
    const accepted = toDemoResetAcceptedResponse(makeRecord({ targetEpoch: 4n }));
    expect(accepted).toEqual({
      resetId: RESET_ID,
      status: "RESETTING",
      resetEpoch: 4,
      statusUrl: `/api/demo/reset/${RESET_ID}`,
    });

    const failedStatus = toDemoResetStatusResponse(
      makeRecord({
        status: "RESET_FAILED",
        targetEpoch: 4n,
        simulatorAState: "ACKED",
        simulatorBState: "FAILED",
        errorCode: "PROVIDER_UNAVAILABLE",
      }),
    );
    expect(failedStatus).toEqual({
      resetId: RESET_ID,
      status: "RESET_FAILED",
      resetEpoch: 4,
      progress: {
        applicationState: "COMPLETED",
        simulatorState: "FAILED",
        verificationState: "FAILED",
      },
      errorCode: "PROVIDER_UNAVAILABLE",
      updatedAt: "2026-12-24T04:00:00.000Z",
    });
  });
});
