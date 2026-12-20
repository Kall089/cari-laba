import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { PrismaClient } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

import { seedDemoAuthWorkspaces } from "../seeds/demo-auth";
import { LOGIN_RATE_LIMIT_TX_OPTIONS, PrismaAuthRepository } from "./auth-repository";

const packageRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");

describe("CORE-01 Prisma migration & PrismaAuthRepository contracts", () => {
  it("migration SQL enforces CORE-01 tables, composite FKs, ON DELETE RESTRICT, and check constraints", () => {
    const migrationSql = readFileSync(
      resolve(packageRoot, "prisma/migrations/20261220000000_core_01_auth_workspace/migration.sql"),
      "utf8",
    );

    expect(migrationSql).toContain('CREATE TABLE "users"');
    expect(migrationSql).toContain('CREATE TABLE "workspaces"');
    expect(migrationSql).toContain('CREATE TABLE "workspace_members"');
    expect(migrationSql).toContain('CREATE TABLE "sessions"');
    expect(migrationSql).toContain('CREATE TABLE "login_rate_limits"');

    // Must never use ON DELETE CASCADE on auth/tenant tables (DATABASE_SCHEMA.md §3.9).
    expect(migrationSql).not.toMatch(/ON DELETE CASCADE/i);
    expect(migrationSql).toContain("ON DELETE RESTRICT");

    // Composite tenant-scoped FK & unique index (ADR-002 & ADR-006).
    expect(migrationSql).toContain('FOREIGN KEY ("workspace_id", "user_id")');
    expect(migrationSql).toContain('REFERENCES "workspace_members"("workspace_id", "user_id")');
    expect(migrationSql).toContain(
      'CREATE UNIQUE INDEX "uq_sessions_workspace_id_id" ON "sessions"("workspace_id", "id")',
    );

    // Key domain check constraints.
    expect(migrationSql).toContain('CHECK ("reset_epoch" >= 0)');
    expect(migrationSql).toContain('CHECK ("idle_expires_at" <= "expires_at")');
    expect(migrationSql).toContain('CHECK ("failed_count" >= 0)');
  });

  it("PrismaAuthRepository enforces workspaceId scoping on workspace lookups and session mutations", async () => {
    const findFirst = vi.fn().mockResolvedValue(null);
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });

    const mockPrisma = {
      workspace: { findFirst },
      session: { updateMany },
    } as unknown as PrismaClient;

    const repo = new PrismaAuthRepository(mockPrisma);

    // Cross-tenant workspace lookup is short-circuited to null without querying foreign workspace.
    const crossTenantResult = await repo.findWorkspaceForActor(
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    );
    expect(crossTenantResult).toBeNull();
    expect(findFirst).not.toHaveBeenCalled();

    // Session revocation MUST include workspaceId predicate.
    const revokedAt = new Date("2026-12-20T10:00:00.000Z");
    await repo.revokeSession(
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      "99999999-9999-4999-8999-999999999999",
      revokedAt,
    );
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        workspaceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        id: "99999999-9999-4999-8999-999999999999",
        revokedAt: null,
      },
      data: { revokedAt },
    });

    // Sliding idle expiry update MUST include workspaceId predicate.
    const lastSeenAt = new Date("2026-12-20T10:10:00.000Z");
    const idleExpiresAt = new Date("2026-12-27T10:10:00.000Z");
    await repo.touchSessionIdleExpiry(
      "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      "99999999-9999-4999-8999-999999999999",
      lastSeenAt,
      idleExpiresAt,
    );
    expect(updateMany).toHaveBeenLastCalledWith({
      where: {
        workspaceId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        id: "99999999-9999-4999-8999-999999999999",
        revokedAt: null,
      },
      data: { lastSeenAt, idleExpiresAt },
    });
  });

  it("excludes passwordHash in findSessionWithActorByTokenHash and revokes prior sessions by tokenHash", async () => {
    const findUnique = vi.fn().mockResolvedValue(null);
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });

    const mockPrisma = {
      session: { findUnique, updateMany },
    } as unknown as PrismaClient;

    const repo = new PrismaAuthRepository(mockPrisma);
    await repo.findSessionWithActorByTokenHash("a".repeat(64));

    const queryArg = findUnique.mock.calls[0]?.[0] as {
      select?: { membership?: { select?: { user?: { select?: Record<string, boolean> } } } };
    };
    expect(queryArg?.select?.membership?.select?.user?.select).toBeDefined();
    expect(queryArg?.select?.membership?.select?.user?.select?.passwordHash).toBeUndefined();

    const revokedAt = new Date("2026-12-20T12:00:00.000Z");
    await repo.revokeSessionByTokenHash("b".repeat(64), revokedAt);
    expect(updateMany).toHaveBeenCalledWith({
      where: {
        tokenHash: "b".repeat(64),
        revokedAt: null,
      },
      data: { revokedAt },
    });
  });

  it("passes explicit burst-resilient maxWait/timeout options to prisma.$transaction on consumeLoginRateLimitBuckets", async () => {
    const now = new Date("2026-12-20T12:00:00.000Z");
    const txStub = {
      $queryRaw: vi.fn().mockResolvedValue([
        {
          rate_key: "email_ip:test",
          failed_count: 0,
          window_started_at: now,
          locked_until: null,
        },
      ]),
      $executeRaw: vi.fn().mockResolvedValue(1),
    };
    const transaction = vi.fn(
      async (fn: (tx: typeof txStub) => Promise<unknown>, _options?: unknown) => fn(txStub),
    );
    const mockPrisma = {
      $transaction: transaction,
    } as unknown as PrismaClient;

    const repo = new PrismaAuthRepository(mockPrisma);
    const result = await repo.consumeLoginRateLimitBuckets(
      [
        {
          bucketType: "email_ip",
          rateKey: "email_ip:test",
          maxAttempts: 5,
          windowMs: 900_000,
          lockoutMs: 900_000,
        },
      ],
      now,
    );

    expect(result.allowed).toBe(true);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(transaction.mock.calls[0]?.[1]).toEqual(LOGIN_RATE_LIMIT_TX_OPTIONS);
    expect(LOGIN_RATE_LIMIT_TX_OPTIONS.maxWait).toBeGreaterThanOrEqual(10_000);
    expect(LOGIN_RATE_LIMIT_TX_OPTIONS.timeout).toBeGreaterThanOrEqual(10_000);
  });

  it("refuses to execute demo auth seed outside development/test (production, staging, unset NODE_ENV)", async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    try {
      for (const disallowedEnv of ["production", "staging", "preview", "", undefined]) {
        if (disallowedEnv === undefined) {
          delete process.env.NODE_ENV;
        } else {
          process.env.NODE_ENV = disallowedEnv;
        }

        await expect(seedDemoAuthWorkspaces()).rejects.toThrow(
          /Refusing to execute demo auth seed outside development\/test environments/,
        );
      }
    } finally {
      if (previousNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = previousNodeEnv;
      }
    }
  });
});
