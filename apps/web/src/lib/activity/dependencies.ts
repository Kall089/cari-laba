import { getPrismaClient, PrismaActivityRepository, type PrismaClient } from "@carilaba/db";

import {
  getDefaultAuthDependencies,
  type AuthRequestDependencies,
} from "@/lib/auth/actor-resolver";

import { ActivityService } from "./activity-service";

export interface ActivityRouteDependencies {
  readonly auth: AuthRequestDependencies;
  readonly activityService: ActivityService;
}

export interface CreateActivityDependenciesOptions {
  readonly prisma?: PrismaClient;
  readonly auth?: AuthRequestDependencies;
  readonly now?: () => Date;
}

let cachedDefaultActivityDeps: ActivityRouteDependencies | null = null;

/**
 * Runtime composition root for CORE-12 `GET /api/activity` (`ADR-013`, `FR-CORE-018`).
 */
export function createActivityDependencies(
  options: CreateActivityDependenciesOptions = {},
): ActivityRouteDependencies {
  const prisma = options.prisma ?? getPrismaClient();
  const auth = options.auth ?? getDefaultAuthDependencies();
  const activityRepo = new PrismaActivityRepository(prisma);
  const activityService = new ActivityService({
    activityRepo,
    ...(options.now ? { now: options.now } : {}),
  });

  return {
    auth,
    activityService,
  };
}

export function getDefaultActivityDependencies(): ActivityRouteDependencies {
  if (cachedDefaultActivityDeps) {
    return cachedDefaultActivityDeps;
  }
  cachedDefaultActivityDeps = createActivityDependencies();
  return cachedDefaultActivityDeps;
}
