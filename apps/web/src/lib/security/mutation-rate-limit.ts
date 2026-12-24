import { AppError, type AgentRateLimiterPort } from "@carilaba/domain";

import { logSecurityEvent } from "./logger";

export type SensitiveMutationOperation =
  | "connection_fault_patch"
  | "connection_sync"
  | "product_cost_patch"
  | "consent_update"
  | "proposal_approve"
  | "proposal_reject"
  | "proposal_revise"
  | "execution_retry"
  | "execution_abandon";

export interface MutationRateLimitRule {
  readonly limit: number;
  readonly windowMs: number;
}

export const DEFAULT_MUTATION_RATE_LIMITS: Readonly<
  Record<SensitiveMutationOperation, MutationRateLimitRule>
> = Object.freeze({
  connection_fault_patch: { limit: 20, windowMs: 60_000 },
  connection_sync: { limit: 10, windowMs: 60_000 },
  product_cost_patch: { limit: 30, windowMs: 60_000 },
  consent_update: { limit: 15, windowMs: 60_000 },
  proposal_approve: { limit: 20, windowMs: 60_000 },
  proposal_reject: { limit: 30, windowMs: 60_000 },
  proposal_revise: { limit: 20, windowMs: 60_000 },
  execution_retry: { limit: 20, windowMs: 60_000 },
  execution_abandon: { limit: 20, windowMs: 60_000 },
});

export interface MutationRateLimiterOptions {
  readonly store: AgentRateLimiterPort;
  readonly now?: () => Date;
  readonly rules?: Partial<Record<SensitiveMutationOperation, MutationRateLimitRule>>;
}

/**
 * Persistent PostgreSQL fixed-window rate limiter for sensitive authenticated mutation routes (`CORE-15`).
 * Reuses the existing `rate_limits` table via `PrismaRateLimitRepository` (`AgentRateLimiterPort`)
 * with workspace-scoped keys and fail-closed `429 RATE_LIMITED` + `Retry-After` responses.
 */
export class MutationRateLimiter {
  private readonly store: AgentRateLimiterPort;
  private readonly now: () => Date;
  private readonly rules: Readonly<Record<SensitiveMutationOperation, MutationRateLimitRule>>;

  constructor(options: MutationRateLimiterOptions) {
    this.store = options.store;
    this.now = options.now ?? (() => new Date());
    this.rules = {
      ...DEFAULT_MUTATION_RATE_LIMITS,
      ...options.rules,
    };
  }

  public async enforce(
    workspaceId: string,
    operation: SensitiveMutationOperation,
    requestId: string,
  ): Promise<void> {
    const rule = this.rules[operation];
    const key = `mut:${operation}:ws:${workspaceId}`;
    const result = await this.store.consumeFixedWindow({
      key,
      limit: rule.limit,
      windowMs: rule.windowMs,
      now: this.now(),
    });

    if (!result.allowed) {
      logSecurityEvent({
        event: "mutation_rate_limited",
        level: "warn",
        requestId,
        workspaceId,
        errorCode: "RATE_LIMITED",
        metadata: {
          operation,
          count: result.count,
          limit: result.limit,
          retryAfterSeconds: result.retryAfterSeconds,
        },
      });

      throw new AppError({
        code: "RATE_LIMITED",
        message: "Terlalu banyak permintaan mutasi dalam waktu singkat. Coba lagi beberapa saat.",
        retryAfter: result.retryAfterSeconds,
      });
    }
  }
}
