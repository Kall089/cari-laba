import {
  AppError,
  type ActorContext,
  type DemoResetPersistencePort,
  type DemoResetRecord,
} from "@carilaba/domain";
import { describe, expect, it, vi } from "vitest";

import { DemoResetService } from "./demo-reset-service";

const WS_DEMO = "11111111-1111-4111-8111-111111111111";
const USER_A = "33333333-3333-4333-8333-333333333333";
const RESET_1 = "77777777-7777-4777-8777-777777777777";
const RESET_2 = "88888888-8888-4888-8888-888888888888";

const DEMO_ACTOR: ActorContext = {
  userId: USER_A,
  userEmail: "owner-a@example.com",
  workspaceId: WS_DEMO,
  workspaceName: "Demo Workspace",
  isDemoWorkspace: true,
  resetEpoch: 0n,
  resetState: "ACTIVE",
  sessionId: "99999999-9999-4999-8999-999999999999",
  role: "OWNER",
  geminiConsentAt: null,
  geminiConsentRevokedAt: null,
  geminiConsentPolicyVersion: null,
};

const NON_DEMO_ACTOR: ActorContext = {
  ...DEMO_ACTOR,
  isDemoWorkspace: false,
};

function makeRecord(overrides: Partial<DemoResetRecord> = {}): DemoResetRecord {
  const now = new Date("2026-12-24T05:00:00.000Z");
  return {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    workspaceId: WS_DEMO,
    resetId: RESET_1,
    requestedBy: USER_A,
    correlationId: "corr-1",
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
    deadlineAt: new Date(now.getTime() + 120_000),
    errorCode: null,
    errorMessageSafe: null,
    startedAt: now,
    completedAt: null,
    failedAt: null,
    updatedAt: now,
    ...overrides,
  };
}

describe("DemoResetService unit tests (CORE-14)", () => {
  it("rejects non-demo workspaces with 403 FORBIDDEN on initiate and getResetStatus", async () => {
    const repo: DemoResetPersistencePort = {
      getResetStatus: vi.fn(),
      consumeResetRateLimit: vi.fn(),
      initiateOrResumeReset: vi.fn(),
    };
    const service = new DemoResetService({ demoResetRepo: repo });

    await expect(
      service.initiateOrResumeReset(
        NON_DEMO_ACTOR,
        { confirm: true, resetId: RESET_1 },
        { correlationId: "corr-1" },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN", statusCode: 403 });

    await expect(service.getResetStatus(NON_DEMO_ACTOR, RESET_1)).rejects.toMatchObject({
      code: "FORBIDDEN",
      statusCode: 403,
    });

    expect(repo.getResetStatus).not.toHaveBeenCalled();
    expect(repo.consumeResetRateLimit).not.toHaveBeenCalled();
    expect(repo.initiateOrResumeReset).not.toHaveBeenCalled();
  });

  it("rejects mismatched Idempotency-Key header with 409 IDEMPOTENCY_CONFLICT", async () => {
    const repo: DemoResetPersistencePort = {
      getResetStatus: vi.fn(),
      consumeResetRateLimit: vi.fn(),
      initiateOrResumeReset: vi.fn(),
    };
    const service = new DemoResetService({ demoResetRepo: repo });

    await expect(
      service.initiateOrResumeReset(
        DEMO_ACTOR,
        { confirm: true, resetId: RESET_1 },
        { correlationId: "corr-1", idempotencyKey: RESET_2 },
      ),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT", statusCode: 409 });

    expect(repo.getResetStatus).not.toHaveBeenCalled();
    expect(repo.initiateOrResumeReset).not.toHaveBeenCalled();
  });

  it("consumes rate limit for new resetId, throws 429 RATE_LIMITED when exceeded, and returns 202 DTO on success", async () => {
    const record = makeRecord();
    const repo: DemoResetPersistencePort = {
      getResetStatus: vi.fn(async () => null),
      consumeResetRateLimit: vi
        .fn()
        .mockResolvedValueOnce({ allowed: true, count: 1, limit: 5, retryAfterSeconds: 0 })
        .mockResolvedValueOnce({ allowed: false, count: 6, limit: 5, retryAfterSeconds: 42 }),
      initiateOrResumeReset: vi.fn(async () => ({
        record,
        wasCreated: true,
        resumed: false,
      })),
    };
    const service = new DemoResetService({
      demoResetRepo: repo,
      now: () => new Date("2026-12-24T05:00:00.000Z"),
    });

    const accepted = await service.initiateOrResumeReset(
      DEMO_ACTOR,
      { confirm: true, resetId: RESET_1 },
      { correlationId: "corr-1", idempotencyKey: RESET_1 },
    );

    expect(accepted).toEqual({
      resetId: RESET_1,
      status: "RESETTING",
      resetEpoch: 1,
      statusUrl: `/api/demo/reset/${RESET_1}`,
    });
    expect(repo.consumeResetRateLimit).toHaveBeenCalledTimes(1);

    try {
      await service.initiateOrResumeReset(
        DEMO_ACTOR,
        { confirm: true, resetId: RESET_2 },
        { correlationId: "corr-2" },
      );
      expect.unreachable("Expected RATE_LIMITED");
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).code).toBe("RATE_LIMITED");
      expect((error as AppError).statusCode).toBe(429);
      expect((error as AppError).retryAfter).toBe(42);
    }
  });

  it("skips rate-limit consumption when replaying or resuming an existing resetId", async () => {
    const failedRecord = makeRecord({
      status: "RESET_FAILED",
      simulatorAState: "ACKED",
      simulatorBState: "FAILED",
      errorCode: "PROVIDER_UNAVAILABLE",
    });
    const resumedRecord = makeRecord({
      status: "RESETTING",
      simulatorAState: "ACKED",
      simulatorBState: "PENDING",
      errorCode: null,
    });
    const repo: DemoResetPersistencePort = {
      getResetStatus: vi.fn(async () => failedRecord),
      consumeResetRateLimit: vi.fn(),
      initiateOrResumeReset: vi.fn(async () => ({
        record: resumedRecord,
        wasCreated: false,
        resumed: true,
      })),
    };
    const service = new DemoResetService({ demoResetRepo: repo });

    const dto = await service.initiateOrResumeReset(
      DEMO_ACTOR,
      { confirm: true, resetId: RESET_1 },
      { correlationId: "corr-resume" },
    );

    expect(dto.status).toBe("RESETTING");
    expect(dto.resetEpoch).toBe(1);
    expect(repo.consumeResetRateLimit).not.toHaveBeenCalled();
    expect(repo.initiateOrResumeReset).toHaveBeenCalledTimes(1);
  });

  it("throws 404 NOT_FOUND on unknown resetId and returns sanitized progress + errorCode on getResetStatus", async () => {
    const failedRecord = makeRecord({
      status: "RESET_FAILED",
      applicationState: "COMPLETED",
      simulatorAState: "ACKED",
      simulatorBState: "FAILED",
      errorCode: "PROVIDER_UNAVAILABLE",
    });
    const repo: DemoResetPersistencePort = {
      getResetStatus: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(failedRecord),
      consumeResetRateLimit: vi.fn(),
      initiateOrResumeReset: vi.fn(),
    };
    const service = new DemoResetService({ demoResetRepo: repo });

    await expect(service.getResetStatus(DEMO_ACTOR, RESET_1)).rejects.toMatchObject({
      code: "NOT_FOUND",
      statusCode: 404,
    });

    const statusDto = await service.getResetStatus(DEMO_ACTOR, RESET_1);
    expect(statusDto).toEqual({
      resetId: RESET_1,
      status: "RESET_FAILED",
      resetEpoch: 1,
      progress: {
        applicationState: "COMPLETED",
        simulatorState: "FAILED",
        verificationState: "FAILED",
      },
      errorCode: "PROVIDER_UNAVAILABLE",
      updatedAt: "2026-12-24T05:00:00.000Z",
    });
  });
});
