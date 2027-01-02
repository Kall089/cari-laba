import { randomUUID } from "node:crypto";

import { after } from "next/server";
import type { AgentRunScheduler } from "@carilaba/domain";

import { logSecurityEvent } from "@/lib/security/logger";

/**
 * Post-`202` async execution scheduler backed by Next.js `after()` (`ADR-008`, `DG-CORE-07-E`).
 *
 * IMPORTANT OPERATIONAL QUALIFICATION:
 * - `next/server` `after()` is a **best-effort, non-durable** post-response execution mechanism
 *   appropriate ONLY for short, deterministic CORE-07 `FIXED` workflow runs (<= 30s budget).
 * - It MUST NOT be represented as a durable queue or crash-proof worker; crashes mid-run are
 *   recovered via PostgreSQL stale-run reaping (`>60s -> FAILED`), and durable async execution
 *   replaces this adapter behind `AgentRunScheduler` in CORE-11.
 */
export class NextAfterAgentRunScheduler implements AgentRunScheduler {
  public schedule(task: () => Promise<void>): void {
    after(async () => {
      try {
        await task();
      } catch (error) {
        logSecurityEvent({
          event: "agent_after_task_failed",
          level: "error",
          requestId: randomUUID(),
          errorCode: "INTERNAL_ERROR",
          metadata: {
            error: error instanceof Error ? error : "unknown_after_task_failure",
          },
        });
      }
    });
  }
}

/**
 * Deterministic injectable scheduler for unit/security/integration tests.
 * Allows tests to assert `202 Accepted` + `status: "QUEUED"` before draining execution cleanly
 * without `setTimeout` race conditions.
 */
export class DeferredAgentRunScheduler implements AgentRunScheduler {
  private readonly pendingTasks: Array<() => Promise<void>> = [];

  public schedule(task: () => Promise<void>): void {
    this.pendingTasks.push(task);
  }

  public get pendingCount(): number {
    return this.pendingTasks.length;
  }

  public async drain(): Promise<void> {
    while (this.pendingTasks.length > 0) {
      const next = this.pendingTasks.shift();
      if (next) {
        await next();
      }
    }
  }
}
