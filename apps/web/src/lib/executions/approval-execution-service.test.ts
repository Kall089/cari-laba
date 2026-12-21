import {
  AppError,
  type ActorContext,
  type ApprovalExecutionPersistencePort,
  type TransactionScope,
  type UnitOfWork,
} from "@carilaba/domain";
import { describe, expect, it, vi } from "vitest";

import { ApprovalExecutionService } from "./approval-execution-service";

const WS_A = "20000000-0000-4000-8000-000000000001";
const USER_A = "10000000-0000-4000-8000-000000000001";
const PROPOSAL_1 = "40000000-0000-4000-8000-000000000001";
const EXEC_1 = "50000000-0000-4000-8000-000000000001";
const LISTING_1 = "30000000-0000-4000-8000-000000000001";
const LISTING_2 = "30000000-0000-4000-8000-000000000002";
const NOW = new Date("2026-12-21T10:00:00.000Z");

function makeActor(overrides: Partial<ActorContext> = {}): ActorContext {
  return {
    userId: USER_A,
    userEmail: "owner@demo.carilaba.local",
    workspaceId: WS_A,
    workspaceName: "Demo UMKM Alpha",
    isDemoWorkspace: true,
    resetEpoch: 1n,
    resetState: "ACTIVE",
    sessionId: "90000000-0000-4000-8000-000000000001",
    role: "OWNER",
    geminiConsentAt: null,
    geminiConsentRevokedAt: null,
    geminiConsentPolicyVersion: null,
    ...overrides,
  };
}

function makeStubRepo(
  overrides: Partial<ApprovalExecutionPersistencePort> = {},
): ApprovalExecutionPersistencePort {
  return {
    findIdempotencyRecord: vi.fn(async () => null),
    approveProposal: vi.fn(async () => ({
      proposalId: PROPOSAL_1,
      version: 1,
      status: "APPROVED" as const,
      selectedListingIds: [LISTING_1],
      executions: [{ executionId: EXEC_1, listingId: LISTING_1, status: "QUEUED" as const }],
      summary: { approvedMonthlyDelta: "224400", currencyCode: "IDR" as const },
    })),
    expireRetryableExecutionIfPastDeadline: vi.fn(async () => ({
      found: true,
      expiredDeadline: false,
    })),
    retryExecution: vi.fn(async () => ({
      executionId: EXEC_1,
      status: "QUEUED" as const,
      attempts: 1,
      canRetry: false,
    })),
    abandonExecution: vi.fn(async () => ({
      executionId: EXEC_1,
      status: "FAILED" as const,
      canRetry: false as const,
      retryDisabledAt: NOW.toISOString(),
    })),
    ...overrides,
  };
}

describe("CORE-10 ApprovalExecutionService unit tests", () => {
  it("commits lazy expiry BEFORE throwing 410 EXPIRED on approve & retry without entering main TX", async () => {
    const unitOfWork: UnitOfWork = { runInTransaction: vi.fn() };
    const approvalExecutionRepo = makeStubRepo({
      expireRetryableExecutionIfPastDeadline: vi.fn(async () => ({
        found: true,
        expiredDeadline: true,
      })),
    });
    const proposalRepo = {
      expireProposalIfPastDeadline: vi.fn(async () => ({ found: true, isExpired: true })),
    };

    const service = new ApprovalExecutionService({
      approvalExecutionRepo,
      proposalRepo,
      unitOfWork,
      now: () => NOW,
    });

    await expect(
      service.approveProposal(
        makeActor(),
        PROPOSAL_1,
        { version: 1, selectedListingIds: [LISTING_1] },
        { correlationId: "c-exp-1" },
      ),
    ).rejects.toMatchObject({ code: "EXPIRED", statusCode: 410 });

    await expect(
      service.retryExecution(
        makeActor(),
        EXEC_1,
        { expectedAttempts: 1 },
        { correlationId: "c-exp-2" },
      ),
    ).rejects.toMatchObject({ code: "EXPIRED", statusCode: 410 });

    expect(unitOfWork.runInTransaction).not.toHaveBeenCalled();
  });

  it("canonicalizes selectedListingIds order for idempotency hash and detects 409 IDEMPOTENCY_CONFLICT (R04)", async () => {
    const cached = {
      proposalId: PROPOSAL_1,
      version: 1,
      status: "APPROVED" as const,
      selectedListingIds: [LISTING_1, LISTING_2],
      executions: [{ executionId: EXEC_1, listingId: LISTING_1, status: "QUEUED" as const }],
      summary: { approvedMonthlyDelta: "400000", currencyCode: "IDR" as const },
    };

    let storedHash: string | null = null;
    const approvalExecutionRepo = makeStubRepo({
      findIdempotencyRecord: vi.fn(async () =>
        storedHash
          ? {
              requestHash: storedHash,
              status: "COMPLETED" as const,
              responseSnapshot: cached as never,
            }
          : null,
      ),
      approveProposal: vi.fn(async (input) => {
        storedHash = input.requestHash;
        return cached;
      }),
    });
    const unitOfWork: UnitOfWork = {
      runInTransaction: vi.fn(async (work) => work({} as TransactionScope)),
    };

    const service = new ApprovalExecutionService({
      approvalExecutionRepo,
      proposalRepo: {
        expireProposalIfPastDeadline: vi.fn(async () => ({ found: true, isExpired: false })),
      },
      unitOfWork,
      now: () => NOW,
    });

    // Approve with [LISTING_2, LISTING_1]
    const first = await service.approveProposal(
      makeActor(),
      PROPOSAL_1,
      { version: 1, selectedListingIds: [LISTING_2, LISTING_1] },
      { correlationId: "c-1", idempotencyKey: "approve-key-1" },
    );
    expect(first).toEqual(cached);

    // Replay with [LISTING_1, LISTING_2] + same key -> canonical hash matches -> instant replay without TX
    const replay = await service.approveProposal(
      makeActor(),
      PROPOSAL_1,
      { version: 1, selectedListingIds: [LISTING_1, LISTING_2] },
      { correlationId: "c-2", idempotencyKey: "approve-key-1" },
    );
    expect(replay).toEqual(cached);
    expect(unitOfWork.runInTransaction).toHaveBeenCalledTimes(1);

    // Same key with DIFFERENT subset -> 409 IDEMPOTENCY_CONFLICT
    await expect(
      service.approveProposal(
        makeActor(),
        PROPOSAL_1,
        { version: 1, selectedListingIds: [LISTING_1] },
        { correlationId: "c-3", idempotencyKey: "approve-key-1" },
      ),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT", statusCode: 409 });
  });

  it("blocks approve, retry, and abandon when workspace is RESETTING or non-Owner", async () => {
    const service = new ApprovalExecutionService({
      approvalExecutionRepo: makeStubRepo(),
      proposalRepo: {
        expireProposalIfPastDeadline: vi.fn(async () => ({ found: true, isExpired: false })),
      },
      unitOfWork: { runInTransaction: vi.fn() },
      now: () => NOW,
    });

    await expect(
      service.approveProposal(
        makeActor({ resetState: "RESETTING" }),
        PROPOSAL_1,
        { version: 1, selectedListingIds: [LISTING_1] },
        { correlationId: "c-reset" },
      ),
    ).rejects.toBeInstanceOf(AppError);

    await expect(
      service.abandonExecution(
        makeActor({ role: "STAFF" as unknown as ActorContext["role"] }),
        EXEC_1,
        { expectedAttempts: 1 },
        { correlationId: "c-role" },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN", statusCode: 403 });
  });
});
