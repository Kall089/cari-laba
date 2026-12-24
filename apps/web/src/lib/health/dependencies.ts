import { getPrismaClient, PrismaWorkerExecutionRepository, type PrismaClient } from "@carilaba/db";
import { loadSimulatorClientConfig, SimulatorHttpClient } from "@carilaba/integrations";

import { HealthService } from "./health-service";
import { pingRedisTcp } from "./redis-probe";

export interface HealthRouteDependencies {
  readonly healthService: HealthService;
}

export interface CreateHealthDependenciesOptions {
  readonly prisma?: PrismaClient;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => Date;
}

let cachedDefaultHealthDeps: HealthRouteDependencies | null = null;

export function createHealthDependencies(
  options: CreateHealthDependenciesOptions = {},
): HealthRouteDependencies {
  const prisma = options.prisma ?? getPrismaClient();
  const env = options.env ?? process.env;
  const workerRepo = new PrismaWorkerExecutionRepository(prisma);
  const simConfig = loadSimulatorClientConfig(env);
  const simHttpClient = simConfig ? new SimulatorHttpClient(simConfig) : null;

  const healthService = new HealthService({
    pingDatabase: () => workerRepo.pingDatabase(),
    getOperationalMetrics: (now) => workerRepo.getOperationalMetricsSnapshot(now),
    pingRedis: () => pingRedisTcp(env.REDIS_URL, 2_000),
    checkSimulatorHealth: async (provider) => {
      if (!simHttpClient) {
        return { ok: false, latencyMs: 0, detail: "unconfigured" };
      }
      return simHttpClient.checkProviderHealth(provider, 2_000);
    },
    env,
    ...(options.now ? { now: options.now } : {}),
  });

  return { healthService };
}

export function getDefaultHealthDependencies(): HealthRouteDependencies {
  if (cachedDefaultHealthDeps) {
    return cachedDefaultHealthDeps;
  }
  cachedDefaultHealthDeps = createHealthDependencies();
  return cachedDefaultHealthDeps;
}
