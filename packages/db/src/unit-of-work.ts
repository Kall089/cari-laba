import type { Prisma, PrismaClient } from "@prisma/client";
import type { TransactionScope, UnitOfWork } from "@carilaba/domain";

import { mapPrismaErrorToAppError } from "./errors/prisma-error-mapper";

export type PrismaClientOrTransaction = PrismaClient | Prisma.TransactionClient;

const transactionRegistry = new WeakMap<TransactionScope, Prisma.TransactionClient>();

export const DEFAULT_TX_OPTIONS = {
  maxWait: 10_000,
  timeout: 10_000,
} as const;

export function resolvePrismaClient(
  prisma: PrismaClient,
  tx?: TransactionScope,
): PrismaClientOrTransaction {
  if (!tx) {
    return prisma;
  }
  const bound = transactionRegistry.get(tx);
  if (!bound) {
    throw new Error("Invalid or expired TransactionScope passed to Prisma repository.");
  }
  return bound;
}

/**
 * Concrete Prisma UnitOfWork keeping Prisma TransactionClient completely hidden behind
 * the persistence-independent domain TransactionScope handle.
 */
export class PrismaUnitOfWork implements UnitOfWork {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  public async runInTransaction<TResult>(
    work: (tx: TransactionScope) => Promise<TResult>,
  ): Promise<TResult> {
    try {
      return await this.prisma.$transaction(async (prismaTx) => {
        const scope: TransactionScope = Object.freeze({ brand: "TransactionScope" });
        transactionRegistry.set(scope, prismaTx);
        try {
          return await work(scope);
        } finally {
          transactionRegistry.delete(scope);
        }
      }, DEFAULT_TX_OPTIONS);
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }
}
