import { describe, expect, it } from "vitest";

import { GEMINI_CONSENT_POLICY_VERSION, PINNED_GEMINI_MODEL_ID } from "../agent/core-08-contracts";
import {
  PRIVACY_DISCLOSURE_CONTRACT,
  privacyDisclosureContractSchema,
  webLivenessResponseSchema,
  webReadinessResponseSchema,
} from "./health-contracts";
import {
  parseLogLevel,
  redactUnknownValue,
  scrubSensitiveText,
  shouldEmitLogLevel,
} from "./redaction";

describe("CORE-15 canonical redaction, LOG_LEVEL, health & privacy contracts", () => {
  it("scrubs Bearer tokens, Gemini AIza keys, cookies, URIs, scrypt hashes, query secrets, emails, and nested Error.cause", () => {
    const raw = [
      "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload",
      "key=AIzaSyD-1234567890abcdefghijklmnopqrs",
      "cookie: carilaba_session=opaque_token_xyz_123;",
      "x-goog-api-key: AIzaSyD-9999999999abcdefghijklmnopqrs",
      "postgresql://postgres:supersecret@db.neon.tech:5432/carilaba?sslmode=require",
      "rediss://default:redispass@redis.railway.internal:6379",
      "https://api.example.test/v1?api_key=leak123&token=tok456",
      "scrypt$16384$8$5$0011223344556677$aabbccdd",
      "owner.private@example.com",
    ].join(" | ");

    const scrubbed = scrubSensitiveText(raw, ["extra-secret-token"]);
    expect(scrubbed).not.toContain("secretpayload");
    expect(scrubbed).not.toContain("AIzaSyD");
    expect(scrubbed).not.toContain("opaque_token_xyz_123");
    expect(scrubbed).not.toContain("supersecret");
    expect(scrubbed).not.toContain("redispass");
    expect(scrubbed).not.toContain("leak123");
    expect(scrubbed).not.toContain("tok456");
    expect(scrubbed).not.toContain("0011223344556677");
    expect(scrubbed).not.toContain("owner.private@example.com");

    const nestedErr = new Error("outer error with Bearer tok-abc", {
      cause: new Error("inner postgresql://user:pass@host/db"),
    });
    const redactedObj = redactUnknownValue({
      err: nestedErr,
      apiKey: "should-be-redacted",
      safeField: "ok-value",
      count: 42n,
    }) as Record<string, unknown>;

    expect(redactedObj.apiKey).toBe("[REDACTED]");
    expect(redactedObj.safeField).toBe("ok-value");
    expect(redactedObj.count).toBe("42");
    expect(JSON.stringify(redactedObj)).not.toContain("tok-abc");
    expect(JSON.stringify(redactedObj)).not.toContain("user:pass");
    expect(JSON.stringify(redactedObj)).not.toContain("stack");
  });

  it("parses and compares LOG_LEVEL thresholds deterministically", () => {
    expect(parseLogLevel(undefined)).toBe("info");
    expect(parseLogLevel("invalid")).toBe("info");
    expect(parseLogLevel("WARN")).toBe("warn");
    expect(shouldEmitLogLevel("warn", "info")).toBe(false);
    expect(shouldEmitLogLevel("warn", "warn")).toBe(true);
    expect(shouldEmitLogLevel("warn", "error")).toBe(true);
    expect(shouldEmitLogLevel("debug", "debug")).toBe(true);
  });

  it("validates health schemas and privacy disclosure contract alignment", () => {
    expect(
      webLivenessResponseSchema.parse({
        status: "ok",
        service: "carilaba-web",
        timestamp: "2026-12-24T15:00:00.000Z",
      }).status,
    ).toBe("ok");

    expect(
      webReadinessResponseSchema.parse({
        status: "ok",
        service: "carilaba-web",
        timestamp: "2026-12-24T15:00:00.000Z",
        checks: {
          database: { status: "ok", latencyMs: 5 },
          redis: { status: "ok", latencyMs: 3 },
          simulatorA: { status: "ok", latencyMs: 12 },
          simulatorB: { status: "ok", latencyMs: 11 },
          realWriteGuard: { status: "ok", latencyMs: 0 },
          geminiConfig: {
            status: "unconfigured_fixed_only",
            modelId: PINNED_GEMINI_MODEL_ID,
            affectsReadiness: false,
          },
        },
      }).checks.geminiConfig.affectsReadiness,
    ).toBe(false);

    const parsedDisclosure = privacyDisclosureContractSchema.parse(PRIVACY_DISCLOSURE_CONTRACT);
    expect(parsedDisclosure.policyVersion).toBe(GEMINI_CONSENT_POLICY_VERSION);
    expect(parsedDisclosure.pinnedModelId).toBe(PINNED_GEMINI_MODEL_ID);
    expect(parsedDisclosure.retentionGovernanceStatus).toBe("OPEN_PENDING_LEGAL_REVIEW");
  });
});
