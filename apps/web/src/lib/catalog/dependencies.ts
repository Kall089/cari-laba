import {
  getPrismaClient,
  PrismaAuditLogRepository,
  PrismaCatalogRepository,
  PrismaUnitOfWork,
} from "@carilaba/db";

import {
  getDefaultAuthDependencies,
  type AuthRequestDependencies,
} from "@/lib/auth/actor-resolver";

import { CatalogService } from "./catalog-service";

export interface CatalogRouteDependencies {
  readonly auth: AuthRequestDependencies;
  readonly catalogService: CatalogService;
}

let cachedDefaultCatalogDeps: CatalogRouteDependencies | null = null;

/**
 * Runtime composition root for CORE-03 catalog endpoints.
 *
 * Notice `catalogSyncPort` is explicitly `null` until CORE-04 (`T-CORE-04-ADAPT`) wires the
 * concrete HTTP Simulator A/B adapter — ensuring `POST /api/connections/:id/sync` fails closed
 * with `503 PROVIDER_UNAVAILABLE` rather than returning fake success (DG-3.3).
 */
export function getDefaultCatalogDependencies(): CatalogRouteDependencies {
  if (cachedDefaultCatalogDeps) {
    return cachedDefaultCatalogDeps;
  }

  const prisma = getPrismaClient();
  const catalogService = new CatalogService({
    catalogRepo: new PrismaCatalogRepository(prisma),
    auditLogRepo: new PrismaAuditLogRepository(prisma),
    unitOfWork: new PrismaUnitOfWork(prisma),
    catalogSyncPort: null,
  });

  cachedDefaultCatalogDeps = {
    auth: getDefaultAuthDependencies(),
    catalogService,
  };

  return cachedDefaultCatalogDeps;
}
