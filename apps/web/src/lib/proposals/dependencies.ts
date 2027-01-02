import {
  getPrismaClient,
  PrismaProposalLifecycleRepository,
  PrismaRateLimitRepository,
  PrismaUnitOfWork,
  type PrismaClient,
} from "@carilaba/db";
import type { ListingProviderConstraintPort } from "@carilaba/domain";
import {
  loadSimulatorClientConfig,
  SimulatorHttpClient,
  SimulatorMarketplaceAdapter,
  SimulatorPriceConstraintAdapter,
} from "@carilaba/integrations";

import {
  getDefaultAuthDependencies,
  type AuthRequestDependencies,
} from "@/lib/auth/actor-resolver";
import { logSecurityEvent } from "@/lib/security/logger";
import { MutationRateLimiter } from "@/lib/security/mutation-rate-limit";

import { ProposalService } from "./proposal-service";

export interface ProposalRouteDependencies {
  readonly auth: AuthRequestDependencies;
  readonly proposalService: ProposalService;
  readonly mutationRateLimiter?: MutationRateLimiter;
}

export interface CreateProposalDependenciesOptions {
  readonly prisma?: PrismaClient;
  readonly auth?: AuthRequestDependencies;
  readonly providerConstraintPort?: ListingProviderConstraintPort | null;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => Date;
}

let cachedDefaultProposalDeps: ProposalRouteDependencies | null = null;

/**
 * Runtime composition root for CORE-09 Proposal & Summary endpoints
 * (`GET /api/proposals`, `GET /api/proposals/:id`, `POST /api/proposals/:id/reject`,
 * `POST /api/proposals/:id/revise`, `GET /api/summary`).
 */
export function createProposalDependencies(
  options: CreateProposalDependenciesOptions = {},
): ProposalRouteDependencies {
  const prisma = options.prisma ?? getPrismaClient();
  const auth = options.auth ?? getDefaultAuthDependencies();
  const env = options.env ?? process.env;

  let providerConstraintPort: ListingProviderConstraintPort | null;
  if (options.providerConstraintPort !== undefined) {
    providerConstraintPort = options.providerConstraintPort;
  } else {
    const simConfig = loadSimulatorClientConfig(env);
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
      providerConstraintPort = new SimulatorPriceConstraintAdapter(marketplaceAdapter);
    } else {
      providerConstraintPort = null;
    }
  }

  const proposalRepo = new PrismaProposalLifecycleRepository(prisma);
  const unitOfWork = new PrismaUnitOfWork(prisma);
  const proposalService = new ProposalService({
    proposalRepo,
    unitOfWork,
    providerConstraintPort,
    ...(options.now ? { now: options.now } : {}),
  });

  const mutationRateLimiter = new MutationRateLimiter({
    store: new PrismaRateLimitRepository(prisma),
    ...(options.now ? { now: options.now } : {}),
  });

  return {
    auth,
    proposalService,
    mutationRateLimiter,
  };
}

export function getDefaultProposalDependencies(): ProposalRouteDependencies {
  if (cachedDefaultProposalDeps) {
    return cachedDefaultProposalDeps;
  }

  cachedDefaultProposalDeps = createProposalDependencies({ env: process.env });
  return cachedDefaultProposalDeps;
}
