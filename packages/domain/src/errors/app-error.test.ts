import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  AppError,
  ERROR_CATEGORY_MAP,
  ERROR_RETRY_DISPOSITION_MAP,
  ERROR_STATUS_MAP,
  fromZodError,
  isAppError,
  MAX_PUBLIC_VALIDATION_DETAILS,
  toAppError,
  type ErrorCode,
} from "./app-error";

const ALL_ERROR_CODES: readonly ErrorCode[] = [
  "VALIDATION_ERROR",
  "UNAUTHENTICATED",
  "FORBIDDEN",
  "CONSENT_REQUIRED",
  "NOT_FOUND",
  "VERSION_CONFLICT",
  "LISTING_BUSY",
  "STALE_PRICE",
  "RESET_BUSY",
  "RESET_EPOCH_MISMATCH",
  "IDEMPOTENCY_CONFLICT",
  "EXPIRED",
  "PRICE_BOUND",
  "PRICE_OUT_OF_RANGE",
  "COST_INCOMPLETE",
  "COST_INVALID",
  "STALE_DATA",
  "RETRY_NOT_ALLOWED",
  "CAPABILITY_UNAVAILABLE",
  "RATE_LIMITED",
  "BUDGET_LIMIT",
  "INTERNAL_ERROR",
  "PROVIDER_UNAVAILABLE",
  "PROVIDER_TIMEOUT",
  "MODEL_UNAVAILABLE",
  "EXECUTION_UNKNOWN",
  "RESET_FAILED",
];

describe("AppError canonical registry and public serialization", () => {
  it("maps every ErrorCode to HTTP status, category, and retry disposition", () => {
    expect(Object.keys(ERROR_STATUS_MAP).sort()).toEqual([...ALL_ERROR_CODES].sort());
    expect(Object.keys(ERROR_CATEGORY_MAP).sort()).toEqual([...ALL_ERROR_CODES].sort());
    expect(Object.keys(ERROR_RETRY_DISPOSITION_MAP).sort()).toEqual([...ALL_ERROR_CODES].sort());

    // Ambiguous external outcome MUST require reconciliation first — never blind retry.
    expect(ERROR_RETRY_DISPOSITION_MAP.EXECUTION_UNKNOWN).toBe("RECONCILE_FIRST");
    expect(ERROR_RETRY_DISPOSITION_MAP.PROVIDER_TIMEOUT).toBe("RECONCILE_FIRST");

    // ADR-006 / ERROR_HANDLING.md §4.2 exact HTTP statuses for newly completed codes
    expect(ERROR_STATUS_MAP.CONSENT_REQUIRED).toBe(403);
    expect(ERROR_STATUS_MAP.IDEMPOTENCY_CONFLICT).toBe(409);
    expect(ERROR_STATUS_MAP.PRICE_OUT_OF_RANGE).toBe(422);
    expect(ERROR_STATUS_MAP.STALE_DATA).toBe(422);
    expect(ERROR_STATUS_MAP.PROVIDER_UNAVAILABLE).toBe(503);
    expect(ERROR_STATUS_MAP.PROVIDER_TIMEOUT).toBe(503);
    expect(ERROR_STATUS_MAP.EXECUTION_UNKNOWN).toBe(503);
  });

  it("serializes safe public body without leaking cause, stack, or non-validation details", () => {
    const secretCause = new Error("postgres://user:supersecret@db/prod relation foo failed");
    const err = new AppError({
      code: "RATE_LIMITED",
      message: "Terlalu banyak permintaan.",
      retryAfter: 12.1,
      details: [{ field: "internal", issue: "should_not_appear" }],
      cause: secretCause,
    });

    const pub = err.toPublicBody();
    expect(pub).toEqual({
      code: "RATE_LIMITED",
      message: "Terlalu banyak permintaan.",
      retryAfter: 13,
    });
    expect(JSON.stringify(pub)).not.toContain("supersecret");
    expect(JSON.stringify(pub)).not.toContain("should_not_appear");
    expect("cause" in pub).toBe(false);
    expect("stack" in pub).toBe(false);
  });

  it("converts ZodError into sanitized 400 VALIDATION_ERROR without echoing raw secret values", () => {
    const schema = z
      .object({
        password: z.string().min(12),
        price: z.string().regex(/^[1-9]\d*$/),
      })
      .strict();

    const parsed = schema.safeParse({
      password: "MyLeakableSecretPassword",
      price: "10.5",
      unexpectedSecret: "Bearer sk-live-secret-token-12345",
    });
    expect(parsed.success).toBe(false);
    if (parsed.success) {
      return;
    }

    const appErr = fromZodError(parsed.error);
    expect(appErr.statusCode).toBe(400);
    expect(appErr.code).toBe("VALIDATION_ERROR");

    const serialized = JSON.stringify(appErr.toPublicBody());
    expect(serialized).not.toContain("MyLeakableSecretPassword");
    expect(serialized).not.toContain("sk-live-secret-token-12345");
    expect(appErr.toPublicBody().details?.length).toBeGreaterThan(0);
  });

  it("caps public validation details to MAX_PUBLIC_VALIDATION_DETAILS and wraps unknown errors safely", () => {
    const manyDetails = Array.from({ length: 35 }, (_, i) => ({
      field: `field_${i}`,
      issue: "invalid_type",
    }));

    const validationErr = new AppError({
      code: "VALIDATION_ERROR",
      message: "Data tidak valid.",
      details: manyDetails,
    });
    expect(validationErr.toPublicBody().details).toHaveLength(MAX_PUBLIC_VALIDATION_DETAILS);

    const wrapped = toAppError(new Error("ECONNREFUSED 127.0.0.1:5432"));
    expect(isAppError(wrapped)).toBe(true);
    expect(wrapped.statusCode).toBe(500);
    expect(wrapped.code).toBe("INTERNAL_ERROR");
    expect(JSON.stringify(wrapped.toPublicBody())).not.toContain("ECONNREFUSED");
    expect(toAppError(validationErr)).toBe(validationErr);
  });
});
