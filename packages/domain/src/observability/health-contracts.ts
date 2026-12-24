import { z } from "zod";

import { GEMINI_CONSENT_POLICY_VERSION, PINNED_GEMINI_MODEL_ID } from "../agent/core-08-contracts";

/**
 * CORE-15 Liveness, Readiness, Operational Metrics & Privacy Disclosure contracts (`ADR-015`).
 *
 * Strictly pure domain layer: zero ORM, HTTP, Redis, or framework imports.
 */

export const healthStatusSchema = z.enum(["ok", "degraded", "error"]);
export type HealthStatus = z.infer<typeof healthStatusSchema>;

export const dependencyCheckStatusSchema = z.enum(["ok", "error", "unconfigured"]);
export type DependencyCheckStatus = z.infer<typeof dependencyCheckStatusSchema>;

export const dependencyProbeResultSchema = z
  .object({
    status: dependencyCheckStatusSchema,
    latencyMs: z.number().int().min(0),
    detail: z.string().max(120).optional(),
  })
  .strict();

export type DependencyProbeResultDto = z.infer<typeof dependencyProbeResultSchema>;

export const webLivenessResponseSchema = z
  .object({
    status: z.literal("ok"),
    service: z.literal("carilaba-web"),
    timestamp: z.string().datetime({ offset: true }),
  })
  .strict();

export type WebLivenessResponseDto = z.infer<typeof webLivenessResponseSchema>;

export const operationalMetricsSnapshotSchema = z
  .object({
    outboxPendingCount: z.number().int().min(0),
    outboxOldestPendingAgeSec: z.number().int().min(0).nullable(),
    executionsQueuedCount: z.number().int().min(0),
    executionsExecutingCount: z.number().int().min(0),
    executionsUnknownCount: z.number().int().min(0),
    executionsUnverifiedCount: z.number().int().min(0),
    unknownOldestAgeSec: z.number().int().min(0).nullable(),
    demoResetsActiveCount: z.number().int().min(0),
    demoResetsFailedCount: z.number().int().min(0),
    queueWaitingCount: z.number().int().min(0).optional(),
    queueActiveCount: z.number().int().min(0).optional(),
    queueFailedCount: z.number().int().min(0).optional(),
  })
  .strict();

export type OperationalMetricsSnapshotDto = z.infer<typeof operationalMetricsSnapshotSchema>;

export const webReadinessResponseSchema = z
  .object({
    status: healthStatusSchema,
    service: z.literal("carilaba-web"),
    timestamp: z.string().datetime({ offset: true }),
    checks: z
      .object({
        database: dependencyProbeResultSchema,
        redis: dependencyProbeResultSchema,
        simulatorA: dependencyProbeResultSchema,
        simulatorB: dependencyProbeResultSchema,
        realWriteGuard: dependencyProbeResultSchema,
        geminiConfig: z
          .object({
            status: z.enum(["configured", "unconfigured_fixed_only"]),
            modelId: z.string().min(1),
            affectsReadiness: z.literal(false),
          })
          .strict(),
      })
      .strict(),
    metrics: operationalMetricsSnapshotSchema.optional(),
  })
  .strict();

export type WebReadinessResponseDto = z.infer<typeof webReadinessResponseSchema>;

export const privacyDisclosureContractSchema = z
  .object({
    policyVersion: z.string().min(1),
    aiProvider: z.literal("Google Gemini API"),
    pinnedModelId: z.string().min(1),
    consentRequiredBeforeOutboundCall: z.literal(true),
    consentRevocableAtAnyTime: z.literal(true),
    fixedModeWorksWithoutAi: z.literal(true),
    syntheticDemoOnlyInMvp: z.literal(true),
    prohibitedOutboundCategories: z.array(z.string().min(1)).min(4),
    allowedMinimalOutboundCategories: z.array(z.string().min(1)).min(2),
    retentionGovernanceStatus: z.literal("OPEN_PENDING_LEGAL_REVIEW"),
  })
  .strict();

export type PrivacyDisclosureContractDto = z.infer<typeof privacyDisclosureContractSchema>;

/**
 * Canonical MVP Inti privacy & Gemini outbound data disclosure baseline (`SECURITY_PRIVACY.md §8.2 & §12.5`, `RT-NFR-04`).
 * Explicitly declares synthetic demo boundary and keeps legal/PDP final retention marked OPEN.
 */
export const PRIVACY_DISCLOSURE_CONTRACT: PrivacyDisclosureContractDto = Object.freeze({
  policyVersion: GEMINI_CONSENT_POLICY_VERSION,
  aiProvider: "Google Gemini API",
  pinnedModelId: PINNED_GEMINI_MODEL_ID,
  consentRequiredBeforeOutboundCall: true,
  consentRevocableAtAnyTime: true,
  fixedModeWorksWithoutAi: true,
  syntheticDemoOnlyInMvp: true,
  prohibitedOutboundCategories: [
    "credentials_and_tokens",
    "passwords_and_session_cookies",
    "buyer_pii",
    "other_workspace_data",
    "internal_system_secrets",
  ],
  allowedMinimalOutboundCategories: [
    "sanitized_owner_query",
    "minimized_workspace_catalog_and_margin_summary",
  ],
  retentionGovernanceStatus: "OPEN_PENDING_LEGAL_REVIEW",
});
