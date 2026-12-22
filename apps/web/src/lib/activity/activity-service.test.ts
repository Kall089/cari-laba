import {
  encodeActivityCursor,
  type ActivityReadPersistencePort,
  type ActorContext,
} from "@carilaba/domain";
import { describe, expect, it, vi } from "vitest";

import { ActivityService } from "./activity-service";

const WS_A = "11111111-1111-4111-8111-111111111111";
const WS_B = "22222222-2222-4222-8222-222222222222";
const USER_A = "33333333-3333-4333-8333-333333333333";
const AUDIT_1 = "44444444-4444-4444-8444-444444444444";
const EXEC_1 = "55555555-5555-4555-8555-555555555555";
const PROP_1 = "66666666-6666-4666-8666-666666666666";
const LISTING_1 = "77777777-7777-4777-8777-777777777777";
const CORR_1 = "88888888-8888-4888-8888-888888888888";

const ACTOR_A: ActorContext = {
  userId: USER_A,
  userEmail: "secret.owner@demo.carilaba.local",
  workspaceId: WS_A,
  workspaceName: "Demo A",
  isDemoWorkspace: true,
  resetEpoch: 2n,
  resetState: "RESET_FAILED",
  sessionId: "99999999-9999-4999-8999-999999999999",
  role: "OWNER",
  geminiConsentAt: null,
  geminiConsentRevokedAt: null,
  geminiConsentPolicyVersion: null,
};

describe("CORE-12 ActivityService", () => {
  it("lists sanitized multi-epoch activity even during RESET_FAILED and emits nextCursor without leaking email", async () => {
    const now = new Date("2026-12-22T10:00:00.000Z");
    const repo: ActivityReadPersistencePort = {
      listActivity: vi.fn(async () => ({
        rows: [
          {
            id: AUDIT_1,
            createdAt: new Date("2026-12-22T09:55:00.000Z"),
            resetEpoch: 0n,
            correlationId: CORR_1,
            eventType: "EXECUTION_UNVERIFIED_QUARANTINED",
            actorType: "WORKER" as const,
            actorId: null,
            entityType: "Execution",
            entityId: EXEC_1,
            links: {
              agentRunId: null,
              proposalId: PROP_1,
              proposalVersion: 1,
              approvalId: null,
              executionId: EXEC_1,
              listingId: LISTING_1,
            },
            evidence: {
              expectedPrice: "100000",
              targetPrice: "116000",
              observedPrice: "100000",
              readBackAt: new Date("2026-12-22T09:54:50.000Z"),
              providerRequestId: "sim-req-1",
              executionStatus: "UNVERIFIED" as const,
              attempts: 1,
              errorCode: "VERIFICATION_TIMEOUT",
            },
          },
        ],
        hasMore: true,
      })),
    };

    const service = new ActivityService({ activityRepo: repo, now: () => now });
    const res = await service.listActivity(ACTOR_A, { limit: 1 });

    expect(res.items).toHaveLength(1);
    expect(res.items[0]!.resetEpoch).toBe(0);
    expect(res.items[0]!.actor.label).toBe("Worker Eksekusi");
    expect(res.items[0]!.evidence.executionStatus).toBe("UNVERIFIED");
    expect(res.nextCursor).toBeTruthy();
    expect(JSON.stringify(res)).not.toContain("secret.owner@demo.carilaba.local");
  });

  it("rejects cross-workspace cursor replay with VALIDATION_ERROR", async () => {
    const repo: ActivityReadPersistencePort = {
      listActivity: vi.fn(async () => ({ rows: [], hasMore: false })),
    };
    const service = new ActivityService({ activityRepo: repo });
    const foreignCursor = encodeActivityCursor({
      workspaceId: WS_B,
      filterFingerprint: "|||||",
      createdAt: new Date("2026-12-22T09:00:00.000Z"),
      id: AUDIT_1,
    });

    await expect(service.listActivity(ACTOR_A, { cursor: foreignCursor })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
    expect(repo.listActivity).not.toHaveBeenCalled();
  });
});
