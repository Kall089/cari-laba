import { z } from "zod";

import { providerCodeSchema, type ProviderCode } from "../catalog/catalog-contracts";
import type { ListingStatus, OutboxStatus } from "../enums/domain-enums";
import { AppError } from "../errors/app-error";

/**
 * CORE-14 Demo Workspace Reset, Two-Phase Orchestration & Epoch Fencing contracts
 * (`ADR-014`, `APPROVAL_EXECUTION_SPEC.md §10`, `API_CONTRACTS.md §7.19–7.20`, `SIMULATOR_SPEC.md §9`).
 *
 * Strictly pure domain layer: zero ORM, BullMQ, ioredis, Next.js, or HTTP imports.
 */

export const DEMO_RESET_DEADLINE_MS = 120_000;
export const DEMO_RESET_LEASE_DURATION_MS = 60_000;
export const DEMO_RESET_JOB_NAME = "demo-reset" as const;
export const DEMO_RESET_OUTBOX_EVENT_TYPE = "DEMO_RESET" as const;
export const DEMO_RESET_RATE_LIMIT_MAX = 5;
export const DEMO_RESET_RATE_LIMIT_WINDOW_MS = 60_000;

export const demoResetRequestSchema = z
  .object({
    confirm: z.literal(true),
    resetId: z.string().uuid(),
  })
  .strict();

export type DemoResetRequestDto = z.infer<typeof demoResetRequestSchema>;

export const demoResetIdParamSchema = z.string().uuid();

export const demoResetStatusSchema = z.enum(["RESETTING", "COMPLETED", "RESET_FAILED"]);
export type DemoResetStatus = z.infer<typeof demoResetStatusSchema>;

export const demoResetStageStateSchema = z.enum(["PENDING", "IN_PROGRESS", "COMPLETED", "FAILED"]);
export type DemoResetStageState = z.infer<typeof demoResetStageStateSchema>;

export const demoResetProviderStageStateSchema = z.enum([
  "PENDING",
  "ACKED",
  "VERIFIED",
  "SKIPPED",
  "FAILED",
]);
export type DemoResetProviderStageState = z.infer<typeof demoResetProviderStageStateSchema>;

export const demoResetOutboxPayloadSchema = z
  .object({
    eventId: z.string().uuid(),
    demoResetId: z.string().uuid(),
    resetId: z.string().uuid(),
  })
  .strict();

export type DemoResetOutboxPayload = z.infer<typeof demoResetOutboxPayloadSchema>;

export const demoResetProgressSchema = z
  .object({
    applicationState: demoResetStageStateSchema,
    simulatorState: demoResetStageStateSchema,
    verificationState: demoResetStageStateSchema,
  })
  .strict();

export type DemoResetProgressDto = z.infer<typeof demoResetProgressSchema>;

export const demoResetAcceptedResponseSchema = z
  .object({
    resetId: z.string().uuid(),
    status: demoResetStatusSchema,
    resetEpoch: z.number().int().min(0),
    statusUrl: z.string().min(1),
  })
  .strict();

export type DemoResetAcceptedResponseDto = z.infer<typeof demoResetAcceptedResponseSchema>;

export const demoResetStatusResponseSchema = z
  .object({
    resetId: z.string().uuid(),
    status: demoResetStatusSchema,
    resetEpoch: z.number().int().min(0),
    progress: demoResetProgressSchema,
    errorCode: z.string().nullable().optional(),
    updatedAt: z.string().datetime({ offset: true }),
  })
  .strict();

export type DemoResetStatusResponseDto = z.infer<typeof demoResetStatusResponseSchema>;

export const demoResetProviderAckSnapshotSchema = z
  .object({
    resetId: z.string().min(1),
    provider: providerCodeSchema,
    resetEpoch: z.number().int().min(0),
    faultMode: z.literal("NORMAL"),
    listingCount: z.number().int().min(0),
    fixtureVersion: z.string().min(1),
    fixtureDigest: z.string().regex(/^[0-9a-f]{64}$/),
    providerRequestId: z.string().min(1),
    resetAt: z.string().min(1),
  })
  .strict();

export type DemoResetProviderAckSnapshot = z.infer<typeof demoResetProviderAckSnapshotSchema>;

export interface DemoResetReadBackListingSnapshot {
  readonly externalListingId: string;
  readonly externalVariantId: string | null;
  readonly price: bigint | null;
  readonly stockSnapshot: string | null;
  readonly status: ListingStatus;
}

export interface DemoResetProviderReadBackSnapshot {
  readonly provider: ProviderCode;
  readonly connectionId: string;
  readonly resetEpoch: number;
  readonly listingCount: number;
  readonly fixtureVersion: string;
  readonly fixtureDigest: string;
  readonly observedAt: Date;
  readonly listings: readonly DemoResetReadBackListingSnapshot[];
}

export interface DemoResetRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly resetId: string;
  readonly requestedBy: string | null;
  readonly correlationId: string;
  readonly previousEpoch: bigint;
  readonly targetEpoch: bigint;
  readonly status: DemoResetStatus;
  readonly applicationState: string;
  readonly simulatorAState: DemoResetProviderStageState;
  readonly simulatorBState: DemoResetProviderStageState;
  readonly simulatorAAck: DemoResetProviderAckSnapshot | null;
  readonly simulatorBAck: DemoResetProviderAckSnapshot | null;
  readonly verificationSummary: Readonly<Record<string, unknown>> | null;
  readonly leaseToken: string | null;
  readonly leaseUntil: Date | null;
  readonly deadlineAt: Date;
  readonly errorCode: string | null;
  readonly errorMessageSafe: string | null;
  readonly startedAt: Date;
  readonly completedAt: Date | null;
  readonly failedAt: Date | null;
  readonly updatedAt: Date;
}

export interface InitiateOrResumeResetInput {
  readonly workspaceId: string;
  readonly requestedByUserId: string;
  readonly resetId: string;
  readonly correlationId: string;
  readonly now: Date;
}

export interface InitiateOrResumeResetResult {
  readonly record: DemoResetRecord;
  readonly wasCreated: boolean;
  readonly resumed: boolean;
}

export interface DemoResetRateLimitResult {
  readonly allowed: boolean;
  readonly count: number;
  readonly limit: number;
  readonly retryAfterSeconds: number;
}

export interface DemoResetPersistencePort {
  getResetStatus(
    workspaceId: string,
    resetId: string,
    now: Date,
  ): Promise<DemoResetRecord | null>;
  consumeResetRateLimit(
    workspaceId: string,
    now: Date,
    maxRequests: number,
    windowMs: number,
  ): Promise<DemoResetRateLimitResult>;
  initiateOrResumeReset(input: InitiateOrResumeResetInput): Promise<InitiateOrResumeResetResult>;
}

export interface ClaimedDemoResetOutboxRecord {
  readonly eventId: string;
  readonly workspaceId: string;
  readonly demoResetId: string;
  readonly resetId: string;
  readonly type: string;
  readonly status: OutboxStatus;
  readonly attempts: number;
  readonly claimToken: string;
  readonly demoResetStatus: DemoResetStatus;
}

export interface ClaimedDemoResetContext {
  readonly id: string;
  readonly workspaceId: string;
  readonly resetId: string;
  readonly correlationId: string;
  readonly previousEpoch: bigint;
  readonly targetEpoch: bigint;
  readonly simulatorAState: DemoResetProviderStageState;
  readonly simulatorBState: DemoResetProviderStageState;
  readonly simulatorAAck: DemoResetProviderAckSnapshot | null;
  readonly simulatorBAck: DemoResetProviderAckSnapshot | null;
  readonly simulatorAConnectionId: string | null;
  readonly simulatorBConnectionId: string | null;
  readonly leaseToken: string;
  readonly leaseUntil: Date;
  readonly deadlineAt: Date;
}

export type ClaimDemoResetForProcessingResult =
  | { readonly outcome: "NOT_FOUND" }
  | { readonly outcome: "ALREADY_TERMINAL_OR_LEASED"; readonly status: DemoResetStatus }
  | { readonly outcome: "DEADLINE_EXCEEDED" }
  | { readonly outcome: "CLAIMED"; readonly context: ClaimedDemoResetContext };

export interface RecoveredDemoResetLeaseRecord {
  readonly eventId: string;
  readonly workspaceId: string;
  readonly demoResetId: string;
  readonly resetId: string;
}

export interface LostDemoResetJobCandidate {
  readonly eventId: string;
  readonly workspaceId: string;
  readonly demoResetId: string;
  readonly resetId: string;
  readonly publishedAt: Date;
}

export interface DemoResetWorkerPersistencePort {
  claimDueDemoResetOutboxBatch(
    limit: number,
    now: Date,
    claimLeaseMs: number,
  ): Promise<readonly ClaimedDemoResetOutboxRecord[]>;
  markDemoResetOutboxPublished(
    workspaceId: string,
    eventId: string,
    claimToken: string,
    now: Date,
  ): Promise<boolean>;
  markDemoResetOutboxPublishFailure(
    workspaceId: string,
    eventId: string,
    claimToken: string,
    errorCode: string,
    nextAttemptAt: Date,
  ): Promise<void>;
  claimDemoResetForProcessing(input: {
    readonly demoResetId: string;
    readonly leaseDurationMs: number;
    readonly correlationId: string;
    readonly now: Date;
  }): Promise<ClaimDemoResetForProcessingResult>;
  recordProviderResetAck(input: {
    readonly workspaceId: string;
    readonly demoResetId: string;
    readonly leaseToken: string;
    readonly provider: ProviderCode;
    readonly ack: DemoResetProviderAckSnapshot;
    readonly extendedLeaseUntil: Date;
    readonly now: Date;
  }): Promise<boolean>;
  recordProviderReadBackVerified(input: {
    readonly workspaceId: string;
    readonly demoResetId: string;
    readonly leaseToken: string;
    readonly provider: ProviderCode;
    readonly verificationSummary: Readonly<Record<string, unknown>>;
    readonly extendedLeaseUntil: Date;
    readonly now: Date;
  }): Promise<boolean>;
  finalizeDemoResetSuccess(input: {
    readonly workspaceId: string;
    readonly demoResetId: string;
    readonly leaseToken: string;
    readonly providerSnapshots: readonly DemoResetProviderReadBackSnapshot[];
    readonly correlationId: string;
    readonly now: Date;
  }): Promise<boolean>;
  releaseDemoResetLeaseForRetry(input: {
    readonly workspaceId: string;
    readonly demoResetId: string;
    readonly leaseToken: string;
    readonly errorCode: string;
    readonly errorMessageSafe: string;
    readonly now: Date;
  }): Promise<boolean>;
  markDemoResetFailed(input: {
    readonly workspaceId: string;
    readonly demoResetId: string;
    readonly leaseToken: string;
    readonly failedProvider?: ProviderCode;
    readonly errorCode: string;
    readonly errorMessageSafe: string;
    readonly correlationId: string;
    readonly now: Date;
  }): Promise<boolean>;
  failExpiredDemoResets(now: Date, limit: number): Promise<number>;
  recoverExpiredDemoResetLeases(
    now: Date,
    limit: number,
  ): Promise<readonly RecoveredDemoResetLeaseRecord[]>;
  listResettingWithPublishedOutboxOlderThan(
    now: Date,
    publishedBefore: Date,
    limit: number,
  ): Promise<readonly LostDemoResetJobCandidate[]>;
}

export interface DemoResetSimulatorCallContext {
  readonly workspaceId: string;
  readonly provider: ProviderCode;
  readonly resetEpoch: number;
  readonly correlationId: string;
}

export interface DemoResetSimulatorVerifyResult {
  readonly verified: boolean;
  readonly observedListingCount: number;
  readonly computedDigest: string;
  readonly expectedDigest: string;
  readonly observedResetEpoch: number;
  readonly observedAt: Date;
  readonly listings: readonly DemoResetReadBackListingSnapshot[];
}

export interface DemoResetSimulatorPort {
  resetWorkspace(
    context: DemoResetSimulatorCallContext,
    input: {
      readonly resetId: string;
      readonly expectedEpoch: number;
      readonly newEpoch: number;
    },
  ): Promise<DemoResetProviderAckSnapshot>;
  verifyResetReadBack(
    context: DemoResetSimulatorCallContext,
    expected: {
      readonly resetEpoch: number;
      readonly expectedDigest: string;
      readonly expectedListingCount: number;
      readonly fixtureVersion: string;
    },
  ): Promise<DemoResetSimulatorVerifyResult>;
}

function toSafeNonNegativeEpoch(epoch: bigint): number {
  const num = Number(epoch);
  if (!Number.isSafeInteger(num) || num < 0) {
    throw new AppError({
      code: "INTERNAL_ERROR",
      message: "Nilai resetEpoch workspace di luar rentang aman.",
    });
  }
  return num;
}

export function isDemoResetDeadlineExceeded(deadlineAt: Date, now: Date): boolean {
  return now.getTime() >= deadlineAt.getTime();
}

export function deriveDemoResetProgress(
  record: Pick<
    DemoResetRecord,
    "status" | "applicationState" | "simulatorAState" | "simulatorBState"
  >,
): DemoResetProgressDto {
  const applicationState: DemoResetStageState =
    record.applicationState === "COMPLETED"
      ? "COMPLETED"
      : record.status === "RESET_FAILED"
        ? "FAILED"
        : "PENDING";

  const activeProviders = [record.simulatorAState, record.simulatorBState].filter(
    (s) => s !== "SKIPPED",
  );

  let simulatorState: DemoResetStageState;
  if (activeProviders.length === 0) {
    simulatorState = record.status === "RESET_FAILED" ? "FAILED" : "COMPLETED";
  } else if (activeProviders.every((s) => s === "ACKED" || s === "VERIFIED")) {
    simulatorState = "COMPLETED";
  } else if (record.status === "RESET_FAILED" || activeProviders.some((s) => s === "FAILED")) {
    simulatorState = "FAILED";
  } else if (activeProviders.some((s) => s === "ACKED" || s === "VERIFIED")) {
    simulatorState = "IN_PROGRESS";
  } else {
    simulatorState = "PENDING";
  }

  let verificationState: DemoResetStageState;
  if (record.status === "COMPLETED") {
    verificationState = "COMPLETED";
  } else if (activeProviders.length > 0 && activeProviders.every((s) => s === "VERIFIED")) {
    verificationState = "COMPLETED";
  } else if (record.status === "RESET_FAILED") {
    verificationState = "FAILED";
  } else if (activeProviders.some((s) => s === "ACKED" || s === "VERIFIED")) {
    verificationState = "IN_PROGRESS";
  } else {
    verificationState = "PENDING";
  }

  return {
    applicationState,
    simulatorState,
    verificationState,
  };
}

export function toDemoResetAcceptedResponse(
  record: Pick<DemoResetRecord, "resetId" | "status" | "targetEpoch">,
): DemoResetAcceptedResponseDto {
  return demoResetAcceptedResponseSchema.parse({
    resetId: record.resetId,
    status: record.status,
    resetEpoch: toSafeNonNegativeEpoch(record.targetEpoch),
    statusUrl: `/api/demo/reset/${record.resetId}`,
  });
}

export function toDemoResetStatusResponse(
  record: Pick<
    DemoResetRecord,
    | "resetId"
    | "status"
    | "targetEpoch"
    | "applicationState"
    | "simulatorAState"
    | "simulatorBState"
    | "errorCode"
    | "updatedAt"
  >,
): DemoResetStatusResponseDto {
  return demoResetStatusResponseSchema.parse({
    resetId: record.resetId,
    status: record.status,
    resetEpoch: toSafeNonNegativeEpoch(record.targetEpoch),
    progress: deriveDemoResetProgress(record),
    errorCode: record.status === "RESET_FAILED" ? (record.errorCode ?? "RESET_FAILED") : null,
    updatedAt: record.updatedAt.toISOString(),
  });
}
