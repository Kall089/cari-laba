import {
  getPrismaClient,
  PrismaApprovalExecutionRepository,
  PrismaProposalLifecycleRepository,
  PrismaRateLimitRepository,
  PrismaUnitOfWork,
  type PrismaClient,
} from "@carilaba/db";

import {
  getDefaultAuthDependencies,
  type AuthRequestDependencies,
} from "@/lib/auth/actor-resolver";
import { MutationRateLimiter } from "@/lib/security/mutation-rate-limit";

import { ApprovalExecutionService } from "./approval-execution-service";

export interface ApprovalExecutionRouteDependencies {
  readonly auth: AuthRequestDependencies;
  readonly approvalExecutionService: ApprovalExecutionService;
  readonly mutationRateLimiter?: MutationRateLimiter;
}

export interface CreateApprovalExecutionDependenciesOptions {
  readonly prisma?: PrismaClient;
  readonly auth?: AuthRequestDependencies;
  readonly now?: () => Date;
}

let cachedDefaultApprovalExecutionDeps: ApprovalExecutionRouteDependencies | null = null;

/**
 * Runtime composition root for CORE-10 Approval & Execution Decision endpoints
 * (`POST /api/proposals/:id/approve`, `POST /api/executions/:id/retry`,
 * `POST /api/executions/:id/abandon`).
 */
export function createApprovalExecutionDependencies(
  options: CreateApprovalExecutionDependenciesOptions = {},
): ApprovalExecutionRouteDependencies {
  const prisma = options.prisma ?? getPrismaClient();
  const auth = options.auth ?? getDefaultAuthDependencies();

  const approvalExecutionRepo = new PrismaApprovalExecutionRepository(prisma);
  const proposalRepo = new PrismaProposalLifecycleRepository(prisma);
  const unitOfWork = new PrismaUnitOfWork(prisma);

  const approvalExecutionService = new ApprovalExecutionService({
    approvalExecutionRepo,
    proposalRepo,
    unitOfWork,
    ...(options.now ? { now: options.now } : {}),
  });

  const mutationRateLimiter = new MutationRateLimiter({
    store: new PrismaRateLimitRepository(prisma),
    ...(options.now ? { now: options.now } : {}),
  });

  return {
    auth,
    approvalExecutionService,
    mutationRateLimiter,
  };
}

export function getDefaultApprovalExecutionDependencies(): ApprovalExecutionRouteDependencies {
  if (cachedDefaultApprovalExecutionDeps) {
    return cachedDefaultApprovalExecutionDeps;
  }

  cachedDefaultApprovalExecutionDeps = createApprovalExecutionDependencies();
  return cachedDefaultApprovalExecutionDeps;
}
