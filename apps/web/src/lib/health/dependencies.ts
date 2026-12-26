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

  // Never crash dependency creation on REAL_WRITE_ENABLED=true or malformed Simulator URL
  // so `GET /api/health/ready` always returns structured `503 degraded` (`PHF-OBS-03`).
  let simHttpClient: SimulatorHttpClient | null = null;
  let simConfigErrorDetail: string | null = null;
  try {
    const simConfig = loadSimulatorClientConfig(env);
    simHttpClient = simConfig ? new SimulatorHttpClient(simConfig) : null;
  } catch {
    simHttpClient = null;
    simConfigErrorDetail = "config_invalid";
  }

  const healthService = new HealthService({
    pingDatabase: () => workerRepo.pingDatabase(),
    getOperationalMetrics: (now) => workerRepo.getOperationalMetricsSnapshot(now),
    pingRedis: () => pingRedisTcp(env.REDIS_URL, 2_000),
    checkSimulatorHealth: async (provider) => {
      if (!simHttpClient) {
        return {
          ok: false,
          latencyMs: 0,
          detail: simConfigErrorDetail ?? "unconfigured",
        };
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
