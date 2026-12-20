import type { UserAccountStatus, WorkspaceResetState, WorkspaceRole } from "./actor-context";

export interface AuthUserRecord {
  readonly id: string;
  readonly email: string;
  readonly emailNormalized: string;
  readonly passwordHash: string | null;
  readonly status: UserAccountStatus;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface AuthWorkspaceRecord {
  readonly id: string;
  readonly name: string;
  readonly isDemo: boolean;
  readonly demoSessionId: string | null;
  readonly resetEpoch: bigint;
  readonly resetState: WorkspaceResetState;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface AuthMembershipRecord {
  readonly workspaceId: string;
  readonly userId: string;
  readonly role: WorkspaceRole;
  readonly geminiConsentAt: Date | null;
  readonly geminiConsentRevokedAt: Date | null;
  readonly geminiConsentPolicyVersion: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface AuthSessionRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly tokenHash: string;
  readonly csrfTokenHash: string;
  readonly idleExpiresAt: Date;
  readonly expiresAt: Date;
  readonly revokedAt: Date | null;
  readonly lastSeenAt: Date;
  readonly createdAt: Date;
}

export interface SessionWithActorRecords {
  readonly session: AuthSessionRecord;
  readonly user: AuthUserRecord;
  readonly workspace: AuthWorkspaceRecord;
  readonly membership: AuthMembershipRecord;
}

export interface LoginRateLimitRecord {
  readonly rateKey: string;
  readonly failedCount: number;
  readonly windowStartedAt: Date;
  readonly lockedUntil: Date | null;
  readonly updatedAt: Date;
}

export interface LoginRateLimitBucketSpec {
  readonly bucketType: "email_ip" | "email" | "ip";
  readonly rateKey: string;
  readonly maxAttempts: number;
  readonly windowMs: number;
  readonly lockoutMs: number;
}

export interface LoginRateLimitConsumptionResult {
  readonly allowed: boolean;
  readonly blockedByBucket: LoginRateLimitBucketSpec["bucketType"] | null;
  readonly newlyLockedBuckets: readonly LoginRateLimitBucketSpec["bucketType"][];
  readonly retryAfterSec: number;
}

export interface CreateSessionInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly tokenHash: string;
  readonly csrfTokenHash: string;
  readonly idleExpiresAt: Date;
  readonly expiresAt: Date;
  readonly lastSeenAt: Date;
}

export interface AuthRepository {
  findUserByNormalizedEmail(emailNormalized: string): Promise<AuthUserRecord | null>;
  findPrimaryMembershipForUser(userId: string): Promise<{
    readonly membership: AuthMembershipRecord;
    readonly workspace: AuthWorkspaceRecord;
  } | null>;
  findWorkspaceForActor(
    workspaceId: string,
    targetWorkspaceId: string,
  ): Promise<AuthWorkspaceRecord | null>;
  createSession(input: CreateSessionInput): Promise<AuthSessionRecord>;
  findSessionWithActorByTokenHash(tokenHash: string): Promise<SessionWithActorRecords | null>;
  touchSessionIdleExpiry(
    workspaceId: string,
    sessionId: string,
    lastSeenAt: Date,
    idleExpiresAt: Date,
  ): Promise<void>;
  revokeSession(workspaceId: string, sessionId: string, revokedAt: Date): Promise<void>;
  revokeSessionByTokenHash(tokenHash: string, revokedAt: Date): Promise<void>;
  consumeLoginRateLimitBuckets(
    buckets: readonly LoginRateLimitBucketSpec[],
    now: Date,
  ): Promise<LoginRateLimitConsumptionResult>;
  refundLoginRateLimitBucket(rateKey: string, maxAttempts: number, now: Date): Promise<void>;
  clearLoginRateLimit(rateKey: string): Promise<void>;
}
