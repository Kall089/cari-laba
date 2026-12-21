import { AgentRunManager } from "@carilaba/agent";
import {
  getPrismaClient,
  PrismaAgentRunRepository,
  PrismaAuditLogRepository,
  PrismaPriceRecommendationRepository,
  PrismaRateLimitRepository,
  type PrismaClient,
} from "@carilaba/db";
import type {
  AgentCatalogReadPort,
  AgentRecommendationPort,
  AgentRunScheduler,
  ProposalCreationPort,
} from "@carilaba/domain";

import {
  getDefaultAuthDependencies,
  type AuthRequestDependencies,
} from "@/lib/auth/actor-resolver";
import {
  getDefaultCatalogDependencies,
  type FullCatalogRouteDependencies,
} from "@/lib/catalog/dependencies";

import { NextAfterAgentRunScheduler } from "./scheduler";

export interface AgentRouteDependencies {
  readonly auth: AuthRequestDependencies;
  readonly runManager: AgentRunManager;
}

export interface CreateAgentDependenciesOptions {
  readonly prisma?: PrismaClient;
  readonly auth?: AuthRequestDependencies;
  readonly catalogDeps?: FullCatalogRouteDependencies;
  readonly scheduler?: AgentRunScheduler;
  /** Always `null` in CORE-07 default runtime (`DG-CORE-07-C`). Overridable only in unit/integration tests. */
  readonly proposalCreationPort?: ProposalCreationPort | null;
  readonly now?: () => Date;
  readonly executionBudgetMs?: number;
  readonly staleActiveThresholdMs?: number;
}

let cachedDefaultAgentDeps: AgentRouteDependencies | null = null;

/**
 * Composition root for CORE-07 Agent Run APIs (`POST /api/agent/runs`, `GET /api/agent/runs/:id/events`).
 *
 * Enforces CORE-07 boundaries:
 * - Reuses CORE-03 `CatalogService` and CORE-06 `PriceRecommendationService` via narrow domain ports.
 * - Explicitly binds `proposalCreationPort: null` (`DG-CORE-07-C`) and `geminiGateway: null` (Zero Gemini).
 * - Uses `NextAfterAgentRunScheduler` (best-effort, non-durable `next/server` `after()`).
 */
export function createAgentDependencies(
  options: CreateAgentDependenciesOptions = {},
): AgentRouteDependencies {
  const prisma = options.prisma ?? getPrismaClient();
  const auth = options.auth ?? getDefaultAuthDependencies();
  const catalogDeps = options.catalogDeps ?? getDefaultCatalogDependencies();

  const runRepo = new PrismaAgentRunRepository(prisma);
  const rateLimiter = new PrismaRateLimitRepository(prisma);
  const auditLogRepo = new PrismaAuditLogRepository(prisma);
  const recommendationRepo = new PrismaPriceRecommendationRepository(prisma);

  const catalogPort: AgentCatalogReadPort = {
    listCatalogProducts: async (actor, filter) => {
      const response = await catalogDeps.catalogService.listProducts(actor, {
        ...(filter.search ? { q: filter.search } : {}),
        ...(filter.connectionId ? { connectionId: filter.connectionId } : {}),
        limit: filter.limit ?? 100,
      });
      return response.items;
    },
    listConnections: async (actor) => {
      const response = await catalogDeps.catalogService.listConnections(actor, {
        limit: 100,
      });
      return response.items;
    },
    loadListingContexts: async (workspaceId, listingIds) =>
      recommendationRepo.loadListingContextsForRecommendation(workspaceId, listingIds),
  };

  const recommendationPort: AgentRecommendationPort = {
    generateRecommendations: async (actor, request, callOptions) =>
      catalogDeps.recommendationService.generateRecommendations(actor, request, {
        correlationId: callOptions.correlationId,
        requireProviderConstraints: false,
        signal: callOptions.signal,
      }),
  };

  const runManager = new AgentRunManager({
    runRepo,
    rateLimiter,
    auditLogRepo,
    catalogPort,
    recommendationPort,
    proposalCreationPort: options.proposalCreationPort ?? null,
    geminiGateway: null,
    scheduler: options.scheduler ?? new NextAfterAgentRunScheduler(),
    now: options.now,
    executionBudgetMs: options.executionBudgetMs,
    staleActiveThresholdMs: options.staleActiveThresholdMs,
  });

  return {
    auth,
    runManager,
  };
}

export function getDefaultAgentDependencies(): AgentRouteDependencies {
  if (cachedDefaultAgentDeps) {
    return cachedDefaultAgentDeps;
  }

  cachedDefaultAgentDeps = createAgentDependencies();
  return cachedDefaultAgentDeps;
}
