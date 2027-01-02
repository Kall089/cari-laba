import { afterEach, describe, expect, it } from "vitest";

import { getPrismaClient } from "./client";

describe("CORE-15 PrismaClient production singleton", () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const globalHolder = globalThis as unknown as { __carilabaPrisma?: unknown };
  const originalCached = globalHolder.__carilabaPrisma;

  afterEach(() => {
    (process.env as Record<string, string | undefined>).NODE_ENV = originalNodeEnv;
    globalHolder.__carilabaPrisma = originalCached;
  });

  it("reuses the exact same PrismaClient singleton even when NODE_ENV=production", () => {
    delete globalHolder.__carilabaPrisma;
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";

    const first = getPrismaClient();
    const second = getPrismaClient();

    expect(first).toBe(second);
    expect(globalHolder.__carilabaPrisma).toBe(first);
  });
});
