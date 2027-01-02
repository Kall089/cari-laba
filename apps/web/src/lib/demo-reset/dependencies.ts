import { getPrismaClient, PrismaDemoResetRepository, type PrismaClient } from "@carilaba/db";

import {
  getDefaultAuthDependencies,
  type AuthRequestDependencies,
} from "@/lib/auth/actor-resolver";

import { DemoResetService } from "./demo-reset-service";

export interface DemoResetRouteDependencies {
  readonly auth: AuthRequestDependencies;
  readonly demoResetService: DemoResetService;
}

export interface CreateDemoResetDependenciesOptions {
  readonly prisma?: PrismaClient;
  readonly auth?: AuthRequestDependencies;
  readonly now?: () => Date;
  readonly rateLimitMax?: number;
  readonly rateLimitWindowMs?: number;
}

let cachedDefaultDemoResetDeps: DemoResetRouteDependencies | null = null;

/**
 * Runtime composition root for CORE-14 `/api/demo/reset` & `/api/demo/reset/:resetId` (`ADR-014`).
 */
export function createDemoResetDependencies(
  options: CreateDemoResetDependenciesOptions = {},
): DemoResetRouteDependencies {
  const prisma = options.prisma ?? getPrismaClient();
  const auth = options.auth ?? getDefaultAuthDependencies();
  const demoResetRepo = new PrismaDemoResetRepository(prisma);
  const demoResetService = new DemoResetService({
    demoResetRepo,
    ...(options.now ? { now: options.now } : {}),
    ...(options.rateLimitMax !== undefined ? { rateLimitMax: options.rateLimitMax } : {}),
    ...(options.rateLimitWindowMs !== undefined
      ? { rateLimitWindowMs: options.rateLimitWindowMs }
      : {}),
  });

  return {
    auth,
    demoResetService,
  };
}

export function getDefaultDemoResetDependencies(): DemoResetRouteDependencies {
  if (cachedDefaultDemoResetDeps) {
    return cachedDefaultDemoResetDeps;
  }
  cachedDefaultDemoResetDeps = createDemoResetDependencies();
  return cachedDefaultDemoResetDeps;
}
