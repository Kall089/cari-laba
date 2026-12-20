import {
  getPrismaClient,
  PrismaAuditLogRepository,
  PrismaCatalogRepository,
  PrismaUnitOfWork,
} from "@carilaba/db";
import {
  loadSimulatorClientConfig,
  SimulatorCatalogSyncAdapter,
  SimulatorFaultControlAdapter,
  SimulatorHttpClient,
  SimulatorMarketplaceAdapter,
} from "@carilaba/integrations";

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
 * Runtime composition root for CORE-03/CORE-04 catalog & connection endpoints.
 *
 * - When Simulator environment variables (`SIMULATOR_A_BASE_URL`, `SIMULATOR_B_BASE_URL`,
 *   `SIMULATOR_SERVICE_TOKEN`) are configured cleanly, wires the concrete HTTP
 *   `SimulatorCatalogSyncAdapter` (`MarketplaceCatalogSyncPort`) and `SimulatorFaultControlAdapter`.
 * - When simulator environment variables are missing or placeholders, fails closed with `null`
 *   so `POST /api/connections/:id/sync` and `PATCH /api/connections/:id` return
 *   `503 PROVIDER_UNAVAILABLE` rather than fake success (DG-3.3, DG-4.4).
 */
export function createCatalogDependenciesFromEnv(
  env: Readonly<Record<string, string | undefined>> = process.env,
): CatalogRouteDependencies {
  const prisma = getPrismaClient();
  const catalogRepo = new PrismaCatalogRepository(prisma);
  const simConfig = loadSimulatorClientConfig(env);

  let catalogSyncPort: SimulatorCatalogSyncAdapter | null = null;
  let simulatorFaultControlPort: SimulatorFaultControlAdapter | null = null;

  if (simConfig !== null) {
    const httpClient = new SimulatorHttpClient(simConfig);
    const marketplaceAdapter = new SimulatorMarketplaceAdapter(httpClient, { env });
    catalogSyncPort = new SimulatorCatalogSyncAdapter(marketplaceAdapter);
    simulatorFaultControlPort = new SimulatorFaultControlAdapter(marketplaceAdapter);
  }

  const catalogService = new CatalogService({
    catalogRepo,
    simulatorFaultPersistence: catalogRepo,
    auditLogRepo: new PrismaAuditLogRepository(prisma),
    unitOfWork: new PrismaUnitOfWork(prisma),
    catalogSyncPort,
    simulatorFaultControlPort,
  });

  return {
    auth: getDefaultAuthDependencies(),
    catalogService,
  };
}

export function getDefaultCatalogDependencies(): CatalogRouteDependencies {
  if (cachedDefaultCatalogDeps) {
    return cachedDefaultCatalogDeps;
  }

  cachedDefaultCatalogDeps = createCatalogDependenciesFromEnv(process.env);
  return cachedDefaultCatalogDeps;
}
