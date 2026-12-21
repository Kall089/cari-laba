import { Prisma, type PrismaClient } from "@prisma/client";
import type {
  AuthMembershipRecord,
  AuthRepository,
  AuthSessionRecord,
  AuthUserRecord,
  AuthWorkspaceRecord,
  CreateSessionInput,
  LoginRateLimitBucketSpec,
  LoginRateLimitConsumptionResult,
  SessionWithActorRecords,
} from "@carilaba/domain";

interface LockedRateLimitRow {
  readonly rate_key: string;
  readonly failed_count: number;
  readonly window_started_at: Date;
  readonly locked_until: Date | null;
}

/**
 * Interactive transaction wait/timeout envelope for atomic login rate limiting.
 * Prevents spurious Prisma P2028 errors under concurrent login bursts or cold pool checkout
 * when Prisma's default 2000ms maxWait is exceeded.
 */
export const LOGIN_RATE_LIMIT_TX_OPTIONS = {
  maxWait: 10_000,
  timeout: 10_000,
} as const;

export class PrismaAuthRepository implements AuthRepository {
  private readonly prisma: PrismaClient;

  constructor(prisma: PrismaClient) {
    this.prisma = prisma;
  }

  public async findUserByNormalizedEmail(emailNormalized: string): Promise<AuthUserRecord | null> {
    const row = await this.prisma.user.findUnique({
      where: { emailNormalized },
    });

    if (!row) {
      return null;
    }

    return {
      id: row.id,
      email: row.email,
      emailNormalized: row.emailNormalized,
      passwordHash: row.passwordHash,
      status: row.status,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  public async findPrimaryMembershipForUser(userId: string): Promise<{
    readonly membership: AuthMembershipRecord;
    readonly workspace: AuthWorkspaceRecord;
  } | null> {
    const row = await this.prisma.workspaceMember.findFirst({
      where: { userId },
      orderBy: { createdAt: "asc" },
      include: { workspace: true },
    });

    if (!row) {
      return null;
    }

    return {
      membership: {
        workspaceId: row.workspaceId,
        userId: row.userId,
        role: row.role,
        geminiConsentAt: row.geminiConsentAt,
        geminiConsentRevokedAt: row.geminiConsentRevokedAt,
        geminiConsentPolicyVersion: row.geminiConsentPolicyVersion,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      },
      workspace: {
        id: row.workspace.id,
        name: row.workspace.name,
        isDemo: row.workspace.isDemo,
        demoSessionId: row.workspace.demoSessionId,
        resetEpoch: row.workspace.resetEpoch,
        resetState: row.workspace.resetState,
        createdAt: row.workspace.createdAt,
        updatedAt: row.workspace.updatedAt,
      },
    };
  }

  /**
   * Tenant-scoped workspace lookup: always predicates on the caller's trusted workspaceId.
   * Any foreign workspace ID returns null so the service layer responds with 404 NOT_FOUND.
   */
  public async findWorkspaceForActor(
    workspaceId: string,
    targetWorkspaceId: string,
  ): Promise<AuthWorkspaceRecord | null> {
    if (workspaceId !== targetWorkspaceId) {
      return null;
    }

    const row = await this.prisma.workspace.findFirst({
      where: { id: workspaceId },
    });

    if (!row) {
      return null;
    }

    return {
      id: row.id,
      name: row.name,
      isDemo: row.isDemo,
      demoSessionId: row.demoSessionId,
      resetEpoch: row.resetEpoch,
      resetState: row.resetState,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  public async createSession(input: CreateSessionInput): Promise<AuthSessionRecord> {
    const row = await this.prisma.session.create({
      data: {
        workspaceId: input.workspaceId,
        userId: input.userId,
        tokenHash: input.tokenHash,
        csrfTokenHash: input.csrfTokenHash,
        idleExpiresAt: input.idleExpiresAt,
        expiresAt: input.expiresAt,
        lastSeenAt: input.lastSeenAt,
      },
    });

    return {
      id: row.id,
      workspaceId: row.workspaceId,
      userId: row.userId,
      tokenHash: row.tokenHash,
      csrfTokenHash: row.csrfTokenHash,
      idleExpiresAt: row.idleExpiresAt,
      expiresAt: row.expiresAt,
      revokedAt: row.revokedAt,
      lastSeenAt: row.lastSeenAt,
      createdAt: row.createdAt,
    };
  }

  /**
   * Explicitly excludes user.passwordHash from authenticated session queries (least-data principle).
   */
  public async findSessionWithActorByTokenHash(
    tokenHash: string,
  ): Promise<SessionWithActorRecords | null> {
    const row = await this.prisma.session.findUnique({
      where: { tokenHash },
      select: {
        id: true,
        workspaceId: true,
        userId: true,
        tokenHash: true,
        csrfTokenHash: true,
        idleExpiresAt: true,
        expiresAt: true,
        revokedAt: true,
        lastSeenAt: true,
        createdAt: true,
        membership: {
          select: {
            workspaceId: true,
            userId: true,
            role: true,
            geminiConsentAt: true,
            geminiConsentRevokedAt: true,
            geminiConsentPolicyVersion: true,
            createdAt: true,
            updatedAt: true,
            user: {
              select: {
                id: true,
                email: true,
                emailNormalized: true,
                status: true,
                createdAt: true,
                updatedAt: true,
              },
            },
            workspace: {
              select: {
                id: true,
                name: true,
                isDemo: true,
                demoSessionId: true,
                resetEpoch: true,
                resetState: true,
                createdAt: true,
                updatedAt: true,
              },
            },
          },
        },
      },
    });

    if (!row) {
      return null;
    }

    return {
      session: {
        id: row.id,
        workspaceId: row.workspaceId,
        userId: row.userId,
        tokenHash: row.tokenHash,
        csrfTokenHash: row.csrfTokenHash,
        idleExpiresAt: row.idleExpiresAt,
        expiresAt: row.expiresAt,
        revokedAt: row.revokedAt,
        lastSeenAt: row.lastSeenAt,
        createdAt: row.createdAt,
      },
      user: {
        id: row.membership.user.id,
        email: row.membership.user.email,
        emailNormalized: row.membership.user.emailNormalized,
        passwordHash: null,
        status: row.membership.user.status,
        createdAt: row.membership.user.createdAt,
        updatedAt: row.membership.user.updatedAt,
      },
      workspace: {
        id: row.membership.workspace.id,
        name: row.membership.workspace.name,
        isDemo: row.membership.workspace.isDemo,
        demoSessionId: row.membership.workspace.demoSessionId,
        resetEpoch: row.membership.workspace.resetEpoch,
        resetState: row.membership.workspace.resetState,
        createdAt: row.membership.workspace.createdAt,
        updatedAt: row.membership.workspace.updatedAt,
      },
      membership: {
        workspaceId: row.membership.workspaceId,
        userId: row.membership.userId,
        role: row.membership.role,
        geminiConsentAt: row.membership.geminiConsentAt,
        geminiConsentRevokedAt: row.membership.geminiConsentRevokedAt,
        geminiConsentPolicyVersion: row.membership.geminiConsentPolicyVersion,
        createdAt: row.membership.createdAt,
        updatedAt: row.membership.updatedAt,
      },
    };
  }

  public async touchSessionIdleExpiry(
    workspaceId: string,
    sessionId: string,
    lastSeenAt: Date,
    idleExpiresAt: Date,
  ): Promise<void> {
    await this.prisma.session.updateMany({
      where: {
        workspaceId,
        id: sessionId,
        revokedAt: null,
      },
      data: {
        lastSeenAt,
        idleExpiresAt,
      },
    });
  }

  public async revokeSession(
    workspaceId: string,
    sessionId: string,
    revokedAt: Date,
  ): Promise<void> {
    await this.prisma.session.updateMany({
      where: {
        workspaceId,
        id: sessionId,
        revokedAt: null,
      },
      data: {
        revokedAt,
      },
    });
  }

  public async revokeSessionByTokenHash(tokenHash: string, revokedAt: Date): Promise<void> {
    await this.prisma.session.updateMany({
      where: {
        tokenHash,
        revokedAt: null,
      },
      data: {
        revokedAt,
      },
    });
  }

  /**
   * Atomically evaluates and consumes a login rate-limit slot across all specified buckets
   * inside a single PostgreSQL transaction using deterministic key ordering + SELECT ... FOR UPDATE.
   *
   * Eliminates both check-to-verify TOCTOU bursts and read-modify-write lost updates.
   */
  public async consumeLoginRateLimitBuckets(
    buckets: readonly LoginRateLimitBucketSpec[],
    now: Date,
  ): Promise<LoginRateLimitConsumptionResult> {
    if (buckets.length === 0) {
      return {
        allowed: true,
        blockedByBucket: null,
        newlyLockedBuckets: [],
        retryAfterSec: 0,
      };
    }

    // Sort by deterministic code-point order to guarantee deadlock-free lock acquisition across locales.
    const sortedBuckets = [...buckets].sort((a, b) =>
      a.rateKey < b.rateKey ? -1 : a.rateKey > b.rateKey ? 1 : 0,
    );

    return this.prisma.$transaction(async (tx) => {
      const lockedRows = new Map<string, LockedRateLimitRow>();

      for (const bucket of sortedBuckets) {
        // Atomic upsert + row lock in a single statement: immune to concurrent DELETE races.
        const rows = await tx.$queryRaw<LockedRateLimitRow[]>(
          Prisma.sql`
            INSERT INTO "login_rate_limits" ("rate_key", "failed_count", "window_started_at", "locked_until", "updated_at")
            VALUES (${bucket.rateKey}, 0, ${now}, NULL, ${now})
            ON CONFLICT ("rate_key") DO UPDATE
              SET "updated_at" = "login_rate_limits"."updated_at"
            RETURNING "rate_key", "failed_count", "window_started_at", "locked_until"
          `,
        );

        const lockedRow = rows[0];
        if (lockedRow) {
          lockedRows.set(bucket.rateKey, lockedRow);
        }
      }

      // First pass: if ANY bucket is already actively locked, reject without mutating counters.
      let maxRetryAfterSec = 0;
      let blockedByBucket: LoginRateLimitBucketSpec["bucketType"] | null = null;

      for (const bucket of sortedBuckets) {
        const row = lockedRows.get(bucket.rateKey);
        if (row?.locked_until && row.locked_until.getTime() > now.getTime()) {
          const remainingSec = Math.ceil((row.locked_until.getTime() - now.getTime()) / 1000);
          if (remainingSec > maxRetryAfterSec) {
            maxRetryAfterSec = remainingSec;
            blockedByBucket = bucket.bucketType;
          }
        }
      }

      if (maxRetryAfterSec > 0) {
        return {
          allowed: false,
          blockedByBucket,
          newlyLockedBuckets: [],
          retryAfterSec: maxRetryAfterSec,
        };
      }

      // Second pass: atomically increment each bucket and set locked_until when threshold is reached.
      const newlyLockedBuckets: LoginRateLimitBucketSpec["bucketType"][] = [];
      let newlyLockedRetrySec = 0;

      for (const bucket of sortedBuckets) {
        const row = lockedRows.get(bucket.rateKey);
        const lockExpired =
          row?.locked_until !== null &&
          row?.locked_until !== undefined &&
          row.locked_until.getTime() <= now.getTime();
        const windowExpired =
          !row ||
          row.failed_count === 0 ||
          now.getTime() - row.window_started_at.getTime() >= bucket.windowMs;

        const nextCount = lockExpired || windowExpired ? 1 : row.failed_count + 1;
        const nextWindowStart = lockExpired || windowExpired ? now : row.window_started_at;
        const shouldLock = nextCount >= bucket.maxAttempts;
        const nextLockedUntil = shouldLock ? new Date(now.getTime() + bucket.lockoutMs) : null;

        await tx.$executeRaw(
          Prisma.sql`
            UPDATE "login_rate_limits"
            SET
              "failed_count" = ${nextCount},
              "window_started_at" = ${nextWindowStart},
              "locked_until" = ${nextLockedUntil},
              "updated_at" = ${now}
            WHERE "rate_key" = ${bucket.rateKey}
          `,
        );

        if (shouldLock && nextLockedUntil) {
          newlyLockedBuckets.push(bucket.bucketType);
          const lockSec = Math.ceil((nextLockedUntil.getTime() - now.getTime()) / 1000);
          if (lockSec > newlyLockedRetrySec) {
            newlyLockedRetrySec = lockSec;
          }
        }
      }

      return {
        allowed: true,
        blockedByBucket: null,
        newlyLockedBuckets,
        retryAfterSec: newlyLockedRetrySec,
      };
    }, LOGIN_RATE_LIMIT_TX_OPTIONS);
  }

  public async refundLoginRateLimitBucket(
    rateKey: string,
    maxAttempts: number,
    now: Date,
  ): Promise<void> {
    await this.prisma.$executeRaw(
      Prisma.sql`
        UPDATE "login_rate_limits"
        SET
          "failed_count" = GREATEST("failed_count" - 1, 0),
          "locked_until" = CASE
            WHEN GREATEST("failed_count" - 1, 0) < ${maxAttempts} THEN NULL
            ELSE "locked_until"
          END,
          "updated_at" = ${now}
        WHERE "rate_key" = ${rateKey}
      `,
    );
  }

  public async clearLoginRateLimit(rateKey: string): Promise<void> {
    await this.prisma.loginRateLimit.deleteMany({
      where: { rateKey },
    });
  }
}
