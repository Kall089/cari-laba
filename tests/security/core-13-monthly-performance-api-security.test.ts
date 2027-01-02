import {
  AppError,
  monthlyPerformanceResponseDtoSchema,
  type ActorContext,
  type MonthlyPerformanceListing,
  type MonthlyPerformanceReadPort,
} from "@carilaba/domain";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { createMonthlyPerformanceGetHandler } from "@/app/api/summary/monthly/handler";
import type { AuthRequestDependencies } from "@/lib/auth/actor-resolver";
import { SESSION_COOKIE_NAME } from "@/lib/auth/session-cookie";
import { MonthlyPerformanceService } from "@/lib/performance/monthly-performance-service";
import { hashToken } from "@/lib/security/tokens";

const URL_MONTHLY = "http://localhost:3000/api/summary/monthly";
const WS_A = "11111111-1111-4111-8111-111111111111";
const WS_B = "22222222-2222-4222-8222-222222222222";
const CONNECTION = "44444444-4444-4444-8444-444444444444";
const PRODUCT = "55555555-5555-4555-8555-555555555555";
const TOKEN_A = "a".repeat(64);
const CSRF_RAW = "c".repeat(64);
const NOW = new Date("2027-01-02T03:00:00.000Z");

const ACTOR_A: ActorContext = {
  userId: "33333333-3333-4333-8333-333333333333",
  userEmail: "private.owner.a@example.com",
  workspaceId: WS_A,
  workspaceName: "Workspace A",
  isDemoWorkspace: true,
  resetEpoch: 1n,
  resetState: "ACTIVE",
  sessionId: "99999999-9999-4999-8999-999999999999",
  role: "OWNER",
  geminiConsentAt: null,
  geminiConsentRevokedAt: null,
  geminiConsentPolicyVersion: null,
};

const SOLD_LISTING: MonthlyPerformanceListing = {
  listing: {
    id: "66666666-6666-4666-8666-666666666666",
    workspaceId: WS_A,
    connectionId: CONNECTION,
    productId: PRODUCT,
    provider: "simulator-a",
    externalListingId: "EXT-1",
    externalVariantId: null,
    variantLabel: null,
    providerSku: null,
    title: null,
    price: 100_000n,
    currencyCode: "IDR",
    stockSnapshot: null,
    status: "ACTIVE",
    freshness: "FRESH",
    observedAt: null,
    requiresReconciliation: false,
  },
  latestCost: {
    id: "77777777-7777-4777-8777-777777777777",
    workspaceId: WS_A,
    productId: PRODUCT,
    version: 1,
    cogs: 65_000n,
    packaging: 6_000n,
    sellerDiscount: null,
    adsPerUnit: null,
    returnsPerUnit: null,
    otherFixedPerUnit: null,
    completeness: "COMPLETE",
    source: {},
    assumptions: {},
    currencyCode: "IDR",
    createdBy: ACTOR_A.userId,
    createdAt: NOW,
  },
  feeRate: "0.19",
  months: [{ periodStart: "2026-12-01", periodEnd: "2026-12-31", unitsScaled: 20_000n }],
};

function authFor(actor: ActorContext): AuthRequestDependencies {
  return {
    authService: {
      resolveSession: vi.fn(async (rawToken: string | null) => {
        if (rawToken !== TOKEN_A) {
          throw new AppError({ code: "UNAUTHENTICATED", message: "Sesi tidak valid." });
        }
        return {
          actor,
          csrfToken: CSRF_RAW,
          session: {
            id: actor.sessionId,
            workspaceId: actor.workspaceId,
            userId: actor.userId,
            tokenHash: hashToken(rawToken),
            csrfTokenHash: hashToken(CSRF_RAW),
            idleExpiresAt: new Date(NOW.getTime() + 7 * 86_400_000),
            expiresAt: new Date(NOW.getTime() + 30 * 86_400_000),
            revokedAt: null,
            lastSeenAt: NOW,
            createdAt: NOW,
          },
        };
      }),
      touchSessionIfDue: vi.fn().mockResolvedValue(undefined),
    } as unknown as AuthRequestDependencies["authService"],
    config: {
      sessionSecret: "test-session-secret-32-chars-minimum!!",
      allowedOrigins: ["http://localhost:3000"],
      secureCookie: false,
      trustedProxyHops: 0,
    },
  };
}

describe("GET /api/summary/monthly security & contract guardrails (FR-CORE-005)", () => {
  const load = vi.fn<MonthlyPerformanceReadPort["loadMonthlyPerformance"]>();

  function request(query = "", { actor = ACTOR_A, cookie = true } = {}) {
    const handler = createMonthlyPerformanceGetHandler(() => ({
      auth: authFor(actor),
      performanceService: new MonthlyPerformanceService({
        performanceRepo: { loadMonthlyPerformance: load },
        now: () => NOW,
      }),
    }));
    return handler(
      new Request(`${URL_MONTHLY}${query}`, {
        headers: cookie ? { cookie: `${SESSION_COOKIE_NAME}=${TOKEN_A}` } : {},
      }),
    );
  }

  beforeEach(() => {
    load.mockReset().mockResolvedValue([SOLD_LISTING]);
  });

  it("rejects requests without a session before reading any sales data", async () => {
    const response = await request("", { cookie: false });
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(load).not.toHaveBeenCalled();
  });

  it("rejects members who are not the owner", async () => {
    const response = await request("", {
      actor: { ...ACTOR_A, role: "VIEWER" as ActorContext["role"] },
    });
    expect(response.status).toBe(403);
    expect(load).not.toHaveBeenCalled();
  });

  it.each([
    ["a workspace sent by the client", `?workspaceId=${WS_B}`],
    ["an unknown parameter", "?months=24"],
    ["a connection that is not a UUID", "?connectionId=simulator-a"],
  ])("rejects %s with 400", async (_case, query) => {
    const response = await request(query);
    expect(response.status).toBe(400);
    expect(load).not.toHaveBeenCalled();
  });

  it("answers 404 for a store outside the workspace, without saying that it exists", async () => {
    load.mockResolvedValue(null);
    const response = await request(`?connectionId=${CONNECTION}`);
    expect(response.status).toBe(404);
    expect(await response.text()).toContain("NOT_FOUND");
  });

  it("reads the workspace of the session and returns labelled estimates only", async () => {
    const response = await request(`?connectionId=${CONNECTION}`);
    expect(load).toHaveBeenCalledWith(WS_A, {
      connectionId: CONNECTION,
      from: "2026-07-01",
      before: "2027-01-01",
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");

    const raw = await response.text();
    expect(raw).not.toContain(ACTOR_A.userEmail);
    const body = monthlyPerformanceResponseDtoSchema.parse(JSON.parse(raw));
    // P = 100.000, C = 71.000, r = 19%: 20 sold is 2.000.000 in sales and 200.000 left over.
    expect(body).toMatchObject({
      points: [{ month: "2026-12", salesValue: "2000000", contribution: "200000", margin: "0.1" }],
      includedListingCount: 1,
      excludedListingCount: 0,
      isEstimate: true,
    });
    expect(body.disclaimer).toContain("bukan uang yang sudah diterima");
  });
});
