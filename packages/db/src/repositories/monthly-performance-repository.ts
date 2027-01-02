import type { Prisma, PrismaClient } from "@prisma/client";
import {
  parseCanonicalProvider,
  type MonthlyPerformanceListing,
  type MonthlyPerformanceReadPort,
} from "@carilaba/domain";

import { mapPrismaErrorToAppError } from "../errors/prisma-error-mapper";
import { PrismaCatalogRepository } from "./catalog-persistence-repository";
import { toCurrencyCode } from "./catalog-repositories";
import { parsePgNumericUnits } from "./recommendation-persistence-repository";

const toDateOnly = (value: Date) => value.toISOString().slice(0, 10);

/** Read-only, workspace-scoped source for `GET /api/summary/monthly`. */
export class PrismaMonthlyPerformanceRepository implements MonthlyPerformanceReadPort {
  private readonly prisma: PrismaClient;
  private readonly catalogRepo: PrismaCatalogRepository;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
    this.catalogRepo = new PrismaCatalogRepository(prisma);
  }

  public async loadMonthlyPerformance(
    workspaceId: string,
    input: {
      readonly connectionId: string | null;
      readonly from: string;
      readonly before: string;
    },
  ): Promise<readonly MonthlyPerformanceListing[] | null> {
    if (
      input.connectionId &&
      !(await this.catalogRepo.findConnectionById(workspaceId, input.connectionId))
    ) {
      return null;
    }

    const finishedMonths: Prisma.ListingSalesStatWhereInput = {
      periodType: { equals: "MONTH", mode: "insensitive" },
      periodStart: { gte: new Date(input.from) },
      periodEnd: { lt: new Date(input.before) },
    };

    try {
      const rows = await this.prisma.marketplaceListing.findMany({
        where: {
          workspaceId,
          status: "ACTIVE",
          product: { status: "ACTIVE" },
          ...(input.connectionId ? { connectionId: input.connectionId } : {}),
          salesStats: { some: finishedMonths },
        },
        select: {
          id: true,
          workspaceId: true,
          connectionId: true,
          productId: true,
          externalListingId: true,
          externalVariantId: true,
          variantLabel: true,
          providerSku: true,
          title: true,
          price: true,
          currencyCode: true,
          stockSnapshot: true,
          status: true,
          freshness: true,
          observedAt: true,
          requiresReconciliation: true,
          connection: { select: { provider: true, feeRate: true } },
          salesStats: {
            where: finishedMonths,
            select: { periodStart: true, periodEnd: true, units: true },
            orderBy: { periodStart: "asc" },
          },
        },
        orderBy: { id: "asc" },
      });
      const latestCosts = await this.catalogRepo.findLatestCostsByProductIds(
        workspaceId,
        rows.map((row) => row.productId),
      );

      return rows.map(({ connection, salesStats, ...listing }) => ({
        listing: {
          ...listing,
          provider: parseCanonicalProvider(connection.provider),
          currencyCode: toCurrencyCode(listing.currencyCode),
          stockSnapshot: listing.stockSnapshot?.toString() ?? null,
        },
        latestCost: latestCosts.get(listing.productId) ?? null,
        feeRate: connection.feeRate?.toString() ?? null,
        months: salesStats.map(({ periodStart, periodEnd, units }) => ({
          periodStart: toDateOnly(periodStart),
          periodEnd: toDateOnly(periodEnd),
          unitsScaled: parsePgNumericUnits(units),
        })),
      }));
    } catch (error) {
      throw mapPrismaErrorToAppError(error);
    }
  }
}
