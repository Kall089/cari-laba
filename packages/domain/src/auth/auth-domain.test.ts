import { describe, expect, it } from "vitest";

import {
  AppError,
  assertOwnerRole,
  assertWorkspaceActiveForMutation,
  assertWorkspaceOwnership,
  isGeminiConsentActive,
  loginRequestSchema,
  normalizeEmail,
  toAppError,
  toMeResponseDto,
  type ActorContext,
} from "../index";

function makeActor(overrides: Partial<ActorContext> = {}): ActorContext {
  return {
    userId: "11111111-1111-4111-8111-111111111111",
    userEmail: "owner-a@demo.carilaba.local",
    workspaceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    workspaceName: "Demo UMKM Alpha",
    isDemoWorkspace: true,
    resetEpoch: 2n,
    resetState: "ACTIVE",
    sessionId: "99999999-9999-4999-8999-999999999999",
    role: "OWNER",
    geminiConsentAt: null,
    geminiConsentRevokedAt: null,
    geminiConsentPolicyVersion: null,
    ...overrides,
  };
}

describe("@carilaba/domain auth & error contracts", () => {
  it("serializes AppError to the ADR-006 public error envelope without leaking internals", () => {
    const validationErr = new AppError({
      code: "VALIDATION_ERROR",
      message: "Data tidak valid.",
      details: [{ field: "email", issue: "Format email tidak valid." }],
    });

    expect(validationErr.statusCode).toBe(400);
    expect(validationErr.toPublicBody()).toEqual({
      code: "VALIDATION_ERROR",
      message: "Data tidak valid.",
      details: [{ field: "email", issue: "Format email tidak valid." }],
    });

    const unknownErr = toAppError(new Error("prisma P2002 unique constraint SQL secret"));
    expect(unknownErr.code).toBe("INTERNAL_ERROR");
    expect(unknownErr.statusCode).toBe(500);
    expect(unknownErr.toPublicBody()).toEqual({
      code: "INTERNAL_ERROR",
      message: "Terjadi kesalahan internal pada server.",
    });
  });

  it("enforces cross-tenant 404 NOT_FOUND anti-enumeration (ADR-002)", () => {
    const actor = makeActor();
    expect(() => assertWorkspaceOwnership(actor, actor.workspaceId)).not.toThrow();

    try {
      assertWorkspaceOwnership(actor, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
      expect.unreachable("Should reject foreign workspace");
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      const appErr = error as AppError;
      expect(appErr.code).toBe("NOT_FOUND");
      expect(appErr.statusCode).toBe(404);
    }
  });

  it("enforces owner role and workspace reset state guards", () => {
    const activeActor = makeActor();
    expect(() => assertOwnerRole(activeActor)).not.toThrow();
    expect(() => assertWorkspaceActiveForMutation(activeActor)).not.toThrow();

    expect(() =>
      assertWorkspaceActiveForMutation(makeActor({ resetState: "RESETTING" })),
    ).toThrowError(AppError);

    try {
      assertWorkspaceActiveForMutation(makeActor({ resetState: "RESET_FAILED" }));
      expect.unreachable("Should block RESET_FAILED");
    } catch (error) {
      expect((error as AppError).code).toBe("RESET_FAILED");
      expect((error as AppError).statusCode).toBe(503);
    }
  });

  it("rejects untrusted identity fields in loginRequestSchema via .strict()", () => {
    const valid = loginRequestSchema.safeParse({
      email: "  Owner@Example.Test ",
      password: "Password123!",
    });
    expect(valid.success).toBe(true);
    if (valid.success) {
      expect(normalizeEmail(valid.data.email)).toBe("owner@example.test");
    }

    const tampered = loginRequestSchema.safeParse({
      email: "owner@example.test",
      password: "Password123!",
      workspaceId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      role: "OWNER",
    });
    expect(tampered.success).toBe(false);
  });

  it("produces MeResponseDto matching API_CONTRACTS.md §7.1", () => {
    const grantedAt = new Date("2026-12-20T10:00:00.000Z");
    const actor = makeActor({
      geminiConsentAt: grantedAt,
      geminiConsentPolicyVersion: "2026-12",
    });

    expect(isGeminiConsentActive(actor)).toBe(true);
    expect(toMeResponseDto(actor, "csrf-token-sample")).toEqual({
      user: {
        id: actor.userId,
        email: actor.userEmail,
      },
      workspace: {
        id: actor.workspaceId,
        name: actor.workspaceName,
        isDemo: true,
        resetEpoch: 2,
        resetState: "ACTIVE",
      },
      membership: {
        role: "OWNER",
        geminiConsent: {
          granted: true,
          grantedAt: "2026-12-20T10:00:00.000Z",
          revokedAt: null,
          policyVersion: "2026-12",
        },
      },
      csrf: {
        token: "csrf-token-sample",
      },
    });
  });
});
