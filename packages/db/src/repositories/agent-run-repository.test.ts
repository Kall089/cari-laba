import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";

import { PrismaAgentRunRepository, PrismaRateLimitRepository } from "./governance-repositories";

const WS_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "22222222-2222-4222-8222-222222222222";
const RUN_ID = "33333333-3333-4333-8333-333333333333";
const PARENT_RUN_ID = "44444444-4444-4444-8444-444444444444";
const EVENT_ID = "55555555-5555-4555-8555-555555555555";

describe("CP-02 + CP-06 PrismaAgentRunRepository & PrismaRateLimitRepository unit contracts", () => {
  it("explicitly inserts status=QUEUED on createRunWithInitialEvent and supersedes WAITING_CLARIFICATION atomically", async () => {
    const now = new Date("2026-12-21T08:00:00.000Z");
    const createRunMock = vi.fn().mockResolvedValue({
      id: RUN_ID,
      workspaceId: WS_ID,
      userId: USER_ID,
      mode: "FIXED",
      status: "QUEUED",
      modelId: null,
      promptVersion: "fixed-margin-review-v1",
      sanitizedContext: { resetEpoch: "1" },
      toolCalls: [],
      errorCode: null,
      startedAt: now,
      endedAt: null,
    });
    const updateManyMock = vi.fn().mockResolvedValue({ count: 1 });
    const createEventMock = vi.fn().mockResolvedValue({
      id: EVENT_ID,
      workspaceId: WS_ID,
      runId: RUN_ID,
      seq: 1,
      type: "progress",
      payload: {
        type: "progress",
        schemaVersion: 1,
        stage: "plan",
        status: "running",
        message: "Menyiapkan analisis margin.",
      },
      createdAt: now,
    });
    const queryRawMock = vi
      .fn()
      .mockResolvedValueOnce([{ reset_state: "ACTIVE", reset_epoch: 1n }])
      .mockResolvedValueOnce([
        {
          id: PARENT_RUN_ID,
          user_id: USER_ID,
          status: "WAITING_CLARIFICATION",
          sanitized_context: { resetEpoch: "1" },
          started_at: new Date("2026-12-21T07:55:00.000Z"),
        },
      ]);

    const txClient = {
      $queryRaw: queryRawMock,
      agentRun: {
        create: createRunMock,
        updateMany: updateManyMock,
      },
      agentEvent: {
        create: createEventMock,
      },
    };
    const prisma = {
      $transaction: vi.fn(async (cb: (client: unknown) => Promise<unknown>) => cb(txClient)),
    } as unknown as PrismaClient;

    const repo = new PrismaAgentRunRepository(prisma);
    const result = await repo.createRunWithInitialEvent({
      workspaceId: WS_ID,
      userId: USER_ID,
      mode: "FIXED",
      userMessage: "Lanjutkan dengan listing A",
      promptVersion: "fixed-margin-review-v1",
      sanitizedContext: { resetEpoch: "1", replyToRunId: PARENT_RUN_ID },
      initialProgressEvent: {
        type: "progress",
        schemaVersion: 1,
        stage: "plan",
        status: "running",
        message: "Menyiapkan analisis margin.",
      },
      replyToRunId: PARENT_RUN_ID,
      expectedResetEpoch: 1n,
      now,
    });

    expect(createRunMock).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: "QUEUED",
          modelId: null,
        }),
      }),
    );
    expect(updateManyMock).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          workspaceId: WS_ID,
          id: PARENT_RUN_ID,
          status: "WAITING_CLARIFICATION",
        },
        data: expect.objectContaining({
          status: "COMPLETED",
          sanitizedContext: expect.objectContaining({
            supersededByRunId: RUN_ID,
          }),
        }),
      }),
    );
    expect(result.run.status).toBe("QUEUED");
    expect(result.initialEvent.seq).toBe(1);
    expect(result.supersededRunId).toBe(PARENT_RUN_ID);
  });

  it("CP06-F07: rejects replyToRunId with 409 RESET_EPOCH_MISMATCH when resetEpoch advanced OR missing (fail-closed)", async () => {
    for (const parentCtx of [{ resetEpoch: "1" }, {}, { resetEpoch: "invalid" }]) {
      const txClient = {
        $queryRaw: vi
          .fn()
          .mockResolvedValueOnce([{ reset_state: "ACTIVE", reset_epoch: 2n }])
          .mockResolvedValueOnce([
            {
              id: PARENT_RUN_ID,
              user_id: USER_ID,
              status: "WAITING_CLARIFICATION",
              sanitized_context: parentCtx,
              started_at: new Date("2026-12-21T07:55:00.000Z"),
            },
          ]),
      };
      const prisma = {
        $transaction: vi.fn(async (cb: (client: unknown) => Promise<unknown>) => cb(txClient)),
      } as unknown as PrismaClient;

      const repo = new PrismaAgentRunRepository(prisma);
      await expect(
        repo.createRunWithInitialEvent({
          workspaceId: WS_ID,
          userId: USER_ID,
          mode: "FIXED",
          promptVersion: "fixed-margin-review-v1",
          sanitizedContext: { resetEpoch: "2" },
          initialProgressEvent: {
            type: "progress",
            schemaVersion: 1,
            stage: "plan",
            status: "running",
            message: "Menyiapkan analisis.",
          },
          replyToRunId: PARENT_RUN_ID,
          expectedResetEpoch: 2n,
          now: new Date("2026-12-21T08:00:00.000Z"),
        }),
      ).rejects.toMatchObject({ code: "RESET_EPOCH_MISMATCH", statusCode: 409 });
    }
  });

  it("claims QUEUED runs via atomic CAS, allocates monotonic event seq under FOR UPDATE, and rejects terminal appendEvent (CP06-F02)", async () => {
    const updateManyMock = vi
      .fn()
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    const queryRawMock = vi
      .fn()
      .mockResolvedValueOnce([{ id: RUN_ID, status: "RUNNING" }])
      .mockResolvedValueOnce([{ next_seq: 4 }])
      .mockResolvedValueOnce([{ id: RUN_ID, status: "COMPLETED" }])
      .mockResolvedValueOnce([{ id: RUN_ID, status: "FAILED" }])
      .mockResolvedValueOnce([{ id: RUN_ID, status: "CANCELLED" }]);
    const createEventMock = vi.fn().mockResolvedValue({
      id: EVENT_ID,
      workspaceId: WS_ID,
      runId: RUN_ID,
      seq: 4,
      type: "response_summary",
      payload: {
        type: "response_summary",
        schemaVersion: 1,
        templateId: "greet",
        title: "Halo",
        body: "Selamat datang di CariLaba.",
        facts: {},
        disclaimers: [],
      },
      createdAt: new Date("2026-12-21T08:00:02.000Z"),
    });

    const prisma = {
      agentRun: { updateMany: updateManyMock },
      $transaction: vi.fn(async (cb: (client: unknown) => Promise<unknown>) =>
        cb({
          $queryRaw: queryRawMock,
          agentEvent: { create: createEventMock },
        }),
      ),
    } as unknown as PrismaClient;

    const repo = new PrismaAgentRunRepository(prisma);
    expect(await repo.claimQueuedRun(WS_ID, RUN_ID, new Date())).toBe(true);
    expect(await repo.claimQueuedRun(WS_ID, RUN_ID, new Date())).toBe(false);

    const appended = await repo.appendEvent(WS_ID, RUN_ID, {
      type: "response_summary",
      schemaVersion: 1,
      templateId: "greet",
      title: "Halo",
      body: "Selamat datang di CariLaba.",
      facts: {},
      disclaimers: [],
    });
    expect(appended.seq).toBe(4);
    expect(appended.schemaVersion).toBe(1);

    // Terminal statuses COMPLETED, FAILED, CANCELLED all fail atomically with 409 VERSION_CONFLICT
    for (let i = 0; i < 3; i += 1) {
      await expect(
        repo.appendEvent(WS_ID, RUN_ID, {
          type: "progress",
          schemaVersion: 1,
          stage: "validate",
          status: "done",
          message: "Late event",
        }),
      ).rejects.toMatchObject({ code: "VERSION_CONFLICT", statusCode: 409 });
    }
  });

  it("enforces atomic fixed-window rate limits and fails closed on DB error", async () => {
    const now = new Date("2026-12-21T08:00:15.000Z");
    const expiresAt = new Date("2026-12-21T08:01:00.000Z");
    const queryRawMock = vi
      .fn()
      .mockResolvedValueOnce([{ count: 15, expires_at: expiresAt }])
      .mockResolvedValueOnce([{ count: 16, expires_at: expiresAt }])
      .mockRejectedValueOnce(new Error("connection lost"));

    const prisma = { $queryRaw: queryRawMock } as unknown as PrismaClient;
    const limiter = new PrismaRateLimitRepository(prisma);

    const allowedResult = await limiter.consumeFixedWindow({
      key: `agent:runs:user:${USER_ID}`,
      limit: 15,
      windowMs: 60_000,
      now,
    });
    expect(allowedResult.allowed).toBe(true);
    expect(allowedResult.retryAfterSeconds).toBe(0);

    const deniedResult = await limiter.consumeFixedWindow({
      key: `agent:runs:user:${USER_ID}`,
      limit: 15,
      windowMs: 60_000,
      now,
    });
    expect(deniedResult.allowed).toBe(false);
    expect(deniedResult.retryAfterSeconds).toBe(45);

    await expect(
      limiter.consumeFixedWindow({
        key: `agent:runs:user:${USER_ID}`,
        limit: 15,
        windowMs: 60_000,
        now,
      }),
    ).rejects.toMatchObject({ code: "INTERNAL_ERROR" });
  });
});
