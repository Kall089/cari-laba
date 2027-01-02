import { AgentRunManager } from "@carilaba/agent";
import {
  getPrismaClient,
  PrismaAgentBudgetLedgerRepository,
  PrismaAgentRunRepository,
  PrismaAgentToolReadRepository,
  PrismaAuditLogRepository,
  PrismaGeminiConsentRepository,
  PrismaPriceRecommendationRepository,
  PrismaRateLimitRepository,
  PrismaUnitOfWork,
  type PrismaClient,
} from "@carilaba/db";
import {
  DEFAULT_GEMINI_BILLING_PROJECT,
  GEMINI_DAILY_PAID_RUN_CAP,
  GEMINI_MONTHLY_EARLY_WARNING_MICROUSD,
  GEMINI_MONTHLY_HARD_STOP_MICROUSD,
  PINNED_GEMINI_MODEL_ID,
  type AgentActivityReadPort,
  type AgentBudgetLedgerPort,
  type AgentCatalogReadPort,
  type AgentCostConfigReadPort,
  type AgentGeminiGatewayPort,
  type AgentProposalReadPort,
  type AgentRecommendationPort,
  type AgentRunScheduler,
  type AgentSalesReadPort,
  type GeminiConsentPersistencePort,
  type ProposalCreationPort,
} from "@carilaba/domain";
import { GeminiRestModelGateway } from "@carilaba/integrations";

import {
  getDefaultAuthDependencies,
  type AuthRequestDependencies,
} from "@/lib/auth/actor-resolver";
import {
  getDefaultCatalogDependencies,
  type FullCatalogRouteDependencies,
} from "@/lib/catalog/dependencies";
import { createProposalDependencies } from "@/lib/proposals/dependencies";
import { logSecurityEvent } from "@/lib/security/logger";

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
  /** Optional override for tests; when omitted, constructed from `GEMINI_API_KEY` or `null` if unset. */
  readonly geminiGateway?: AgentGeminiGatewayPort | null;
  readonly consentPort?: GeminiConsentPersistencePort | null;
  readonly budgetLedgerPort?: AgentBudgetLedgerPort | null;
  readonly salesPort?: AgentSalesReadPort | null;
  readonly costConfigPort?: AgentCostConfigReadPort | null;
  readonly proposalReadPort?: AgentProposalReadPort | null;
  readonly activityPort?: AgentActivityReadPort | null;
  readonly billingProject?: string;
  readonly dailyPaidRunCap?: number;
  readonly monthlyBudgetLimitMicroUsd?: bigint;
  readonly monthlyEarlyWarningMicroUsd?: bigint;
  readonly now?: () => Date;
  readonly executionBudgetMs?: number;
  readonly staleActiveThresholdMs?: number;
}

let cachedDefaultAgentDeps: AgentRouteDependencies | null = null;

function parseEnvPositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) {
    return fallback;
  }
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return fallback;
  }
  return parsed;
}

function parseEnvMonthlyBudgetMicroUsd(raw: string | undefined, fallback: bigint): bigint {
  if (!raw) {
    return fallback;
  }
  const trimmed = raw.trim();
  if (!/^[1-9]\d{0,4}$/.test(trimmed)) {
    return fallback;
  }
  return BigInt(trimmed) * 1_000_000n;
}

function buildDefaultGeminiGatewayFromEnv(now?: () => Date): AgentGeminiGatewayPort | null {
  const apiKey = process.env.GEMINI_API_KEY?.trim() ?? "";
  if (apiKey.length === 0) {
    return null;
  }
  const configuredModelId = process.env.MODEL_ID?.trim() || PINNED_GEMINI_MODEL_ID;
  return new GeminiRestModelGateway({
    apiKey,
    modelId: configuredModelId,
    enableRemoteCountTokens: true,
    now,
    telemetryObserver: (serialized) => {
      let parsed: Record<string, unknown> = {};
      try {
        const obj = JSON.parse(serialized) as unknown;
        if (obj !== null && typeof obj === "object" && !Array.isArray(obj)) {
          parsed = obj as Record<string, unknown>;
        }
      } catch {
        parsed = { raw: serialized };
      }

      const outcome = typeof parsed.outcome === "string" ? parsed.outcome : "info";
      const correlationId =
        typeof parsed.correlationId === "string" ? parsed.correlationId : "gemini-gateway";
      const errorCode = typeof parsed.errorCode === "string" ? parsed.errorCode : undefined;

      logSecurityEvent({
        event: "gemini_gateway_telemetry",
        level: outcome === "ok" ? "info" : "warn",
        requestId: correlationId,
        ...(errorCode ? { errorCode } : {}),
        metadata: parsed,
      });
    },
  });
}

/**
 * Composition root for Agent Run APIs (`POST /api/agent/runs`, `GET /api/agent/runs/:id/events`)
 * supporting both CORE-07 `FIXED` mode and CORE-08 `AGENT` mode (`ADR-008`, `ADR-009`).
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
  const consentRepo = options.consentPort ?? new PrismaGeminiConsentRepository(prisma);
  const budgetLedgerRepo =
    options.budgetLedgerPort ?? new PrismaAgentBudgetLedgerRepository(prisma);
  const toolReadRepo = new PrismaAgentToolReadRepository(prisma);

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

  const resolvedGateway =
    options.geminiGateway !== undefined
      ? options.geminiGateway
      : buildDefaultGeminiGatewayFromEnv(options.now);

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
    geminiGateway: resolvedGateway,
    consentPort: consentRepo,
    budgetLedgerPort: budgetLedgerRepo,
    salesPort: options.salesPort ?? toolReadRepo,
    costConfigPort: options.costConfigPort ?? toolReadRepo,
    proposalReadPort: options.proposalReadPort ?? toolReadRepo,
    activityPort: options.activityPort ?? toolReadRepo,
    billingProject:
      options.billingProject ??
      process.env.GEMINI_BILLING_PROJECT?.trim() ??
      DEFAULT_GEMINI_BILLING_PROJECT,
    dailyPaidRunCap:
      options.dailyPaidRunCap ??
      parseEnvPositiveInt(process.env.GEMINI_DAILY_RUN_CAP, GEMINI_DAILY_PAID_RUN_CAP),
    monthlyBudgetLimitMicroUsd:
      options.monthlyBudgetLimitMicroUsd ??
      parseEnvMonthlyBudgetMicroUsd(
        process.env.GEMINI_MONTHLY_BUDGET_USD,
        GEMINI_MONTHLY_HARD_STOP_MICROUSD,
      ),
    monthlyEarlyWarningMicroUsd:
      options.monthlyEarlyWarningMicroUsd ?? GEMINI_MONTHLY_EARLY_WARNING_MICROUSD,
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
