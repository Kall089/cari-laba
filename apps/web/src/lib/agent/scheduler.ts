import { after } from "next/server";
import type { AgentRunScheduler } from "@carilaba/domain";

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
      await task();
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
