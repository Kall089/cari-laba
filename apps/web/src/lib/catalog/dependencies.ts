import {
  getPrismaClient,
  PrismaAuditLogRepository,
  PrismaCatalogRepository,
  PrismaPriceRecommendationRepository,
  PrismaProductCostRepository,
  PrismaRateLimitRepository,
  PrismaUnitOfWork,
} from "@carilaba/db";
import {
  loadSimulatorClientConfig,
  SimulatorCatalogSyncAdapter,
  SimulatorFaultControlAdapter,
  SimulatorHttpClient,
  SimulatorMarketplaceAdapter,
  SimulatorPriceConstraintAdapter,
} from "@carilaba/integrations";

import {
  getDefaultAuthDependencies,
  type AuthRequestDependencies,
} from "@/lib/auth/actor-resolver";
import { PriceRecommendationService } from "@/lib/recommendations/price-recommendation-service";
import { logSecurityEvent } from "@/lib/security/logger";
import { MutationRateLimiter } from "@/lib/security/mutation-rate-limit";

import { CatalogService } from "./catalog-service";
import { ProductCostService } from "./product-cost-service";

export interface CatalogRouteDependencies {
  readonly auth: AuthRequestDependencies;
  readonly catalogService: CatalogService;
  readonly mutationRateLimiter?: MutationRateLimiter;
}

export interface ProductCostRouteDependencies {
  readonly auth: AuthRequestDependencies;
  readonly productCostService: ProductCostService;
  readonly mutationRateLimiter?: MutationRateLimiter;
}

export interface FullCatalogRouteDependencies
  extends CatalogRouteDependencies, ProductCostRouteDependencies {
  readonly recommendationService: PriceRecommendationService;
}

let cachedDefaultCatalogDeps: FullCatalogRouteDependencies | null = null;

/**
 * Runtime composition root for CORE-03/CORE-04/CORE-05 catalog, connection & cost endpoints.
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
): FullCatalogRouteDependencies {
  const prisma = getPrismaClient();
  const catalogRepo = new PrismaCatalogRepository(prisma);
  const simConfig = loadSimulatorClientConfig(env);

  let catalogSyncPort: SimulatorCatalogSyncAdapter | null = null;
  let simulatorFaultControlPort: SimulatorFaultControlAdapter | null = null;
  let providerConstraintPort: SimulatorPriceConstraintAdapter | null = null;

  if (simConfig !== null) {
    const httpClient = new SimulatorHttpClient(simConfig, {
      telemetryObserver: (entry) => {
        let requestId = "simulator-client";
        let metadata: Record<string, unknown> = { entry };
        try {
          const parsed = JSON.parse(entry) as Record<string, unknown>;
          if (typeof parsed.correlationId === "string" && parsed.correlationId.length > 0) {
            requestId = parsed.correlationId;
          }
          metadata = parsed;
        } catch {
          // Keep fallback string entry
        }
        logSecurityEvent({
          event: "simulator_http_telemetry",
          level: "warn",
          requestId,
          metadata,
        });
      },
    });
    const marketplaceAdapter = new SimulatorMarketplaceAdapter(httpClient, { env });
    catalogSyncPort = new SimulatorCatalogSyncAdapter(marketplaceAdapter);
    simulatorFaultControlPort = new SimulatorFaultControlAdapter(marketplaceAdapter);
    providerConstraintPort = new SimulatorPriceConstraintAdapter(marketplaceAdapter);
  }

  const auditLogRepo = new PrismaAuditLogRepository(prisma);
  const unitOfWork = new PrismaUnitOfWork(prisma);
  const productCostRepo = new PrismaProductCostRepository(prisma);
  const recommendationRepo = new PrismaPriceRecommendationRepository(prisma);

  const catalogService = new CatalogService({
    catalogRepo,
    simulatorFaultPersistence: catalogRepo,
    auditLogRepo,
    unitOfWork,
    catalogSyncPort,
    simulatorFaultControlPort,
  });

  const productCostService = new ProductCostService({
    productCostRepo,
    auditLogRepo,
    unitOfWork,
  });

  const recommendationService = new PriceRecommendationService({
    recommendationRepo,
    auditLogRepo,
    unitOfWork,
    providerConstraintPort,
  });

  const mutationRateLimiter = new MutationRateLimiter({
    store: new PrismaRateLimitRepository(prisma),
  });

  return {
    auth: getDefaultAuthDependencies(),
    catalogService,
    productCostService,
    recommendationService,
    mutationRateLimiter,
  };
}

export function getDefaultCatalogDependencies(): FullCatalogRouteDependencies {
  if (cachedDefaultCatalogDeps) {
    return cachedDefaultCatalogDeps;
  }

  cachedDefaultCatalogDeps = createCatalogDependenciesFromEnv(process.env);
  return cachedDefaultCatalogDeps;
}
