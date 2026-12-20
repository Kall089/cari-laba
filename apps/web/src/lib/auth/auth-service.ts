import {
  AppError,
  assertOwnerRole,
  assertWorkspaceOwnership,
  normalizeEmail,
  toMeResponseDto,
  type ActorContext,
  type AuthRepository,
  type AuthSessionRecord,
  type AuthWorkspaceRecord,
  type MeResponseDto,
} from "@carilaba/domain";

import { logSecurityEvent } from "../security/logger";
import { DUMMY_SCRYPT_HASH, verifyPassword } from "../security/password";
import {
  buildLoginRateLimitBuckets,
  reserveLoginRateLimitSlot,
  resetLoginRateLimitsOnSuccess,
} from "../security/rate-limit";
import {
  deriveCsrfToken,
  generateOpaqueToken,
  hashToken,
  timingSafeEqualStrings,
} from "../security/tokens";

export const SESSION_IDLE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const SESSION_ABSOLUTE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const SESSION_TOUCH_INTERVAL_MS = 5 * 60 * 1000;

export interface AuthServiceOptions {
  readonly repository: AuthRepository;
  readonly sessionSecret: string;
  readonly now?: () => Date;
}

export interface LoginResult {
  readonly actor: ActorContext;
  readonly session: AuthSessionRecord;
  readonly rawSessionToken: string;
  readonly csrfToken: string;
  readonly me: MeResponseDto;
}

export interface ResolvedSessionResult {
  readonly actor: ActorContext;
  readonly session: AuthSessionRecord;
  readonly csrfToken: string;
}

const INVALID_CREDENTIALS_MESSAGE = "Email atau password tidak valid.";

export class AuthService {
  private readonly repository: AuthRepository;
  private readonly sessionSecret: string;
  private readonly now: () => Date;

  constructor(options: AuthServiceOptions) {
    this.repository = options.repository;
    this.sessionSecret = options.sessionSecret;
    this.now = options.now ?? (() => new Date());
  }

  public async login(input: {
    readonly email: string;
    readonly password: string;
    readonly ipSignal: string;
    readonly requestId: string;
  }): Promise<LoginResult> {
    const currentTime = this.now();
    const emailNormalized = normalizeEmail(input.email);
    const rateBuckets = buildLoginRateLimitBuckets(emailNormalized, input.ipSignal);

    // Atomically reserve a login attempt slot BEFORE password verification to prevent
    // TOCTOU burst bypasses and counter lost-updates under concurrency.
    const reservation = await reserveLoginRateLimitSlot(
      this.repository,
      rateBuckets,
      currentTime,
      input.requestId,
    );

    const user = await this.repository.findUserByNormalizedEmail(emailNormalized);

    if (!user || !user.passwordHash || user.status !== "ACTIVE") {
      // Equalize timing to avoid revealing whether an email exists.
      await verifyPassword(input.password, DUMMY_SCRYPT_HASH);

      logSecurityEvent({
        event: "auth_login_failed",
        level: "warn",
        requestId: input.requestId,
        errorCode: "UNAUTHENTICATED",
      });

      if (reservation.newlyLockedBuckets.length > 0) {
        logSecurityEvent({
          event: "AUTH_LOCKOUT",
          level: "warn",
          requestId: input.requestId,
          errorCode: "RATE_LIMITED",
          metadata: {
            lockedBuckets: reservation.newlyLockedBuckets,
          },
        });
      }

      throw new AppError({
        code: "UNAUTHENTICATED",
        message: INVALID_CREDENTIALS_MESSAGE,
      });
    }

    const passwordValid = await verifyPassword(input.password, user.passwordHash);
    if (!passwordValid) {
      logSecurityEvent({
        event: "auth_login_failed",
        level: "warn",
        requestId: input.requestId,
        userId: user.id,
        errorCode: "UNAUTHENTICATED",
      });

      if (reservation.newlyLockedBuckets.length > 0) {
        logSecurityEvent({
          event: "AUTH_LOCKOUT",
          level: "warn",
          requestId: input.requestId,
          userId: user.id,
          errorCode: "RATE_LIMITED",
          metadata: {
            lockedBuckets: reservation.newlyLockedBuckets,
          },
        });
      }

      throw new AppError({
        code: "UNAUTHENTICATED",
        message: INVALID_CREDENTIALS_MESSAGE,
      });
    }

    const membershipWithWorkspace = await this.repository.findPrimaryMembershipForUser(user.id);
    if (!membershipWithWorkspace) {
      logSecurityEvent({
        event: "auth_login_no_workspace",
        level: "warn",
        requestId: input.requestId,
        userId: user.id,
        errorCode: "FORBIDDEN",
      });

      throw new AppError({
        code: "FORBIDDEN",
        message: "Akun tidak memiliki workspace aktif yang berwenang.",
      });
    }

    if (membershipWithWorkspace.membership.role !== "OWNER") {
      throw new AppError({
        code: "FORBIDDEN",
        message: "Akses ditolak untuk peran saat ini.",
      });
    }

    await resetLoginRateLimitsOnSuccess(this.repository, rateBuckets, currentTime);

    // Always issue a brand-new opaque session token on login (session rotation).
    const rawSessionToken = generateOpaqueToken();
    const tokenHash = hashToken(rawSessionToken);
    const csrfToken = deriveCsrfToken(tokenHash, this.sessionSecret);
    const csrfTokenHash = hashToken(csrfToken);

    const idleExpiresAt = new Date(currentTime.getTime() + SESSION_IDLE_TTL_MS);
    const expiresAt = new Date(currentTime.getTime() + SESSION_ABSOLUTE_TTL_MS);

    const session = await this.repository.createSession({
      workspaceId: membershipWithWorkspace.workspace.id,
      userId: user.id,
      tokenHash,
      csrfTokenHash,
      idleExpiresAt,
      expiresAt,
      lastSeenAt: currentTime,
    });

    const actor: ActorContext = {
      userId: user.id,
      userEmail: user.email,
      workspaceId: membershipWithWorkspace.workspace.id,
      workspaceName: membershipWithWorkspace.workspace.name,
      isDemoWorkspace: membershipWithWorkspace.workspace.isDemo,
      resetEpoch: membershipWithWorkspace.workspace.resetEpoch,
      resetState: membershipWithWorkspace.workspace.resetState,
      sessionId: session.id,
      role: membershipWithWorkspace.membership.role,
      geminiConsentAt: membershipWithWorkspace.membership.geminiConsentAt,
      geminiConsentRevokedAt: membershipWithWorkspace.membership.geminiConsentRevokedAt,
      geminiConsentPolicyVersion: membershipWithWorkspace.membership.geminiConsentPolicyVersion,
    };

    assertOwnerRole(actor);

    logSecurityEvent({
      event: "auth_login_success",
      level: "info",
      requestId: input.requestId,
      userId: actor.userId,
      workspaceId: actor.workspaceId,
      sessionId: actor.sessionId,
    });

    return {
      actor,
      session,
      rawSessionToken,
      csrfToken,
      me: toMeResponseDto(actor, csrfToken),
    };
  }

  /**
   * Resolves a trusted ActorContext strictly from the server-side PostgreSQL session
   * (SECURITY_PRIVACY.md §5.1, ADR-002).
   */
  public async resolveSession(
    rawSessionToken: string | null,
    options?: { readonly touchSession?: boolean },
  ): Promise<ResolvedSessionResult> {
    if (!rawSessionToken) {
      throw new AppError({
        code: "UNAUTHENTICATED",
        message: "Sesi tidak ditemukan atau sudah berakhir.",
      });
    }

    const currentTime = this.now();
    const tokenHash = hashToken(rawSessionToken);
    const record = await this.repository.findSessionWithActorByTokenHash(tokenHash);

    if (!record) {
      throw new AppError({
        code: "UNAUTHENTICATED",
        message: "Sesi tidak valid atau sudah berakhir.",
      });
    }

    const { session, user, workspace, membership } = record;

    if (session.revokedAt !== null) {
      throw new AppError({
        code: "UNAUTHENTICATED",
        message: "Sesi telah dicabut. Silakan login kembali.",
      });
    }

    const isAbsoluteExpired = currentTime.getTime() >= session.expiresAt.getTime();
    const isIdleExpired = currentTime.getTime() >= session.idleExpiresAt.getTime();
    if (isAbsoluteExpired || isIdleExpired) {
      await this.repository.revokeSession(session.workspaceId, session.id, currentTime);
      throw new AppError({
        code: "UNAUTHENTICATED",
        message: "Sesi sudah kedaluwarsa. Silakan login kembali.",
      });
    }

    if (user.status !== "ACTIVE") {
      await this.repository.revokeSession(session.workspaceId, session.id, currentTime);
      throw new AppError({
        code: "UNAUTHENTICATED",
        message: "Akun tidak aktif.",
      });
    }

    if (membership.workspaceId !== session.workspaceId || membership.userId !== session.userId) {
      throw new AppError({
        code: "FORBIDDEN",
        message: "Keanggotaan workspace tidak valid.",
      });
    }

    const actor: ActorContext = {
      userId: user.id,
      userEmail: user.email,
      workspaceId: workspace.id,
      workspaceName: workspace.name,
      isDemoWorkspace: workspace.isDemo,
      resetEpoch: workspace.resetEpoch,
      resetState: workspace.resetState,
      sessionId: session.id,
      role: membership.role,
      geminiConsentAt: membership.geminiConsentAt,
      geminiConsentRevokedAt: membership.geminiConsentRevokedAt,
      geminiConsentPolicyVersion: membership.geminiConsentPolicyVersion,
    };

    assertOwnerRole(actor);

    const csrfToken = deriveCsrfToken(session.tokenHash, this.sessionSecret);
    if (!timingSafeEqualStrings(hashToken(csrfToken), session.csrfTokenHash)) {
      await this.repository.revokeSession(session.workspaceId, session.id, currentTime);
      throw new AppError({
        code: "UNAUTHENTICATED",
        message: "Sesi tidak valid. Silakan login kembali.",
      });
    }

    if (options?.touchSession !== false) {
      await this.touchSessionIfDue(session, currentTime);
    }

    return {
      actor,
      session,
      csrfToken,
    };
  }

  public async touchSessionIfDue(session: AuthSessionRecord, nowOverride?: Date): Promise<void> {
    const currentTime = nowOverride ?? this.now();
    if (currentTime.getTime() - session.lastSeenAt.getTime() >= SESSION_TOUCH_INTERVAL_MS) {
      const nextIdleMs = Math.min(
        currentTime.getTime() + SESSION_IDLE_TTL_MS,
        session.expiresAt.getTime(),
      );
      await this.repository.touchSessionIdleExpiry(
        session.workspaceId,
        session.id,
        currentTime,
        new Date(nextIdleMs),
      );
    }
  }

  /**
   * Best-effort revocation of a prior session cookie when a user successfully re-authenticates.
   * Safe no-op if the prior token does not match an active session.
   */
  public async revokeSessionByRawToken(
    rawSessionToken: string | null,
    requestId: string,
  ): Promise<void> {
    if (!rawSessionToken) {
      return;
    }

    const tokenHash = hashToken(rawSessionToken);
    await this.repository.revokeSessionByTokenHash(tokenHash, this.now());

    logSecurityEvent({
      event: "auth_previous_session_revoked",
      level: "info",
      requestId,
    });
  }

  public async logout(actor: ActorContext, requestId: string): Promise<void> {
    await this.repository.revokeSession(actor.workspaceId, actor.sessionId, this.now());

    logSecurityEvent({
      event: "auth_logout_success",
      level: "info",
      requestId,
      userId: actor.userId,
      workspaceId: actor.workspaceId,
      sessionId: actor.sessionId,
    });
  }

  /**
   * Tenant-scoped workspace lookup demonstrating ADR-002 cross-tenant 404 anti-enumeration.
   */
  public async getAuthorizedWorkspace(
    actor: ActorContext,
    targetWorkspaceId: string,
  ): Promise<AuthWorkspaceRecord> {
    assertWorkspaceOwnership(actor, targetWorkspaceId);
    const workspace = await this.repository.findWorkspaceForActor(
      actor.workspaceId,
      targetWorkspaceId,
    );
    if (!workspace) {
      throw new AppError({
        code: "NOT_FOUND",
        message: "Resource tidak ditemukan.",
      });
    }
    return workspace;
  }
}
