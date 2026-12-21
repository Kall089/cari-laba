import { AgentRunManager } from "@carilaba/agent";
import {
  getPrismaClient,
  PrismaAgentRunRepository,
  PrismaAuditLogRepository,
  PrismaPriceRecommendationRepository,
  PrismaRateLimitRepository,
  PrismaUnitOfWork,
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
import { createProposalDependencies } from "@/lib/proposals/dependencies";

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
  /** Wired to CORE-09 `ProposalService` by default (`ADR-010`). Tests may explicitly pass `null`. */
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
  const unitOfWork = new PrismaUnitOfWork(prisma);

  const catalogPort: AgentCatalogReadPort = {
    listCatalogProductsPage: async (actor, filter) => {
      const response = await catalogDeps.catalogService.listProducts(actor, {
        status: "ACTIVE",
        ...(filter.search ? { q: filter.search } : {}),
        ...(filter.connectionId ? { connectionId: filter.connectionId } : {}),
        ...(filter.cursor ? { cursor: filter.cursor } : {}),
        limit: filter.limit ?? 100,
      });
      return {
        items: response.items,
        nextCursor: response.nextCursor,
        hasMore: response.hasMore,
      };
    },
    listCatalogProducts: async (actor, filter) => {
      const collected = [];
      let cursor: string | undefined;
      const maxPages = 20;
      for (let page = 0; page < maxPages; page += 1) {
        const response = await catalogDeps.catalogService.listProducts(actor, {
          status: "ACTIVE",
          ...(filter.search ? { q: filter.search } : {}),
          ...(filter.connectionId ? { connectionId: filter.connectionId } : {}),
          ...(cursor ? { cursor } : {}),
          limit: filter.limit ?? 100,
        });
        collected.push(...response.items);
        if (!response.hasMore || !response.nextCursor || response.nextCursor === cursor) {
          break;
        }
        cursor = response.nextCursor;
      }
      return collected;
    },
    findActiveProductById: async (workspaceId, productId) => {
      const product = await prisma.product.findUnique({
        where: {
          workspaceId_id: { workspaceId, id: productId },
        },
        select: {
          id: true,
          name: true,
          sku: true,
          status: true,
        },
      });
      if (!product || product.status !== "ACTIVE") {
        return null;
      }
      return {
        id: product.id,
        name: product.name,
        sku: product.sku,
      };
    },
    listActiveListingIdsByProductIds: async (workspaceId, productIds, connectionId) => {
      if (productIds.length === 0) {
        return [];
      }
      const rows = await prisma.marketplaceListing.findMany({
        where: {
          workspaceId,
          productId: { in: [...productIds] },
          status: "ACTIVE",
          ...(connectionId ? { connectionId } : {}),
        },
        select: { id: true },
        orderBy: [{ productId: "asc" }, { id: "asc" }],
      });
      return rows.map((r) => r.id);
    },
    listConnections: async (actor) => {
      const collected = [];
      let cursor: string | undefined;
      const maxPages = 10;
      for (let page = 0; page < maxPages; page += 1) {
        const response = await catalogDeps.catalogService.listConnections(actor, {
          ...(cursor ? { cursor } : {}),
          limit: 100,
        });
        collected.push(...response.items);
        if (!response.hasMore || !response.nextCursor || response.nextCursor === cursor) {
          break;
        }
        cursor = response.nextCursor;
      }
      return collected;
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
    unitOfWork,
    catalogPort,
    recommendationPort,
    proposalCreationPort:
      options.proposalCreationPort !== undefined
        ? options.proposalCreationPort
        : createProposalDependencies({
            prisma,
            auth,
            ...(options.now ? { now: options.now } : {}),
          }).proposalService,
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
