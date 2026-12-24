import {
  AppError,
  type AgentRateLimitConsumeInput,
  type AgentRateLimitConsumeResult,
  type AgentRateLimiterPort,
} from "@carilaba/domain";
import { describe, expect, it } from "vitest";

import { MutationRateLimiter } from "./mutation-rate-limit";

class InMemoryFixedWindowRateLimiter implements AgentRateLimiterPort {
  private readonly buckets = new Map<string, { count: number; expiresAt: Date }>();

  public async consumeFixedWindow(
    input: AgentRateLimitConsumeInput,
  ): Promise<AgentRateLimitConsumeResult> {
    const windowStartMs = Math.floor(input.now.getTime() / input.windowMs) * input.windowMs;
    const expiresAt = new Date(windowStartMs + input.windowMs);
    const bucketKey = `${input.key}:${windowStartMs}`;
    const prev = this.buckets.get(bucketKey);
    const count = (prev?.count ?? 0) + 1;
    this.buckets.set(bucketKey, { count, expiresAt });

    const allowed = count <= input.limit;
    const retryAfterSeconds = allowed
      ? 0
      : Math.max(1, Math.ceil((expiresAt.getTime() - input.now.getTime()) / 1000));

    return {
      allowed,
      count,
      limit: input.limit,
      retryAfterSeconds,
      expiresAt,
    };
  }
}

describe("CORE-15 MutationRateLimiter", () => {
  it("enforces exact fixed-window limit per workspace and operation, isolating tenants and windows", async () => {
    let nowMs = Date.parse("2026-12-24T10:00:05.000Z");
    const limiter = new MutationRateLimiter({
      store: new InMemoryFixedWindowRateLimiter(),
      now: () => new Date(nowMs),
      rules: {
        proposal_approve: { limit: 2, windowMs: 60_000 },
        connection_sync: { limit: 1, windowMs: 60_000 },
      },
    });

    const wsA = "10000000-0000-4000-8000-000000000001";
    const wsB = "10000000-0000-4000-8000-000000000002";

    await limiter.enforce(wsA, "proposal_approve", "req-1");
    await limiter.enforce(wsA, "proposal_approve", "req-2");

    // 3rd request in same window for wsA is rejected with 429 RATE_LIMITED and Retry-After
    let caught: unknown;
    try {
      await limiter.enforce(wsA, "proposal_approve", "req-3");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AppError);
    expect((caught as AppError).code).toBe("RATE_LIMITED");
    expect((caught as AppError).statusCode).toBe(429);
    expect((caught as AppError).retryAfter).toBe(55);

    // Different operation on wsA is unaffected
    await expect(limiter.enforce(wsA, "connection_sync", "req-4")).resolves.toBeUndefined();

    // Different workspace wsB is unaffected
    await expect(limiter.enforce(wsB, "proposal_approve", "req-5")).resolves.toBeUndefined();

    // Advancing into the next 60s window allows wsA again
    nowMs = Date.parse("2026-12-24T10:01:00.000Z");
    await expect(limiter.enforce(wsA, "proposal_approve", "req-6")).resolves.toBeUndefined();
  });
});
