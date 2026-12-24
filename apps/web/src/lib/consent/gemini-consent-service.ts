import {
  getPrismaClient,
  PrismaAgentRunRepository,
  PrismaAuditLogRepository,
  PrismaGeminiConsentRepository,
  PrismaRateLimitRepository,
  PrismaUnitOfWork,
  type PrismaClient,
} from "@carilaba/db";
import {
  AppError,
  assertOwnerRole,
  assertWorkspaceActiveForMutation,
  fromZodError,
  GEMINI_CONSENT_POLICY_VERSION,
  updateGeminiConsentRequestSchema,
  type ActorContext,
  type AgentRunPersistencePort,
  type AuditLogRepository,
  type GeminiConsentPersistencePort,
  type UnitOfWork,
  type UpdateGeminiConsentResponseDto,
} from "@carilaba/domain";

import {
  getDefaultAuthDependencies,
  type AuthRequestDependencies,
} from "@/lib/auth/actor-resolver";
import { MutationRateLimiter } from "@/lib/security/mutation-rate-limit";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toNullableUuid(value: string): string | null {
  return UUID_PATTERN.test(value) ? value : null;
}

export interface GeminiConsentServiceDependencies {
  readonly consentRepo: GeminiConsentPersistencePort;
  readonly auditLogRepo: AuditLogRepository;
  readonly unitOfWork: UnitOfWork;
  readonly runRepo?: Pick<AgentRunPersistencePort, "readLiveWorkspaceResetState">;
  readonly now?: () => Date;
}

/**
 * Membership-scoped Gemini outbound data consent service (`POST /api/consent`, `API_CONTRACTS.md §7.18`, `ADR-009` `DG-CORE-08-B`).
 *
 * Security & governance invariants:
 * - Only authenticated `OWNER` in an active workspace may grant or revoke Gemini consent.
 * - Workspace and user identity derive strictly from trusted server `ActorContext` (never request body).
 * - Updates `(workspace_id, user_id)` on `workspace_members` atomically with redacted `audit_logs`
 *   (`GEMINI_CONSENT_GRANTED` / `GEMINI_CONSENT_REVOKED`) in a single transaction.
 */
export class GeminiConsentService {
  private readonly consentRepo: GeminiConsentPersistencePort;
  private readonly auditLogRepo: AuditLogRepository;
  private readonly unitOfWork: UnitOfWork;
  private readonly runRepo?: Pick<AgentRunPersistencePort, "readLiveWorkspaceResetState">;
  private readonly now: () => Date;

  constructor(deps: GeminiConsentServiceDependencies) {
    this.consentRepo = deps.consentRepo;
    this.auditLogRepo = deps.auditLogRepo;
    this.unitOfWork = deps.unitOfWork;
    this.runRepo = deps.runRepo;
    this.now = deps.now ?? (() => new Date());
  }

  public async updateConsent(
    actor: ActorContext,
    rawInput: unknown,
    options: { readonly correlationId: string },
  ): Promise<UpdateGeminiConsentResponseDto> {
    assertOwnerRole(actor);
    assertWorkspaceActiveForMutation(actor);

    const parsed = updateGeminiConsentRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw fromZodError(parsed.error, "Permintaan persetujuan AI tidak valid.");
    }
    const body = parsed.data;
    const now = this.now();

    const snapshot = await this.unitOfWork.runInTransaction(async (tx) => {
      if (this.runRepo) {
        const liveWorkspace = await this.runRepo.readLiveWorkspaceResetState(actor.workspaceId, tx);
        if (!liveWorkspace) {
          throw new AppError({
            code: "NOT_FOUND",
            message: "Workspace tidak ditemukan.",
          });
        }
        if (liveWorkspace.resetState === "RESETTING") {
          throw new AppError({
            code: "RESET_BUSY",
            message: "Workspace sedang di-reset. Perubahan persetujuan ditolak sementara.",
          });
        }
        if (liveWorkspace.resetState === "RESET_FAILED") {
          throw new AppError({
            code: "RESET_FAILED",
            message: "Workspace berada dalam status RESET_FAILED.",
          });
        }
        if (liveWorkspace.resetEpoch !== actor.resetEpoch) {
          throw new AppError({
            code: "RESET_EPOCH_MISMATCH",
            message: "Epoch workspace telah berubah. Muat ulang sesi sebelum mengubah persetujuan.",
          });
        }
      }

      const updated = await this.consentRepo.updateMembershipConsent(
        {
          workspaceId: actor.workspaceId,
          userId: actor.userId,
          grant: body.gemini,
          policyVersion: GEMINI_CONSENT_POLICY_VERSION,
          now,
        },
        tx,
      );

      await this.auditLogRepo.append(
        {
          workspaceId: actor.workspaceId,
          actorType: "USER",
          actorId: actor.userId,
          event: body.gemini ? "GEMINI_CONSENT_GRANTED" : "GEMINI_CONSENT_REVOKED",
          entityType: "workspace_member",
          entityId: actor.userId,
          proposalId: null,
          executionId: null,
          version: null,
          payloadRedacted: {
            granted: updated.granted,
            policyVersion: updated.policyVersion,
          },
          correlationId: toNullableUuid(options.correlationId),
          resetEpoch: actor.resetEpoch,
        },
        tx,
      );

      return updated;
    });

    return {
      geminiConsent: {
        granted: snapshot.granted,
        grantedAt: snapshot.grantedAt ? snapshot.grantedAt.toISOString() : null,
        revokedAt: snapshot.revokedAt ? snapshot.revokedAt.toISOString() : null,
        policyVersion: snapshot.policyVersion,
      },
    };
  }
}

export interface ConsentRouteDependencies {
  readonly auth: AuthRequestDependencies;
  readonly consentService: GeminiConsentService;
  readonly mutationRateLimiter?: MutationRateLimiter;
}

export interface CreateConsentDependenciesOptions {
  readonly prisma?: PrismaClient;
  readonly auth?: AuthRequestDependencies;
  readonly now?: () => Date;
}

let cachedDefaultConsentDeps: ConsentRouteDependencies | null = null;

export function createConsentDependencies(
  options: CreateConsentDependenciesOptions = {},
): ConsentRouteDependencies {
  const prisma = options.prisma ?? getPrismaClient();
  const auth = options.auth ?? getDefaultAuthDependencies();

  const consentService = new GeminiConsentService({
    consentRepo: new PrismaGeminiConsentRepository(prisma),
    auditLogRepo: new PrismaAuditLogRepository(prisma),
    unitOfWork: new PrismaUnitOfWork(prisma),
    runRepo: new PrismaAgentRunRepository(prisma),
    now: options.now,
  });

  const mutationRateLimiter = new MutationRateLimiter({
    store: new PrismaRateLimitRepository(prisma),
    ...(options.now ? { now: options.now } : {}),
  });

  return {
    auth,
    consentService,
    mutationRateLimiter,
  };
}

export function getDefaultConsentDependencies(): ConsentRouteDependencies {
  if (cachedDefaultConsentDeps) {
    return cachedDefaultConsentDeps;
  }
  cachedDefaultConsentDeps = createConsentDependencies();
  return cachedDefaultConsentDeps;
}
