import {
  getPrismaClient,
  PrismaMonthlyPerformanceRepository,
  type PrismaClient,
} from "@carilaba/db";

import {
  getDefaultAuthDependencies,
  type AuthRequestDependencies,
} from "@/lib/auth/actor-resolver";

import { MonthlyPerformanceService } from "./monthly-performance-service";

export interface MonthlyPerformanceRouteDependencies {
  readonly auth: AuthRequestDependencies;
  readonly performanceService: MonthlyPerformanceService;
}

export interface CreateMonthlyPerformanceDependenciesOptions {
  readonly prisma?: PrismaClient;
  readonly auth?: AuthRequestDependencies;
  readonly now?: () => Date;
}

let cachedDefaultDeps: MonthlyPerformanceRouteDependencies | null = null;

/** Runtime composition root for `GET /api/summary/monthly`. */
export function createMonthlyPerformanceDependencies(
  options: CreateMonthlyPerformanceDependenciesOptions = {},
): MonthlyPerformanceRouteDependencies {
  return {
    auth: options.auth ?? getDefaultAuthDependencies(),
    performanceService: new MonthlyPerformanceService({
      performanceRepo: new PrismaMonthlyPerformanceRepository(options.prisma ?? getPrismaClient()),
      ...(options.now ? { now: options.now } : {}),
    }),
  };
}

export function getDefaultMonthlyPerformanceDependencies(): MonthlyPerformanceRouteDependencies {
  cachedDefaultDeps ??= createMonthlyPerformanceDependencies();
  return cachedDefaultDeps;
}
