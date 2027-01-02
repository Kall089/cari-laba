import { randomUUID } from "node:crypto";

import {
  DEMO_RESET_LEASE_DURATION_MS,
  demoResetOutboxPayloadSchema,
  isAppError,
  isDemoResetDeadlineExceeded,
  type ClaimedDemoResetContext,
  type DemoResetProviderAckSnapshot,
  type DemoResetProviderReadBackSnapshot,
  type DemoResetProviderStageState,
  type DemoResetSimulatorPort,
  type DemoResetWorkerPersistencePort,
  type ProviderCode,
} from "@carilaba/domain";

import { logWorkerEvent } from "../logger.ts";

export interface DemoResetProcessorOptions {
  readonly repo: DemoResetWorkerPersistencePort;
  readonly simulator: DemoResetSimulatorPort;
  readonly leaseDurationMs?: number;
  readonly now?: () => Date;
}

export type DemoResetJobOutcome =
  | { readonly status: "INVALID_PAYLOAD" }
  | { readonly status: "NOT_FOUND" }
  | { readonly status: "ALREADY_TERMINAL_OR_LEASED"; readonly currentStatus: string }
  | { readonly status: "COMPLETED" }
  | { readonly status: "DEFERRED_RETRY" }
  | { readonly status: "RESET_FAILED" }
  | { readonly status: "LEASE_LOST" };

interface ProviderStageEntry {
  readonly provider: ProviderCode;
  readonly initialState: DemoResetProviderStageState;
  readonly persistedAck: DemoResetProviderAckSnapshot | null;
  readonly connectionId: string | null;
}

const NON_RETRYABLE_DEMO_RESET_ERROR_CODES = new Set([
  "RESET_EPOCH_MISMATCH",
  "IDEMPOTENCY_CONFLICT",
  "VALIDATION_ERROR",
  "CAPABILITY_UNAVAILABLE",
  "FORBIDDEN",
  "UNAUTHENTICATED",
  "NOT_FOUND",
  "CONFLICT",
]);

function toSafeNumberEpoch(epoch: bigint): number {
  const num = Number(epoch);
  if (!Number.isSafeInteger(num) || num < 0) {
    throw new Error("resetEpoch di luar rentang integer aman.");
  }
  return num;
}

function computeExtendedLeaseUntil(deadlineAt: Date, now: Date, leaseDurationMs: number): Date {
  return new Date(Math.min(deadlineAt.getTime(), now.getTime() + Math.max(5_000, leaseDurationMs)));
}

/**
 * Durable Phase Two Demo Reset Processor (`T-CORE-14-BE`, `ADR-014`).
 *
 * Guarantees:
 * - Runs on the existing CORE-11 persistent BullMQ worker (`price-execution` queue).
 * - Never holds PostgreSQL locks across outbound Simulator HTTP calls.
 * - Executes Simulator A and Simulator B resets independently & resumably (re-using persisted ACKs).
 * - Enforces authoritative read-back digest verification before finalization.
 * - Never reactivates workspace on partial/digest failure; enforces 120s deadline -> `RESET_FAILED`.
 */
export class DemoResetProcessor {
  private readonly repo: DemoResetWorkerPersistencePort;
  private readonly simulator: DemoResetSimulatorPort;
  private readonly leaseDurationMs: number;
  private readonly now: () => Date;

  constructor(options: DemoResetProcessorOptions) {
    this.repo = options.repo;
    this.simulator = options.simulator;
    this.leaseDurationMs = options.leaseDurationMs ?? DEMO_RESET_LEASE_DURATION_MS;
    this.now = options.now ?? (() => new Date());
  }

  public async processJobData(rawJobData: unknown): Promise<DemoResetJobOutcome> {
    const parsed = demoResetOutboxPayloadSchema.safeParse(rawJobData);
    if (!parsed.success) {
      logWorkerEvent({
        level: "warn",
        event: "demo_reset_job_invalid_payload",
        errorCode: "VALIDATION_ERROR",
      });
      return { status: "INVALID_PAYLOAD" };
    }

    const { eventId, demoResetId } = parsed.data;
    const correlationId = randomUUID();

    const claim = await this.repo.claimDemoResetForProcessing({
      demoResetId,
      leaseDurationMs: this.leaseDurationMs,
      correlationId,
      now: this.now(),
    });

    if (claim.outcome === "NOT_FOUND") {
      return { status: "NOT_FOUND" };
    }

    if (claim.outcome === "ALREADY_TERMINAL_OR_LEASED") {
      return { status: "ALREADY_TERMINAL_OR_LEASED", currentStatus: claim.status };
    }

    if (claim.outcome === "DEADLINE_EXCEEDED") {
      logWorkerEvent({
        level: "warn",
        event: "demo_reset_deadline_exceeded_before_claim",
        correlationId,
        eventId,
      });
      return { status: "RESET_FAILED" };
    }

    const resolvedCorrelationId = claim.context.correlationId || correlationId;
    return this.executeClaimedReset(claim.context, resolvedCorrelationId, eventId);
  }

  private async executeClaimedReset(
    ctx: ClaimedDemoResetContext,
    correlationId: string,
    eventId: string,
  ): Promise<DemoResetJobOutcome> {
    const previousEpochNum = toSafeNumberEpoch(ctx.previousEpoch);
    const targetEpochNum = toSafeNumberEpoch(ctx.targetEpoch);

    const entries: readonly ProviderStageEntry[] = [
      {
        provider: "simulator-a",
        initialState: ctx.simulatorAState,
        persistedAck: ctx.simulatorAAck,
        connectionId: ctx.simulatorAConnectionId,
      },
      {
        provider: "simulator-b",
        initialState: ctx.simulatorBState,
        persistedAck: ctx.simulatorBAck,
        connectionId: ctx.simulatorBConnectionId,
      },
    ];

    const activeEntries = entries.filter((e) => e.initialState !== "SKIPPED");
    const ackByProvider = new Map<ProviderCode, DemoResetProviderAckSnapshot>();
    for (const entry of activeEntries) {
      if (entry.persistedAck) {
        ackByProvider.set(entry.provider, entry.persistedAck);
      }
    }

    let currentProvider: ProviderCode | undefined;

    try {
      // Stage 1: Execute Simulator POST /reset for every active provider not yet ACKED/VERIFIED
      for (const entry of activeEntries) {
        currentProvider = entry.provider;
        if (entry.initialState === "ACKED" || entry.initialState === "VERIFIED") {
          if (ackByProvider.has(entry.provider)) {
            continue;
          }
        }

        const beforeResetNow = this.now();
        if (isDemoResetDeadlineExceeded(ctx.deadlineAt, beforeResetNow)) {
          await this.repo.markDemoResetFailed({
            workspaceId: ctx.workspaceId,
            demoResetId: ctx.id,
            leaseToken: ctx.leaseToken,
            failedProvider: entry.provider,
            errorCode: "RESET_FAILED",
            errorMessageSafe: "Reset demo melewati batas waktu 120 detik sebelum reset simulator.",
            correlationId,
            now: beforeResetNow,
          });
          return { status: "RESET_FAILED" };
        }

        const ack = await this.simulator.resetWorkspace(
          {
            workspaceId: ctx.workspaceId,
            provider: entry.provider,
            resetEpoch: previousEpochNum,
            correlationId,
          },
          {
            resetId: ctx.resetId,
            expectedEpoch: previousEpochNum,
            newEpoch: targetEpochNum,
          },
        );

        if (
          ack.resetEpoch !== targetEpochNum ||
          ack.faultMode !== "NORMAL" ||
          !/^[0-9a-f]{64}$/.test(ack.fixtureDigest)
        ) {
          await this.repo.markDemoResetFailed({
            workspaceId: ctx.workspaceId,
            demoResetId: ctx.id,
            leaseToken: ctx.leaseToken,
            failedProvider: entry.provider,
            errorCode: "PROVIDER_UNAVAILABLE",
            errorMessageSafe: "Respons reset simulator tidak valid atau tidak normal.",
            correlationId,
            now: this.now(),
          });
          return { status: "RESET_FAILED" };
        }

        const ackNow = this.now();
        const recorded = await this.repo.recordProviderResetAck({
          workspaceId: ctx.workspaceId,
          demoResetId: ctx.id,
          leaseToken: ctx.leaseToken,
          provider: entry.provider,
          ack,
          extendedLeaseUntil: computeExtendedLeaseUntil(
            ctx.deadlineAt,
            ackNow,
            this.leaseDurationMs,
          ),
          now: ackNow,
        });
        if (!recorded) {
          return { status: "LEASE_LOST" };
        }

        ackByProvider.set(entry.provider, ack);
      }

      // Stage 2: Authoritative read-back + canonical SHA-256 fixtureDigest verification
      const providerSnapshots: DemoResetProviderReadBackSnapshot[] = [];

      for (const entry of activeEntries) {
        currentProvider = entry.provider;
        const ack = ackByProvider.get(entry.provider);
        if (!ack || !entry.connectionId) {
          await this.repo.markDemoResetFailed({
            workspaceId: ctx.workspaceId,
            demoResetId: ctx.id,
            leaseToken: ctx.leaseToken,
            failedProvider: entry.provider,
            errorCode: "INTERNAL_ERROR",
            errorMessageSafe:
              "Metadata ACK atau koneksi simulator tidak ditemukan saat verifikasi.",
            correlationId,
            now: this.now(),
          });
          return { status: "RESET_FAILED" };
        }

        const beforeRbNow = this.now();
        if (isDemoResetDeadlineExceeded(ctx.deadlineAt, beforeRbNow)) {
          await this.repo.markDemoResetFailed({
            workspaceId: ctx.workspaceId,
            demoResetId: ctx.id,
            leaseToken: ctx.leaseToken,
            failedProvider: entry.provider,
            errorCode: "RESET_FAILED",
            errorMessageSafe:
              "Reset demo melewati batas waktu 120 detik sebelum read-back selesai.",
            correlationId,
            now: beforeRbNow,
          });
          return { status: "RESET_FAILED" };
        }

        const readBack = await this.simulator.verifyResetReadBack(
          {
            workspaceId: ctx.workspaceId,
            provider: entry.provider,
            resetEpoch: targetEpochNum,
            correlationId,
          },
          {
            resetEpoch: targetEpochNum,
            expectedDigest: ack.fixtureDigest,
            expectedListingCount: ack.listingCount,
            fixtureVersion: ack.fixtureVersion,
          },
        );

        const digestMatches =
          readBack.verified &&
          readBack.observedResetEpoch === targetEpochNum &&
          readBack.computedDigest === ack.fixtureDigest &&
          readBack.observedListingCount === ack.listingCount;

        if (!digestMatches) {
          await this.repo.markDemoResetFailed({
            workspaceId: ctx.workspaceId,
            demoResetId: ctx.id,
            leaseToken: ctx.leaseToken,
            failedProvider: entry.provider,
            errorCode: "RESET_FAILED",
            errorMessageSafe: "Verifikasi read-back simulator tidak cocok dengan digest baseline.",
            correlationId,
            now: this.now(),
          });
          return { status: "RESET_FAILED" };
        }

        if (entry.initialState !== "VERIFIED") {
          const rbNow = this.now();
          const recorded = await this.repo.recordProviderReadBackVerified({
            workspaceId: ctx.workspaceId,
            demoResetId: ctx.id,
            leaseToken: ctx.leaseToken,
            provider: entry.provider,
            verificationSummary: {
              resetEpoch: readBack.observedResetEpoch,
              listingCount: readBack.observedListingCount,
              fixtureDigest: readBack.computedDigest,
              verifiedAt: rbNow.toISOString(),
            },
            extendedLeaseUntil: computeExtendedLeaseUntil(
              ctx.deadlineAt,
              rbNow,
              this.leaseDurationMs,
            ),
            now: rbNow,
          });
          if (!recorded) {
            return { status: "LEASE_LOST" };
          }
        }

        providerSnapshots.push({
          provider: entry.provider,
          connectionId: entry.connectionId,
          resetEpoch: readBack.observedResetEpoch,
          listingCount: readBack.observedListingCount,
          fixtureVersion: ack.fixtureVersion,
          fixtureDigest: readBack.computedDigest,
          observedAt: readBack.observedAt,
          listings: readBack.listings,
        });
      }

      // Stage 3: Finalize snapshot sync, release old-epoch reservations, reactivate workspace
      const finalizeNow = this.now();
      if (isDemoResetDeadlineExceeded(ctx.deadlineAt, finalizeNow)) {
        await this.repo.markDemoResetFailed({
          workspaceId: ctx.workspaceId,
          demoResetId: ctx.id,
          leaseToken: ctx.leaseToken,
          errorCode: "RESET_FAILED",
          errorMessageSafe: "Reset demo melewati batas waktu 120 detik sebelum finalisasi.",
          correlationId,
          now: finalizeNow,
        });
        return { status: "RESET_FAILED" };
      }

      const finalized = await this.repo.finalizeDemoResetSuccess({
        workspaceId: ctx.workspaceId,
        demoResetId: ctx.id,
        leaseToken: ctx.leaseToken,
        providerSnapshots,
        correlationId,
        now: finalizeNow,
      });

      if (!finalized) {
        return { status: "LEASE_LOST" };
      }

      logWorkerEvent({
        event: "demo_reset_completed",
        correlationId,
        workspaceId: ctx.workspaceId,
        eventId,
        metadata: {
          resetId: ctx.resetId,
          targetEpoch: targetEpochNum,
          providersVerified: providerSnapshots.map((p) => p.provider),
        },
      });
      return { status: "COMPLETED" };
    } catch (error) {
      const failNow = this.now();
      const errorCode = isAppError(error) ? error.code : "PROVIDER_UNAVAILABLE";
      const errorMessageSafe = isAppError(error)
        ? error.message
        : "Gagal menghubungi layanan simulator saat mereset workspace demo.";
      const deadlineExceeded = isDemoResetDeadlineExceeded(ctx.deadlineAt, failNow);

      if (deadlineExceeded || NON_RETRYABLE_DEMO_RESET_ERROR_CODES.has(errorCode)) {
        await this.repo.markDemoResetFailed({
          workspaceId: ctx.workspaceId,
          demoResetId: ctx.id,
          leaseToken: ctx.leaseToken,
          ...(currentProvider ? { failedProvider: currentProvider } : {}),
          errorCode: deadlineExceeded ? "RESET_FAILED" : errorCode,
          errorMessageSafe,
          correlationId,
          now: failNow,
        });
        return { status: "RESET_FAILED" };
      }

      await this.repo.releaseDemoResetLeaseForRetry({
        workspaceId: ctx.workspaceId,
        demoResetId: ctx.id,
        leaseToken: ctx.leaseToken,
        errorCode,
        errorMessageSafe,
        now: failNow,
      });

      logWorkerEvent({
        level: "warn",
        event: "demo_reset_deferred_for_retry",
        correlationId,
        workspaceId: ctx.workspaceId,
        eventId,
        errorCode,
        metadata: {
          resetId: ctx.resetId,
          provider: currentProvider ?? null,
        },
      });
      return { status: "DEFERRED_RETRY" };
    }
  }
}
