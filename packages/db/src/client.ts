import { PrismaClient } from "@prisma/client";

const globalForPrisma = globalThis as unknown as {
  __carilabaPrisma?: PrismaClient;
};

export function createPrismaClient(databaseUrl?: string): PrismaClient {
  return new PrismaClient({
    ...(databaseUrl ? { datasources: { db: { url: databaseUrl } } } : {}),
    log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
  });
}

/**
 * Returns the process-wide singleton `PrismaClient` across ALL environments
 * (including `production` on Vercel / Neon pooled connections) to prevent
 * per-request / per-composition-root connection-pool exhaustion (`CORE-15`, `ADR-001`).
 */
export function getPrismaClient(): PrismaClient {
  if (globalForPrisma.__carilabaPrisma) {
    return globalForPrisma.__carilabaPrisma;
  }

  const client = createPrismaClient();
  globalForPrisma.__carilabaPrisma = client;
  return client;
}

export type { PrismaClient };
