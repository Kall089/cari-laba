import fs from "node:fs";
import path from "node:path";

import { MVP_GEMINI_FUNCTION_DECLARATIONS, MVP_TOOL_NAMES } from "@carilaba/agent";
import {
  AppError,
  demoResetOutboxPayloadSchema,
  GEMINI_CONSENT_POLICY_VERSION,
  PINNED_GEMINI_MODEL_ID,
  priceExecutionOutboxPayloadSchema,
  PRIVACY_DISCLOSURE_CONTRACT,
  privacyDisclosureContractSchema,
  proposePriceChangeToolInputSchema,
} from "@carilaba/domain";
import { assertRealMarketplaceWriteDisabled, redactSensitiveText } from "@carilaba/integrations";
import { describe, expect, it } from "vitest";
import { z } from "zod";

import { resolveAuthRuntimeConfig } from "@/lib/auth/config";
import { HealthService } from "@/lib/health/health-service";
import { jsonError, parseStrictJsonBody } from "@/lib/security/http";
import { serializeSecurityLog, setSecurityLogObserver } from "@/lib/security/logger";

import {
  assertBearerServiceAuth,
  assertSimulatorRealWriteDisabled,
  serializeSimulatorLog,
  SimulatorHttpError,
} from "../../apps/simulator/src/index";
import nextConfig from "../../apps/web/next.config";
import { loadWorkerConfig } from "../../apps/worker/src/config";
import { serializeWorkerLog } from "../../apps/worker/src/logger";

const REPO_ROOT = path.resolve(process.cwd());

function walkFiles(dir: string, predicate: (filePath: string) => boolean): string[] {
  if (!fs.existsSync(dir)) {
    return [];
  }
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === "node_modules" ||
      entry.name === ".next" ||
      entry.name === ".git" ||
      entry.name === "dist"
    ) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, predicate));
    } else if (predicate(full)) {
      results.push(full);
    }
  }
  return results;
}

describe("CORE-15 End-to-End Security Hardening Audit (EV-02 / EV-12)", () => {
  it("audits complete 25-route API matrix for auth, CSRF, rate limiting, and security headers", () => {
    const apiRoot = path.join(REPO_ROOT, "apps", "web", "src", "app", "api");
    const routeFiles = walkFiles(apiRoot, (p) => path.basename(p) === "route.ts")
      .map((p) => path.relative(apiRoot, p).replace(/\\/g, "/"))
      .sort();

    const expectedRoutes = [
      "activity/route.ts",
      "agent/conversations/[id]/route.ts",
      "agent/conversations/route.ts",
      "agent/runs/[id]/events/route.ts",
      "agent/runs/route.ts",
      "auth/login/route.ts",
      "auth/logout/route.ts",
      "connections/[id]/route.ts",
      "connections/[id]/sync/route.ts",
      "connections/route.ts",
      "consent/route.ts",
      "demo/reset/[resetId]/route.ts",
      "demo/reset/route.ts",
      "executions/[id]/abandon/route.ts",
      "executions/[id]/retry/route.ts",
      "health/ready/route.ts",
      "health/route.ts",
      "me/route.ts",
      "products/[id]/cost/route.ts",
      "products/route.ts",
      "proposals/[id]/approve/route.ts",
      "proposals/[id]/reject/route.ts",
      "proposals/[id]/revise/route.ts",
      "proposals/[id]/route.ts",
      "proposals/route.ts",
      "summary/monthly/route.ts",
      "summary/route.ts",
    ];

    expect(routeFiles).toEqual(expectedRoutes);

    const publicRoutes = new Set([
      "auth/login/route.ts",
      "health/route.ts",
      "health/ready/route.ts",
    ]);
    const sensitiveMutationHandlersWithRateLimiter = [
      "connections/[id]/handler.ts",
      "connections/[id]/sync/handler.ts",
      "products/[id]/cost/handler.ts",
      "consent/handler.ts",
      "proposals/[id]/approve/handler.ts",
      "proposals/[id]/reject/handler.ts",
      "proposals/[id]/revise/handler.ts",
      "executions/[id]/retry/handler.ts",
      "executions/[id]/abandon/handler.ts",
    ];

    for (const relRoute of routeFiles) {
      const routeContent = fs.readFileSync(path.join(apiRoot, relRoute), "utf8");
      const handlerPath = path.join(apiRoot, path.dirname(relRoute), "handler.ts");
      expect(fs.existsSync(handlerPath)).toBe(true);
      const handlerContent = fs.readFileSync(handlerPath, "utf8");

      // Every handler uses jsonSuccess + jsonError (guarantees Cache-Control: no-store, X-Request-Id, X-Content-Type-Options: nosniff)
      expect(handlerContent).toContain("jsonSuccess");
      expect(handlerContent).toContain("jsonError");

      if (!publicRoutes.has(relRoute)) {
        expect(handlerContent).toContain("requireAuthenticatedRequest");
      }

      const exportsMutation =
        /\bexport\s+(?:const|async\s+function)\s+(POST|PATCH|PUT|DELETE)\b/.test(routeContent);
      if (exportsMutation && relRoute !== "auth/login/route.ts") {
        expect(handlerContent).toContain("requireCsrf: true");
      }
      if (relRoute === "auth/login/route.ts") {
        expect(handlerContent).toContain("validateOriginHeader");
      }
    }

    for (const relHandler of sensitiveMutationHandlersWithRateLimiter) {
      const content = fs.readFileSync(path.join(apiRoot, relHandler), "utf8");
      expect(content).toContain("mutationRateLimiter?.enforce");
    }
  });

  it("redacts canary secrets, URIs, cookies, API keys, hashes, emails, and nested Error.cause across all 4 runtimes", () => {
    const canaries = [
      "AIzaSyD4CORE15CanarySecretKey0123456789abc",
      "Bearer core15-super-secret-bearer-token-999",
      "carilaba_session=sess_canary_secret_value_0123456789",
      "postgresql://postgres:PgCanarySecret!2026@db.internal:5432/carilaba",
      "rediss://default:RedisCanarySecret!2026@redis.internal:6379",
      "scrypt$16384$8$5$deadbeef$cafebabe1234567890",
      "owner.canary@demo.carilaba.local",
    ];

    const rootCause = new Error(`DB failed: ${canaries[3]} for ${canaries[6]}`);
    const wrappedErr = new Error(`Upstream failed with ${canaries[0]} and ${canaries[1]}`, {
      cause: rootCause,
    });

    const webLine = serializeSecurityLog({
      event: "canary_redaction_test",
      requestId: "req-redaction-1",
      metadata: {
        error: wrappedErr,
        cookie: canaries[2],
        redisUrl: canaries[4],
        passwordHash: canaries[5],
        email: canaries[6],
        authorization: canaries[1],
        apiKey: canaries[0],
      },
    });

    const workerLine = serializeWorkerLog({
      event: "canary_redaction_test",
      correlationId: "corr-redaction-1",
      message: canaries.join(" | "),
      metadata: {
        error: wrappedErr,
        redisUrl: canaries[4],
        passwordHash: canaries[5],
        email: canaries[6],
      },
    });

    const simLine = serializeSimulatorLog({
      level: "warn",
      event: "canary_redaction_test",
      correlationId: "corr-redaction-1",
      metadata: {
        error: wrappedErr,
        detail: canaries.join(" | "),
      },
    });

    const integrationsText = redactSensitiveText(canaries.join(" | "));

    for (const output of [webLine, workerLine, simLine, integrationsText]) {
      for (const secret of canaries) {
        expect(output).not.toContain(secret);
      }
      expect(output).not.toContain("PgCanarySecret!2026");
      expect(output).not.toContain("RedisCanarySecret!2026");
      expect(output).not.toContain("sess_canary_secret_value_0123456789");
      expect(output).not.toContain("cafebabe1234567890");
    }
  });

  it("emits security headers on jsonError/jsonSuccess, scrubs validation messages, and logs 401/403 telemetry", async () => {
    const observedEvents: string[] = [];
    setSecurityLogObserver((line) => {
      observedEvents.push(line);
    });

    try {
      const deniedRes = jsonError(
        new AppError({ code: "FORBIDDEN", message: "Akses ditolak." }),
        "req-authz-403",
      );
      expect(deniedRes.status).toBe(403);
      expect(deniedRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(deniedRes.headers.get("cache-control")).toBe("no-store");
      expect(deniedRes.headers.get("x-request-id")).toBe("req-authz-403");
      expect(observedEvents.some((line) => line.includes('"event":"http_authz_denied"'))).toBe(
        true,
      );

      // parseStrictJsonBody scrubs sensitive values even if a custom Zod message mentions them
      const strictSchema = z
        .object({
          token: z.string().refine(() => false, {
            message: "Invalid Bearer super-secret-value-xyz",
          }),
        })
        .strict();

      let caught: unknown;
      try {
        await parseStrictJsonBody(
          new Request("http://localhost:3000/api/test", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ token: "x" }),
          }),
          strictSchema,
        );
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(AppError);
      const publicBody = JSON.stringify((caught as AppError).toPublicBody());
      expect(publicBody).not.toContain("super-secret-value-xyz");
    } finally {
      setSecurityLogObserver(null);
    }
  });

  it("enforces Next.js HTTP security headers, disables X-Powered-By, and verifies static secret & client-bundle hygiene", async () => {
    expect(nextConfig.poweredByHeader).toBe(false);
    expect(typeof nextConfig.headers).toBe("function");
    const headerRules = await nextConfig.headers!();
    const globalRule = headerRules.find((r) => r.source === "/(.*)");
    expect(globalRule).toBeDefined();

    const headerMap = new Map(globalRule!.headers.map((h) => [h.key.toLowerCase(), h.value]));
    expect(headerMap.get("x-content-type-options")).toBe("nosniff");
    expect(headerMap.get("x-frame-options")).toBe("DENY");
    expect(headerMap.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect(headerMap.get("permissions-policy")).toContain("camera=()");
    const csp = headerMap.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'self'");
    expect(csp).toContain("form-action 'self'");

    // Static secret scan across source code & infra files (excluding test files)
    const scanDirs = ["apps", "packages", "scripts", "infra"].map((d) => path.join(REPO_ROOT, d));
    const sourceFiles = [
      path.join(REPO_ROOT, ".env.example"),
      ...scanDirs.flatMap((dir) =>
        walkFiles(
          dir,
          (filePath) =>
            /\.(ts|tsx|js|mjs|json|yml|yaml)$/.test(filePath) &&
            !filePath.endsWith(".test.ts") &&
            !filePath.endsWith(".test.tsx"),
        ),
      ),
    ];

    const secretPatterns = [
      /\bAIza[0-9A-Za-z_-]{35}\b/,
      /\bsk_live_[0-9A-Za-z]{20,}\b/,
      /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
      /\bghp_[0-9A-Za-z]{30,}\b/,
      /\bNEXT_PUBLIC_[A-Z0-9_]*(?:SECRET|TOKEN|KEY|PASSWORD|DATABASE_URL|REDIS_URL)\b/,
    ];

    for (const filePath of sourceFiles) {
      const content = fs.readFileSync(filePath, "utf8");
      for (const pattern of secretPatterns) {
        expect(pattern.test(content), `Forbidden secret/env pattern in ${filePath}`).toBe(false);
      }

      // Client-bundle boundary: no "use client" module may import server-only DB/crypto/auth internals
      if (
        filePath.includes(`${path.sep}apps${path.sep}web${path.sep}src${path.sep}`) &&
        /^\s*["']use client["']/.test(content)
      ) {
        expect(content).not.toMatch(/@carilaba\/db|@prisma\/client|node:crypto|security\/password/);
      }
    }
  });

  it("enforces queue payload hygiene, simulator Bearer auth, and global REAL_WRITE_ENABLED=false fail-closed", async () => {
    const validUuid = "10000000-0000-4000-8000-000000000001";

    // Queue payloads strictly reject prices, secrets, tokens, or PII
    expect(
      priceExecutionOutboxPayloadSchema.safeParse({
        eventId: validUuid,
        executionId: validUuid,
        targetPrice: "120000",
      }).success,
    ).toBe(false);

    expect(
      priceExecutionOutboxPayloadSchema.safeParse({
        eventId: validUuid,
        executionId: validUuid,
        serviceToken: "secret",
      }).success,
    ).toBe(false);

    expect(
      demoResetOutboxPayloadSchema.safeParse({
        eventId: validUuid,
        demoResetId: validUuid,
        sessionToken: "secret",
      }).success,
    ).toBe(false);

    // Simulator admin/internal endpoints enforce Bearer service token authentication
    expect(() => assertBearerServiceAuth({}, "expected-token-123")).toThrow(SimulatorHttpError);
    expect(() =>
      assertBearerServiceAuth({ authorization: "Basic abc" }, "expected-token-123"),
    ).toThrow(SimulatorHttpError);
    expect(() =>
      assertBearerServiceAuth({ authorization: "Bearer wrong-token" }, "expected-token-123"),
    ).toThrow(SimulatorHttpError);
    expect(() =>
      assertBearerServiceAuth({ authorization: "Bearer expected-token-123" }, "expected-token-123"),
    ).not.toThrow();

    // Global REAL_WRITE_ENABLED fail-closed allowlist rejects true, 1, yes, on, enabled
    for (const unsafeVal of ["true", "1", "yes", "on", "enabled"]) {
      expect(() => assertRealMarketplaceWriteDisabled({ REAL_WRITE_ENABLED: unsafeVal })).toThrow();
    }
    expect(() => assertRealMarketplaceWriteDisabled({ REAL_WRITE_ENABLED: "false" })).not.toThrow();
    expect(() => assertRealMarketplaceWriteDisabled({ REAL_WRITE_ENABLED: "0" })).not.toThrow();
    expect(() => assertRealMarketplaceWriteDisabled({})).not.toThrow();
    expect(() =>
      resolveAuthRuntimeConfig({ NODE_ENV: "development", REAL_WRITE_ENABLED: "true" }),
    ).toThrow();
    expect(() =>
      loadWorkerConfig({ NODE_ENV: "development", REAL_WRITE_ENABLED: "true" }),
    ).toThrow();

    // ADR-001 vercel.json monorepo outputDirectory & Singapore region check
    const vercelJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "vercel.json"), "utf8")) as {
      regions?: string[];
      outputDirectory?: string;
    };
    expect(vercelJson.regions).toEqual(["sin1"]);
    expect(vercelJson.outputDirectory).toBe("apps/web/.next");

    const readiness = await new HealthService({
      pingDatabase: async () => true,
      pingRedis: async () => ({ ok: true, latencyMs: 1 }),
      checkSimulatorHealth: async () => ({ ok: true, latencyMs: 1 }),
      env: { NODE_ENV: "test", REAL_WRITE_ENABLED: "true" },
    }).getReadiness();
    expect(readiness.httpStatus).toBe(503);
    expect(readiness.body.checks.realWriteGuard.status).toBe("error");
  });

  it("enforces 8-tool static allowlist (zero write/approval tools), stored recommendationIds, and privacy disclosure contract", () => {
    const expectedEightTools = [
      "get_products",
      "get_sales_summary",
      "get_cost_config",
      "calculate_margins",
      "recommend_price",
      "propose_price_change",
      "get_proposal_status",
      "get_activity",
    ];

    expect([...MVP_TOOL_NAMES]).toEqual(expectedEightTools);
    expect(MVP_GEMINI_FUNCTION_DECLARATIONS.map((d) => d.name)).toEqual(expectedEightTools);

    for (const toolName of MVP_TOOL_NAMES) {
      expect(toolName).not.toMatch(/update_price|approve|reject|revise|reset|sql|secret|delete/i);
    }

    // propose_price_change strictly requires recommendationIds and rejects free-form prices or workspaceId
    expect(
      proposePriceChangeToolInputSchema.safeParse({
        recommendationIds: ["10000000-0000-4000-8000-000000000001"],
        targetPrice: 120000,
      }).success,
    ).toBe(false);

    expect(
      proposePriceChangeToolInputSchema.safeParse({
        recommendationIds: ["10000000-0000-4000-8000-000000000001"],
        workspaceId: "10000000-0000-4000-8000-000000000002",
      }).success,
    ).toBe(false);

    // Privacy disclosure baseline contract matches ADR-009 & SECURITY_PRIVACY.md §8.2 / §12.5
    const parsedPrivacy = privacyDisclosureContractSchema.parse(PRIVACY_DISCLOSURE_CONTRACT);
    expect(parsedPrivacy.policyVersion).toBe(GEMINI_CONSENT_POLICY_VERSION);
    expect(parsedPrivacy.pinnedModelId).toBe(PINNED_GEMINI_MODEL_ID);
    expect(parsedPrivacy.consentRequiredBeforeOutboundCall).toBe(true);
    expect(parsedPrivacy.fixedModeWorksWithoutAi).toBe(true);
    expect(parsedPrivacy.syntheticDemoOnlyInMvp).toBe(true);
    expect(parsedPrivacy.retentionGovernanceStatus).toBe("OPEN_PENDING_LEGAL_REVIEW");
  });

  it("preserves numeric token metrics while redacting string tokens/JWT/CSRF, enforces simulator REAL_WRITE guard, and propagates X-Correlation-Id (PHF-OBS-01..08)", async () => {
    // PHF-OBS-01: numeric token counts preserved; string secret tokens & JWT & inline x-csrf-token scrubbed
    const fakeJwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123";
    const line = serializeSecurityLog({
      event: "agent_usage_metric_check",
      requestId: "req-metric-1",
      metadata: {
        inputTokens: 1240,
        outputTokens: 320,
        totalTokens: 1560,
        token: "secret-string-token-value",
        sessionToken: "secret-session-value",
        notes: `header x-csrf-token=csrf_secret_abc and jwt ${fakeJwt}`,
      },
    });
    const parsed = JSON.parse(line) as { metadata: Record<string, unknown> };
    expect(parsed.metadata.inputTokens).toBe(1240);
    expect(parsed.metadata.outputTokens).toBe(320);
    expect(parsed.metadata.totalTokens).toBe(1560);
    expect(parsed.metadata.token).toBe("[REDACTED]");
    expect(parsed.metadata.sessionToken).toBe("[REDACTED]");
    expect(line).not.toContain("secret-string-token-value");
    expect(line).not.toContain("csrf_secret_abc");
    expect(line).not.toContain("eyJzdWIiOiIxMjM0NTY3ODkwIn0");

    // PHF-OBS-06: Simulator REAL_WRITE_ENABLED=false fail-closed
    expect(() => assertSimulatorRealWriteDisabled({ REAL_WRITE_ENABLED: "true" })).toThrow();
    expect(() => assertSimulatorRealWriteDisabled({ REAL_WRITE_ENABLED: "false" })).not.toThrow();

    // PHF-OBS-04: HealthService measures database latency and prefers MODEL_ID over GEMINI_MODEL_ID
    const ready = await new HealthService({
      pingDatabase: async () => true,
      pingRedis: async () => ({ ok: true, latencyMs: 2 }),
      checkSimulatorHealth: async () => ({ ok: true, latencyMs: 3 }),
      env: {
        NODE_ENV: "test",
        REAL_WRITE_ENABLED: "false",
        MODEL_ID: "gemini-3.1-flash-lite",
        GEMINI_MODEL_ID: "legacy-ignored-model",
      },
    }).getReadiness();
    expect(ready.httpStatus).toBe(200);
    expect(typeof ready.body.checks.database.latencyMs).toBe("number");
    expect(ready.body.checks.database.latencyMs).toBeGreaterThanOrEqual(0);
    expect(ready.body.checks.geminiConfig.modelId).toBe("gemini-3.1-flash-lite");

    // PHF-OBS-05 / PHF-OBS-08: jsonError emits both X-Request-Id and X-Correlation-Id
    const res = jsonError(new Error("Synthetic unhandled failure"), "req-corr-555");
    expect(res.status).toBe(500);
    expect(res.headers.get("x-request-id")).toBe("req-corr-555");
    expect(res.headers.get("x-correlation-id")).toBe("req-corr-555");
  });
});
