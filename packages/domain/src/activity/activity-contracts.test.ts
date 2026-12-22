import { describe, expect, it } from "vitest";

import {
  computeActivityFilterFingerprint,
  decodeActivityCursor,
  DEFAULT_ACTIVITY_PAGE_LIMIT,
  encodeActivityCursor,
  formatSanitizedActorLabel,
  formatSanitizedActivitySummary,
  listActivityQuerySchema,
  MAX_ACTIVITY_PAGE_LIMIT,
} from "./activity-contracts";

const WORKSPACE_A = "11111111-1111-4111-8111-111111111111";
const WORKSPACE_B = "22222222-2222-4222-8222-222222222222";
const AUDIT_ID = "33333333-3333-4333-8333-333333333333";

describe("CORE-12 activity-contracts", () => {
  it("validates strict activity query params and bounds limit to 1..50", () => {
    expect(DEFAULT_ACTIVITY_PAGE_LIMIT).toBe(50);
    expect(MAX_ACTIVITY_PAGE_LIMIT).toBe(50);

    const parsed = listActivityQuerySchema.parse({
      limit: "25",
      resetEpoch: "0",
      entityType: "Execution",
    });
    expect(parsed.limit).toBe(25);
    expect(parsed.resetEpoch).toBe("0");

    expect(listActivityQuerySchema.safeParse({ limit: 51 }).success).toBe(false);
    expect(listActivityQuerySchema.safeParse({ limit: 0 }).success).toBe(false);
    expect(listActivityQuerySchema.safeParse({ unknownParam: "x" }).success).toBe(false);
    expect(listActivityQuerySchema.safeParse({ resetEpoch: "-1" }).success).toBe(false);
  });

  it("binds opaque activity cursor to workspaceId and active filter fingerprint", () => {
    const filters = {
      entityType: "Execution",
      entityId: null,
      proposalId: null,
      executionId: null,
      agentRunId: null,
      resetEpoch: 0n,
    };
    const fp = computeActivityFilterFingerprint(filters);
    const createdAt = new Date("2026-12-22T09:00:00.000Z");

    const encoded = encodeActivityCursor({
      workspaceId: WORKSPACE_A,
      filterFingerprint: fp,
      createdAt,
      id: AUDIT_ID,
    });

    const decoded = decodeActivityCursor(encoded, WORKSPACE_A, fp);
    expect(decoded.workspaceId).toBe(WORKSPACE_A);
    expect(decoded.id).toBe(AUDIT_ID);
    expect(decoded.createdAt.toISOString()).toBe(createdAt.toISOString());

    // Cross-workspace cursor reuse rejected
    expect(() => decodeActivityCursor(encoded, WORKSPACE_B, fp)).toThrow();
    // Filter change with stale cursor rejected
    expect(() => decodeActivityCursor(encoded, WORKSPACE_A, "|||||")).toThrow();
    // Tampered cursor rejected
    expect(() => decodeActivityCursor("not-valid-base64!!!", WORKSPACE_A, fp)).toThrow();
  });

  it("produces sanitized Bahasa Indonesia summaries and actor labels without emails or raw payloads", () => {
    expect(formatSanitizedActorLabel("USER")).toBe("Pemilik Usaha");
    expect(formatSanitizedActorLabel("WORKER")).toBe("Worker Eksekusi");
    expect(formatSanitizedActorLabel("SYSTEM")).toBe("Sistem");

    expect(
      formatSanitizedActivitySummary({
        eventType: "EXECUTION_UNVERIFIED_QUARANTINED",
        entityType: "Execution",
        proposalVersion: null,
        executionStatus: "UNVERIFIED",
        attempts: 1,
        errorCode: "VERIFICATION_TIMEOUT",
      }),
    ).toContain("UNVERIFIED");

    const fallback = formatSanitizedActivitySummary({
      eventType: "CUSTOM_EVENT<script>alert(1)</script>",
      entityType: "Execution",
      proposalVersion: null,
      executionStatus: null,
      attempts: null,
      errorCode: null,
    });
    expect(fallback).not.toContain("<script>");
  });
});
