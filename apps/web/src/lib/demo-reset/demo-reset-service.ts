import {
  AppError,
  assertOwnerRole,
  DEMO_RESET_RATE_LIMIT_MAX,
  DEMO_RESET_RATE_LIMIT_WINDOW_MS,
  toDemoResetAcceptedResponse,
  toDemoResetStatusResponse,
  type ActorContext,
  type DemoResetAcceptedResponseDto,
  type DemoResetPersistencePort,
  type DemoResetRequestDto,
  type DemoResetStatusResponseDto,
} from "@carilaba/domain";

import { logSecurityEvent } from "@/lib/security/logger";

export interface DemoResetServiceOptions {
  readonly demoResetRepo: DemoResetPersistencePort;
  readonly now?: () => Date;
  readonly rateLimitMax?: number;
  readonly rateLimitWindowMs?: number;
}

export interface InitiateDemoResetContext {
  readonly correlationId: string;
  readonly idempotencyKey?: string | null;
}

/**
 * Application service for CORE-14 Two-Phase Demo Workspace Reset (`ADR-014`, `T-CORE-14-BE`).
 *
 * Enforces owner + demo workspace authorization, `Idempotency-Key` consistency,
 * persistent PostgreSQL rate limiting (`RATE_LIMITED`), and safe DTO projection.
 */
export class DemoResetService {
  private readonly demoResetRepo: DemoResetPersistencePort;
  private readonly now: () => Date;
  private readonly rateLimitMax: number;
  private readonly rateLimitWindowMs: number;

  constructor(options: DemoResetServiceOptions) {
    this.demoResetRepo = options.demoResetRepo;
    this.now = options.now ?? (() => new Date());
    this.rateLimitMax = options.rateLimitMax ?? DEMO_RESET_RATE_LIMIT_MAX;
    this.rateLimitWindowMs = options.rateLimitWindowMs ?? DEMO_RESET_RATE_LIMIT_WINDOW_MS;
  }

  public async initiateOrResumeReset(
    actor: ActorContext,
    body: DemoResetRequestDto,
    options: InitiateDemoResetContext,
  ): Promise<DemoResetAcceptedResponseDto> {
    assertOwnerRole(actor);

    if (!actor.isDemoWorkspace) {
      throw new AppError({
        code: "FORBIDDEN",
        message: "Fitur reset demo hanya berlaku untuk workspace demo.",
      });
    }

    if (options.idempotencyKey && options.idempotencyKey !== body.resetId) {
      throw new AppError({
        code: "IDEMPOTENCY_CONFLICT",
        message: "Header Idempotency-Key harus sama dengan resetId pada payload.",
      });
    }

    const now = this.now();
    const existing = await this.demoResetRepo.getResetStatus(actor.workspaceId, body.resetId, now);

    if (!existing) {
      const rateLimit = await this.demoResetRepo.consumeResetRateLimit(
        actor.workspaceId,
        now,
        this.rateLimitMax,
        this.rateLimitWindowMs,
      );

      if (!rateLimit.allowed) {
        logSecurityEvent({
          event: "demo_reset_rate_limited",
          level: "warn",
          requestId: options.correlationId,
          userId: actor.userId,
          workspaceId: actor.workspaceId,
          sessionId: actor.sessionId,
          errorCode: "RATE_LIMITED",
          metadata: {
            count: rateLimit.count,
            limit: rateLimit.limit,
            retryAfterSeconds: rateLimit.retryAfterSeconds,
          },
        });
        throw new AppError({
          code: "RATE_LIMITED",
          message: "Terlalu banyak permintaan reset demo. Coba lagi beberapa saat.",
          retryAfter: rateLimit.retryAfterSeconds,
        });
      }
    }

    const result = await this.demoResetRepo.initiateOrResumeReset({
      workspaceId: actor.workspaceId,
      requestedByUserId: actor.userId,
      resetId: body.resetId,
      correlationId: options.correlationId,
      now,
    });

    const eventName = result.wasCreated
      ? "demo_reset_initiated"
      : result.resumed
        ? "demo_reset_resumed"
        : "demo_reset_replayed";

    logSecurityEvent({
      event: eventName,
      level: "info",
      requestId: options.correlationId,
      userId: actor.userId,
      workspaceId: actor.workspaceId,
      sessionId: actor.sessionId,
      metadata: {
        resetId: result.record.resetId,
        status: result.record.status,
        targetEpoch: result.record.targetEpoch.toString(10),
        wasCreated: result.wasCreated,
        resumed: result.resumed,
      },
    });

    return toDemoResetAcceptedResponse(result.record);
  }

  public async getResetStatus(
    actor: ActorContext,
    resetId: string,
  ): Promise<DemoResetStatusResponseDto> {
    assertOwnerRole(actor);

    if (!actor.isDemoWorkspace) {
      throw new AppError({
        code: "FORBIDDEN",
        message: "Fitur reset demo hanya berlaku untuk workspace demo.",
      });
    }

    const record = await this.demoResetRepo.getResetStatus(actor.workspaceId, resetId, this.now());
    if (!record) {
      throw new AppError({
        code: "NOT_FOUND",
        message: "Status reset demo tidak ditemukan.",
      });
    }

    return toDemoResetStatusResponse(record);
  }
}
