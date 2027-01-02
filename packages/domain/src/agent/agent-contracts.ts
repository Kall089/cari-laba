import { z } from "zod";

import type { ActorContext, WorkspaceResetState } from "../auth/actor-context";
import type { ConnectionDto, ProductCatalogItemDto } from "../catalog/catalog-contracts";
import {
  agentModeSchema,
  agentRunStatusSchema,
  PROPOSAL_STATUSES,
  type AgentMode,
  type AgentRunStatus,
  type PricingMode,
  type ProposalStatus,
} from "../enums/domain-enums";
import { AppError, ERROR_STATUS_MAP, type ErrorCode } from "../errors/app-error";
import {
  compareRates,
  parseUnitIntervalDecimalRate,
  unitIntervalDecimalRateStringSchema,
} from "../money/decimal-rate";
import type { TransactionScope } from "../ports/repositories";
import {
  MAX_RECOMMENDATION_LISTINGS,
  MIN_RECOMMENDATION_LISTINGS,
  parseRecommendationPricingInput,
  recommendationPricingInputSchema,
  type CreatePriceRecommendationsRequest,
  type PersistedPriceRecommendationRecord,
  type RecommendationListingContext,
} from "../recommendations/recommendation-contracts";
import type { AggregatedMonthlyImpact } from "../recommendations/risk-analysis";
import {
  agentResponseBlockSchema,
  MAX_RESPONSE_BLOCKS,
  type AgentCompactedMemory,
  type AgentConversationTurnRecord,
} from "./response-blocks";

/**
 * CORE-07 Canonical Agent Contracts (`ADR-008`, `DG-CORE-07-A`..`DG-CORE-07-E`).
 *
 * Enforces:
 * - Canonical 5-type `AgentEvent` discriminated union with `schemaVersion: 1`.
 * - Strict request/query/response schemas (`.strict()`) rejecting forged tenant/actor fields.
 * - Reuses CORE-06 `recommendationPricingInputSchema` (3-mode discriminated union) for structured
 *   guided `margin_review` requests.
 * - Zero ORM, Next.js, Redis, or Gemini SDK imports.
 */

export const AGENT_EVENT_SCHEMA_VERSION = 1 as const;

export const AGENT_EVENT_TYPES = [
  "progress",
  "response_summary",
  "clarification",
  "proposal_ref",
  "error",
] as const;

export type AgentEventType = (typeof AGENT_EVENT_TYPES)[number];

/** Exact 8 MVP tool names defined in `AI_TOOL_CONTRACTS.md` and `AGENTS.md §7`. */
export const MVP_TOOL_NAMES = [
  "get_products",
  "get_sales_summary",
  "get_cost_config",
  "calculate_margins",
  "recommend_price",
  "propose_price_change",
  "get_proposal_status",
  "get_activity",
] as const;

export type MvpToolName = (typeof MVP_TOOL_NAMES)[number];

export const AGENT_PROGRESS_STAGES = ["plan", "tool", "validate", "propose"] as const;
export type AgentProgressStage = (typeof AGENT_PROGRESS_STAGES)[number];

export const AGENT_PROGRESS_STATUSES = ["running", "done", "failed"] as const;
export type AgentProgressStatus = (typeof AGENT_PROGRESS_STATUSES)[number];

export const AGENT_SUMMARY_TEMPLATE_IDS = [
  "greet",
  "offtopic",
  "margin_list",
  "recommendation_ready",
  "proposal_ready",
  "no_data",
  "safe_refusal",
  "fallback_offer",
] as const;

export type AgentSummaryTemplateId = (typeof AGENT_SUMMARY_TEMPLATE_IDS)[number];

export const AGENT_CLARIFICATION_KINDS = [
  "scope",
  "product",
  "listing",
  "variant",
  "connection",
  "pricing_parameter",
  "intent",
] as const;

export type AgentClarificationKind = (typeof AGENT_CLARIFICATION_KINDS)[number];

export const MARGIN_REVIEW_ACTIONS = ["ANALYSIS_ONLY", "RECOMMEND", "PROPOSE"] as const;
export type MarginReviewAction = (typeof MARGIN_REVIEW_ACTIONS)[number];

/**
 * Explicit guided-workflow configuration defaults for `margin_review` ONLY (`ADR-008`, `DG-CORE-07-B`).
 * These are workflow-level preset defaults and MUST NEVER be treated as universal financial defaults.
 */
export const MARGIN_REVIEW_WORKFLOW_DEFAULTS = Object.freeze({
  workflowConfigId: "margin_review_v1",
  maxMarginPct: "0.10",
  targetMarginPct: "0.15",
});

/** Operational limits for `POST /api/agent/runs` and run execution (`AI_AGENT_SPEC.md`, `ADR-008`). */
export const AGENT_RUN_RATE_LIMIT_MAX_REQUESTS = 15;
export const AGENT_RUN_RATE_LIMIT_WINDOW_MS = 60_000;
export const AGENT_RUN_MAX_CONCURRENT_ACTIVE = 2;
export const AGENT_RUN_EXECUTION_BUDGET_MS = 30_000;
export const AGENT_RUN_STALE_ACTIVE_THRESHOLD_MS = 60_000;
export const DEFAULT_AGENT_EVENTS_PAGE_LIMIT = 50;
export const MAX_AGENT_EVENTS_PAGE_LIMIT = 100;
export const FIXED_WORKFLOW_PROMPT_VERSION = "fixed-margin-review-v1";

const ALL_ERROR_CODES = Object.keys(ERROR_STATUS_MAP) as [ErrorCode, ...ErrorCode[]];
const errorCodeSchema = z.enum(ALL_ERROR_CODES);

const NON_NEGATIVE_BIGINT_STRING_PATTERN = /^(?:0|[1-9]\d{0,18})$/;

export const agentProgressEventPayloadSchema = z
  .object({
    type: z.literal("progress"),
    schemaVersion: z.literal(AGENT_EVENT_SCHEMA_VERSION),
    stage: z.enum(AGENT_PROGRESS_STAGES),
    toolName: z.enum(MVP_TOOL_NAMES).nullable().optional(),
    status: z.enum(AGENT_PROGRESS_STATUSES),
    message: z.string().trim().min(1).max(500),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.stage === "tool" && !val.toolName) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["toolName"],
        message: "Event progress bertahap 'tool' wajib menyertakan toolName allowlisted.",
      });
    }
    if (val.stage !== "tool" && val.toolName !== undefined && val.toolName !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["toolName"],
        message: "toolName hanya boleh diisi ketika stage adalah 'tool'.",
      });
    }
  });

export type AgentProgressEventPayload = z.infer<typeof agentProgressEventPayloadSchema>;

export const agentResponseSummaryEventPayloadSchema = z
  .object({
    type: z.literal("response_summary"),
    schemaVersion: z.literal(AGENT_EVENT_SCHEMA_VERSION),
    templateId: z.enum(AGENT_SUMMARY_TEMPLATE_IDS),
    title: z.string().trim().min(1).max(200),
    body: z.string().trim().min(1).max(8000),
    facts: z.record(z.string().min(1).max(80), z.unknown()),
    disclaimers: z.array(z.string().trim().min(1).max(500)).max(10),
    blocks: z.array(agentResponseBlockSchema).max(MAX_RESPONSE_BLOCKS).optional(),
  })
  .strict();

export type AgentResponseSummaryEventPayload = z.infer<
  typeof agentResponseSummaryEventPayloadSchema
>;

export const agentClarificationOptionSchema = z
  .object({
    id: z.string().trim().min(1).max(128),
    label: z.string().trim().min(1).max(240),
    description: z.string().trim().min(1).max(300).optional(),
    kind: z.enum(AGENT_CLARIFICATION_KINDS),
  })
  .strict();

export type AgentClarificationOption = z.infer<typeof agentClarificationOptionSchema>;

export const agentClarificationEventPayloadSchema = z
  .object({
    type: z.literal("clarification"),
    schemaVersion: z.literal(AGENT_EVENT_SCHEMA_VERSION),
    kind: z.enum(AGENT_CLARIFICATION_KINDS),
    question: z.string().trim().min(1).max(1000),
    options: z.array(agentClarificationOptionSchema).max(20),
    requiresReplyToRunId: z.string().uuid(),
    resetEpoch: z.string().regex(NON_NEGATIVE_BIGINT_STRING_PATTERN),
  })
  .strict();

export type AgentClarificationEventPayload = z.infer<typeof agentClarificationEventPayloadSchema>;

export const agentProposalRefEventPayloadSchema = z
  .object({
    type: z.literal("proposal_ref"),
    schemaVersion: z.literal(AGENT_EVENT_SCHEMA_VERSION),
    proposalId: z.string().uuid(),
    version: z.number().int().min(1),
    itemCount: z.number().int().min(MIN_RECOMMENDATION_LISTINGS).max(MAX_RECOMMENDATION_LISTINGS),
    expiresAt: z.string().datetime({ offset: true }),
    status: z.enum(PROPOSAL_STATUSES),
  })
  .strict();

export type AgentProposalRefEventPayload = z.infer<typeof agentProposalRefEventPayloadSchema>;

export const agentErrorEventPayloadSchema = z
  .object({
    type: z.literal("error"),
    schemaVersion: z.literal(AGENT_EVENT_SCHEMA_VERSION),
    code: errorCodeSchema,
    message: z.string().trim().min(1).max(500),
    retryable: z.boolean(),
    fallbackAvailable: z.boolean(),
  })
  .strict();

export type AgentErrorEventPayload = z.infer<typeof agentErrorEventPayloadSchema>;

export const agentEventPayloadSchema = z.discriminatedUnion("type", [
  agentProgressEventPayloadSchema,
  agentResponseSummaryEventPayloadSchema,
  agentClarificationEventPayloadSchema,
  agentProposalRefEventPayloadSchema,
  agentErrorEventPayloadSchema,
]);

export type AgentEventPayload = z.infer<typeof agentEventPayloadSchema>;

/**
 * Validates and narrows an `AgentEvent` payload against the canonical 5-type contract
 * (`schemaVersion: 1`) and asserts exact alignment with the persisted event `type`.
 */
export function validateAgentEventPayload(
  expectedType: AgentEventType,
  rawPayload: unknown,
): AgentEventPayload {
  const parsed = agentEventPayloadSchema.safeParse(rawPayload);
  if (!parsed.success) {
    throw new AppError({
      code: "INTERNAL_ERROR",
      message: "Payload AgentEvent tidak sesuai kontrak kanonik.",
    });
  }
  if (parsed.data.type !== expectedType) {
    throw new AppError({
      code: "INTERNAL_ERROR",
      message: "Tipe AgentEvent tidak konsisten dengan payload.",
    });
  }
  return parsed.data;
}

/**
 * Truthful fallback summary when a recommendation transaction commits before its Agent run times
 * out. The recommendation rows remain available for review, while the missing full analysis is
 * disclosed explicitly and no numeric claim is made without its original workflow summary.
 */
export function createPersistedRecommendationTimeoutSummaryEvent(): AgentResponseSummaryEventPayload {
  return {
    type: "response_summary",
    schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
    templateId: "recommendation_ready",
    title: "Rekomendasi Tersimpan",
    body: "Batas waktu tercapai setelah rekomendasi berhasil disimpan. Rekomendasi tetap tersedia untuk ditinjau, tetapi ringkasan analisis belum selesai.",
    facts: { persistedRecommendations: true, analysisSummaryComplete: false },
    disclaimers: ["Ringkasan hasil Agent tidak lengkap karena batas waktu eksekusi."],
  };
}

export const marginReviewWorkflowInputSchema = z
  .object({
    type: z.literal("margin_review"),
    action: z.enum(MARGIN_REVIEW_ACTIONS).default("ANALYSIS_ONLY"),
    /** Upper margin filter threshold in [0, 1) as decimal string (e.g. "0.10" for 10%). */
    maxMarginPct: unitIntervalDecimalRateStringSchema.optional(),
    /** Target contribution margin in [0, 1) as decimal string (e.g. "0.15" for 15%). */
    targetMarginPct: unitIntervalDecimalRateStringSchema.optional(),
    /** Reuses CORE-06 3-mode discriminated union pricing input. */
    pricing: recommendationPricingInputSchema.optional(),
    connectionId: z.string().uuid("connectionId harus berupa UUID valid.").optional(),
    productId: z.string().uuid("productId harus berupa UUID valid.").optional(),
    listingIds: z
      .array(z.string().uuid("Setiap listingId harus berupa UUID valid."))
      .min(MIN_RECOMMENDATION_LISTINGS, "Minimal 1 listingId jika disediakan.")
      .max(MAX_RECOMMENDATION_LISTINGS, "Maksimal 10 listingId per permintaan.")
      .optional(),
    replyToRunId: z.string().uuid("replyToRunId harus berupa UUID valid.").optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.listingIds !== undefined) {
      if (new Set(val.listingIds).size !== val.listingIds.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["listingIds"],
          message: "Daftar listingIds tidak boleh mengandung duplikat.",
        });
      }
    }

    if (val.action === "ANALYSIS_ONLY" && val.pricing !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["pricing"],
        message: "Parameter pricing tidak diizinkan untuk action ANALYSIS_ONLY.",
      });
    }

    if (val.pricing !== undefined && val.targetMarginPct !== undefined) {
      if (
        val.pricing.mode !== "TARGET_MARGIN" ||
        val.pricing.targetMargin !== val.targetMarginPct
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["pricing"],
          message: "Parameter pricing bertentangan dengan targetMarginPct.",
        });
      }
    }

    // CP07-F06: Synchronously validate CORE-06 pricing bounds (e.g., RELATIVE_PRICE non-zero & ±30%)
    // before accepting the run with 202 Accepted.
    if (val.pricing !== undefined) {
      try {
        parseRecommendationPricingInput(val.pricing);
      } catch (error) {
        const message =
          error instanceof AppError ? error.message : "Parameter pricing tidak valid.";
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["pricing"],
          message,
        });
      }
    }

    // CP07-F04 + PHC-07: Reject threshold/target inversion when both are explicit OR when one uses
    // workflow defaults in RECOMMEND/PROPOSE without explicit listingIds or non-TARGET_MARGIN pricing.
    const explicitTargetStr =
      val.targetMarginPct ??
      (val.pricing?.mode === "TARGET_MARGIN" ? val.pricing.targetMargin : undefined);
    const shouldCheckDefaultInversion =
      val.action !== "ANALYSIS_ONLY" &&
      val.listingIds === undefined &&
      (val.pricing === undefined || val.pricing.mode === "TARGET_MARGIN") &&
      (val.maxMarginPct !== undefined || explicitTargetStr !== undefined);
    if (
      (val.maxMarginPct !== undefined && explicitTargetStr !== undefined) ||
      shouldCheckDefaultInversion
    ) {
      try {
        const effectiveMaxStr = val.maxMarginPct ?? MARGIN_REVIEW_WORKFLOW_DEFAULTS.maxMarginPct;
        const effectiveTargetStr =
          explicitTargetStr ?? MARGIN_REVIEW_WORKFLOW_DEFAULTS.targetMarginPct;
        const maxRate = parseUnitIntervalDecimalRate(effectiveMaxStr, "maxMarginPct");
        const targetRate = parseUnitIntervalDecimalRate(effectiveTargetStr, "targetMarginPct");
        if (compareRates(targetRate, maxRate) < 0) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["targetMarginPct"],
            message: "Target margin tidak boleh lebih rendah dari ambang batas maxMarginPct.",
          });
        }
      } catch {
        // Individual field format issues already reported by field schemas.
      }
    }
  });

export type MarginReviewWorkflowInput = z.infer<typeof marginReviewWorkflowInputSchema>;

export const agentWorkflowInputSchema = z.discriminatedUnion("type", [
  marginReviewWorkflowInputSchema,
]);

export type AgentWorkflowInput = z.infer<typeof agentWorkflowInputSchema>;

export const createAgentRunRequestSchema = z
  .object({
    message: z
      .string()
      .trim()
      .min(1, "Pesan tidak boleh kosong.")
      .max(4000, "Pesan maksimal 4000 karakter."),
    mode: agentModeSchema,
    workflow: agentWorkflowInputSchema.optional(),
    conversationId: z.string().uuid("conversationId harus berupa UUID valid.").optional(),
    previousRunId: z.string().uuid("previousRunId harus berupa UUID valid.").optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (
      val.previousRunId !== undefined &&
      val.workflow?.replyToRunId !== undefined &&
      val.previousRunId !== val.workflow.replyToRunId
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["previousRunId"],
        message: "previousRunId tidak boleh bertentangan dengan workflow.replyToRunId.",
      });
    }
  });

export type CreateAgentRunRequest = z.infer<typeof createAgentRunRequestSchema>;

export const agentRunIdParamSchema = z.string().uuid("runId harus berupa UUID valid.");
export const agentConversationIdParamSchema = z
  .string()
  .uuid("conversationId harus berupa UUID valid.");

const NON_NEGATIVE_INT_QUERY_PATTERN = /^(?:0|[1-9]\d{0,9})$/;
const POSITIVE_INT_QUERY_PATTERN = /^[1-9]\d{0,9}$/;

export const listAgentRunEventsQuerySchema = z
  .object({
    after: z
      .string()
      .regex(NON_NEGATIVE_INT_QUERY_PATTERN, "Parameter after harus berupa bilangan bulat >= 0.")
      .optional(),
    limit: z
      .string()
      .regex(POSITIVE_INT_QUERY_PATTERN, "Parameter limit harus berupa bilangan bulat 1..100.")
      .optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.limit !== undefined) {
      const parsedLimit = Number.parseInt(val.limit, 10);
      if (
        !Number.isSafeInteger(parsedLimit) ||
        parsedLimit < 1 ||
        parsedLimit > MAX_AGENT_EVENTS_PAGE_LIMIT
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["limit"],
          message: `Parameter limit harus berada di antara 1 dan ${MAX_AGENT_EVENTS_PAGE_LIMIT}.`,
        });
      }
    }
    if (val.after !== undefined) {
      const parsedAfter = Number.parseInt(val.after, 10);
      if (!Number.isSafeInteger(parsedAfter) || parsedAfter < 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["after"],
          message: "Parameter after melebihi rentang integer yang aman.",
        });
      }
    }
  })
  .transform((val) => ({
    after: val.after !== undefined ? Number.parseInt(val.after, 10) : 0,
    limit:
      val.limit !== undefined ? Number.parseInt(val.limit, 10) : DEFAULT_AGENT_EVENTS_PAGE_LIMIT,
  }));

export type ListAgentRunEventsQuery = z.infer<typeof listAgentRunEventsQuerySchema>;

export const createAgentRunResponseDtoSchema = z
  .object({
    runId: z.string().uuid(),
    conversationId: z.string().uuid().optional(),
    status: agentRunStatusSchema,
  })
  .strict();

export type CreateAgentRunResponseDto = z.infer<typeof createAgentRunResponseDtoSchema>;

export const agentEventDtoSchema = z
  .object({
    eventId: z.string().uuid(),
    runId: z.string().uuid(),
    seq: z.number().int().min(1),
    type: z.enum(AGENT_EVENT_TYPES),
    schemaVersion: z.literal(AGENT_EVENT_SCHEMA_VERSION),
    payload: agentEventPayloadSchema,
    createdAt: z.string().datetime({ offset: true }),
  })
  .strict();

export type AgentEventDto = z.infer<typeof agentEventDtoSchema>;

export const listAgentRunEventsResponseDtoSchema = z
  .object({
    runId: z.string().uuid(),
    conversationId: z.string().uuid().nullable().optional(),
    userMessage: z.string().max(4000).nullable().optional(),
    mode: agentModeSchema.optional(),
    status: agentRunStatusSchema,
    events: z.array(agentEventDtoSchema),
    nextSeq: z.number().int().min(0),
    hasMore: z.boolean(),
  })
  .strict();

export type ListAgentRunEventsResponseDto = z.infer<typeof listAgentRunEventsResponseDtoSchema>;

export const DEFAULT_AGENT_CONVERSATIONS_LIMIT = 20;
export const MAX_AGENT_CONVERSATIONS_LIMIT = 50;

export const listAgentConversationsQuerySchema = z
  .object({
    limit: z
      .string()
      .regex(POSITIVE_INT_QUERY_PATTERN, "Parameter limit harus berupa bilangan bulat 1..50.")
      .optional(),
    cursor: z.string().uuid("Parameter cursor harus berupa UUID valid.").optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.limit !== undefined) {
      const parsedLimit = Number.parseInt(val.limit, 10);
      if (
        !Number.isSafeInteger(parsedLimit) ||
        parsedLimit < 1 ||
        parsedLimit > MAX_AGENT_CONVERSATIONS_LIMIT
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["limit"],
          message: `Parameter limit harus berada di antara 1 dan ${MAX_AGENT_CONVERSATIONS_LIMIT}.`,
        });
      }
    }
  })
  .transform((val) => ({
    limit:
      val.limit !== undefined ? Number.parseInt(val.limit, 10) : DEFAULT_AGENT_CONVERSATIONS_LIMIT,
    cursor: val.cursor,
  }));

export type ListAgentConversationsQuery = z.infer<typeof listAgentConversationsQuerySchema>;

export const agentConversationSummaryDtoSchema = z
  .object({
    conversationId: z.string().uuid(),
    title: z.string().trim().min(1).max(160),
    lastPreview: z.string().max(240).nullable(),
    lastMode: agentModeSchema,
    turnCount: z.number().int().min(0),
    lastActivityAt: z.string().datetime({ offset: true }),
    createdAt: z.string().datetime({ offset: true }),
  })
  .strict();

export type AgentConversationSummaryDto = z.infer<typeof agentConversationSummaryDtoSchema>;

export const listAgentConversationsResponseDtoSchema = z
  .object({
    items: z.array(agentConversationSummaryDtoSchema),
    nextCursor: z.string().uuid().nullable(),
    hasMore: z.boolean(),
  })
  .strict();

export type ListAgentConversationsResponseDto = z.infer<
  typeof listAgentConversationsResponseDtoSchema
>;

export const agentConversationTurnDtoSchema = z
  .object({
    runId: z.string().uuid(),
    mode: agentModeSchema,
    status: agentRunStatusSchema,
    userMessage: z.string().max(4000).nullable(),
    startedAt: z.string().datetime({ offset: true }),
    endedAt: z.string().datetime({ offset: true }).nullable(),
    events: z.array(agentEventDtoSchema),
  })
  .strict();

export type AgentConversationTurnDto = z.infer<typeof agentConversationTurnDtoSchema>;

export const agentConversationDetailDtoSchema = z
  .object({
    conversationId: z.string().uuid(),
    title: z.string().trim().min(1).max(160),
    lastPreview: z.string().max(240).nullable(),
    lastMode: agentModeSchema,
    turnCount: z.number().int().min(0),
    lastActivityAt: z.string().datetime({ offset: true }),
    createdAt: z.string().datetime({ offset: true }),
    turns: z.array(agentConversationTurnDtoSchema),
  })
  .strict();

export type AgentConversationDetailDto = z.infer<typeof agentConversationDetailDtoSchema>;

export function isTerminalAgentRunStatus(status: AgentRunStatus): boolean {
  return status === "COMPLETED" || status === "FAILED" || status === "CANCELLED";
}

/**
 * Concurrency cap applies strictly to active executing/queued runs (`QUEUED | RUNNING`).
 * `WAITING_CLARIFICATION` runs are paused waiting for user input and MUST NOT consume
 * concurrent active execution slots (`ADR-008`, `AI_AGENT_SPEC.md`).
 */
export function isActiveAgentRunStatus(status: AgentRunStatus): boolean {
  return status === "QUEUED" || status === "RUNNING";
}

export interface AgentRunDetailsRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly userId: string | null;
  readonly conversationId?: string | null;
  readonly userMessage?: string | null;
  readonly mode: AgentMode;
  readonly status: AgentRunStatus;
  readonly modelId: string | null;
  readonly promptVersion: string | null;
  readonly sanitizedContext: Readonly<Record<string, unknown>> | null;
  readonly toolCalls: number;
  readonly errorCode: string | null;
  readonly startedAt: Date;
  readonly endedAt: Date | null;
}

export interface AgentConversationSummaryRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly resetEpoch: bigint;
  readonly title: string;
  readonly lastPreview: string | null;
  readonly lastMode: AgentMode;
  readonly turnCount: number;
  readonly compactedSummary: AgentCompactedMemory | null;
  readonly lastActivityAt: Date;
  readonly createdAt: Date;
}

export interface AgentConversationDetailRecord extends AgentConversationSummaryRecord {
  readonly turns: readonly {
    readonly runId: string;
    readonly mode: AgentMode;
    readonly status: AgentRunStatus;
    readonly userMessage: string | null;
    readonly startedAt: Date;
    readonly endedAt: Date | null;
    readonly events: readonly AgentEventDetailsRecord[];
  }[];
}

export interface UpdateAgentConversationAfterRunInput {
  readonly workspaceId: string;
  readonly conversationId: string;
  readonly lastPreview?: string | null;
  readonly lastMode?: AgentMode;
  readonly compactedSummary?: AgentCompactedMemory | null;
  readonly lastActivityAt: Date;
}

export interface AgentEventDetailsRecord {
  readonly eventId: string;
  readonly workspaceId: string;
  readonly runId: string;
  readonly seq: number;
  readonly type: AgentEventType;
  readonly schemaVersion: typeof AGENT_EVENT_SCHEMA_VERSION;
  readonly payload: AgentEventPayload;
  readonly createdAt: Date;
}

export interface BoundedAgentEventsSlice {
  readonly events: readonly AgentEventDetailsRecord[];
  readonly nextSeq: number;
  readonly hasMore: boolean;
}

export interface CreateAgentRunPersistenceInput {
  readonly workspaceId: string;
  readonly userId: string;
  readonly mode: AgentMode;
  readonly modelId?: string | null;
  readonly userMessage?: string | null;
  readonly promptVersion: string;
  readonly sanitizedContext: Readonly<Record<string, unknown>>;
  readonly initialProgressEvent: AgentProgressEventPayload;
  readonly conversationId?: string;
  readonly conversationTitle?: string;
  readonly replyToRunId?: string;
  readonly previousRunId?: string;
  readonly expectedResetEpoch: bigint;
  /**
   * When provided, enforces global per-user concurrency cap (`QUEUED | RUNNING`, excluding
   * `WAITING_CLARIFICATION`) atomically inside the SAME transaction under a user-level lock
   * after reaping stale runs (`CP06-F01`).
   */
  readonly maxActiveRunsPerUser?: number;
  readonly staleActiveThresholdMs?: number;
  readonly now: Date;
}

export interface CreateAgentRunPersistenceResult {
  readonly run: AgentRunDetailsRecord;
  readonly initialEvent: AgentEventDetailsRecord;
  readonly conversationId?: string | null;
  readonly compactedMemory?: AgentCompactedMemory | null;
  readonly supersededRunId: string | null;
  readonly reapedRunIds: readonly string[];
  readonly parentClarificationContext?: Readonly<Record<string, unknown>> | null;
  readonly priorConversationTurns?: readonly AgentConversationTurnRecord[];
}

export interface TransitionAgentRunStatusInput {
  readonly workspaceId: string;
  readonly runId: string;
  readonly fromStatuses: readonly AgentRunStatus[];
  readonly toStatus: AgentRunStatus;
  readonly endedAt?: Date | null;
  readonly errorCode?: string | null;
  readonly toolCallRecords?: readonly Readonly<Record<string, unknown>>[];
  readonly sanitizedContext?: Readonly<Record<string, unknown>>;
  readonly inputTokens?: number | null;
  readonly outputTokens?: number | null;
  readonly usage?: Readonly<Record<string, unknown>>;
}

export interface FailAgentRunWithErrorInput {
  readonly workspaceId: string;
  readonly runId: string;
  readonly fromStatuses: readonly AgentRunStatus[];
  readonly errorEvent: AgentErrorEventPayload;
  readonly endedAt: Date;
  readonly errorCode: string;
  readonly toolCallRecords?: readonly Readonly<Record<string, unknown>>[];
  readonly inputTokens?: number | null;
  readonly outputTokens?: number | null;
  readonly usage?: Readonly<Record<string, unknown>>;
}

export interface CompleteTimedOutAgentRunInput {
  readonly workspaceId: string;
  readonly runId: string;
  readonly fromStatuses: readonly AgentRunStatus[];
  readonly endedAt: Date;
  readonly toolCallRecords?: readonly Readonly<Record<string, unknown>>[];
  readonly inputTokens?: number | null;
  readonly outputTokens?: number | null;
  readonly usage?: Readonly<Record<string, unknown>>;
}

export interface LiveWorkspaceResetSnapshot {
  readonly resetState: WorkspaceResetState;
  readonly resetEpoch: bigint;
}

export interface AgentRunPersistencePort {
  createRunWithInitialEvent(
    input: CreateAgentRunPersistenceInput,
    tx?: TransactionScope,
  ): Promise<CreateAgentRunPersistenceResult>;

  findRunById(
    workspaceId: string,
    runId: string,
    tx?: TransactionScope,
  ): Promise<AgentRunDetailsRecord | null>;

  /**
   * Loads bounded, workspace- and user-isolated prior turns along the `previousRunId` chain
   * strictly within `expectedResetEpoch` for multi-turn conversational continuity.
   */
  loadConversationHistory?(
    workspaceId: string,
    userId: string,
    previousRunId: string,
    expectedResetEpoch: bigint,
    maxTurns?: number,
    tx?: TransactionScope,
  ): Promise<readonly AgentConversationTurnRecord[]>;

  /** Lists persisted conversations strictly fenced by `(workspaceId, userId, expectedResetEpoch)`. */
  listConversations?(
    workspaceId: string,
    userId: string,
    expectedResetEpoch: bigint,
    limit: number,
    cursor?: string,
    tx?: TransactionScope,
  ): Promise<{
    readonly items: readonly AgentConversationSummaryRecord[];
    readonly nextCursor: string | null;
    readonly hasMore: boolean;
  }>;

  /** Loads one conversation and all its chronological turns/events strictly fenced by `(workspaceId, userId, expectedResetEpoch)`. */
  getConversationWithTurns?(
    workspaceId: string,
    userId: string,
    conversationId: string,
    expectedResetEpoch: bigint,
    tx?: TransactionScope,
  ): Promise<AgentConversationDetailRecord | null>;

  /** Updates conversation preview, compacted working memory, and last activity timestamp after a run settles. */
  updateConversationAfterRun?(
    input: UpdateAgentConversationAfterRunInput,
    tx?: TransactionScope,
  ): Promise<void>;

  /**
   * Reads authoritative workspace `reset_state` and `reset_epoch` directly from PostgreSQL
   * (`CP06-F06`) so post-`202` execution never trusts a stale HTTP-time `ActorContext`.
   */
  readLiveWorkspaceResetState(
    workspaceId: string,
    tx?: TransactionScope,
  ): Promise<LiveWorkspaceResetSnapshot | null>;

  /** Atomically transitions `QUEUED -> RUNNING` via CAS. Returns `false` if already claimed. */
  claimQueuedRun(
    workspaceId: string,
    runId: string,
    startedAt: Date,
    tx?: TransactionScope,
  ): Promise<boolean>;

  transitionRunStatus(
    input: TransitionAgentRunStatusInput,
    tx?: TransactionScope,
  ): Promise<boolean>;

  /**
   * Atomically locks `agent_runs` `FOR UPDATE`, verifies status is still non-terminal and in
   * `fromStatuses`, appends the canonical `error` event, and transitions to `FAILED` in one
   * transaction (`CP06-F02`, `CP06-F03`). Returns `{ transitioned: false }` without emitting
   * duplicate events when the run has already reached a terminal state.
   */
  failRunWithErrorEvent(
    input: FailAgentRunWithErrorInput,
    tx?: TransactionScope,
  ): Promise<{ readonly transitioned: boolean }>;

  /**
   * Atomically completes a timed-out run with a truthful fallback summary if its recommendation
   * rows already committed. Returns false when no recommendation side effect committed.
   */
  completeTimedOutRunWithPersistedRecommendations(
    input: CompleteTimedOutAgentRunInput,
    tx?: TransactionScope,
  ): Promise<boolean>;

  /**
   * Serializes per-run sequence allocation via `SELECT ... FOR UPDATE` on `agent_runs`
   * and inserts a Zod-validated `AgentEvent` with monotonic `seq = COALESCE(MAX(seq), 0) + 1`.
   * Rejects writes to terminal runs (`COMPLETED | FAILED | CANCELLED`) with `409 VERSION_CONFLICT` (`CP06-F02`).
   */
  appendEvent(
    workspaceId: string,
    runId: string,
    payload: AgentEventPayload,
    tx?: TransactionScope,
  ): Promise<AgentEventDetailsRecord>;

  listEventsPageAfterSeq(
    workspaceId: string,
    runId: string,
    afterSeq: number,
    limit: number,
    tx?: TransactionScope,
  ): Promise<BoundedAgentEventsSlice>;

  /**
   * Fails stale `QUEUED | RUNNING` runs older than `staleThresholdMs` for `userId` (globally across
   * workspaces, using `FOR UPDATE` + `startedAt <= cutoff` CAS so healthy newly claimed runs survive)
   * and returns the remaining active `QUEUED | RUNNING` run count for `userId` (`WAITING_CLARIFICATION` excluded).
   */
  reapStaleActiveRunsAndCount(
    workspaceId: string,
    userId: string,
    now: Date,
    staleThresholdMs: number,
    tx?: TransactionScope,
  ): Promise<{
    readonly reapedRunIds: readonly string[];
    readonly activeCount: number;
  }>;
}

export interface AgentRateLimitConsumeInput {
  readonly key: string;
  readonly limit: number;
  readonly windowMs: number;
  readonly now: Date;
}

export interface AgentRateLimitConsumeResult {
  readonly allowed: boolean;
  readonly count: number;
  readonly limit: number;
  readonly retryAfterSeconds: number;
  readonly expiresAt: Date;
}

export interface AgentRateLimiterPort {
  consumeFixedWindow(input: AgentRateLimitConsumeInput): Promise<AgentRateLimitConsumeResult>;
}

/**
 * Optional Proposal creation port (`DG-CORE-07-C`).
 * Bound to `null` in CORE-07 before CORE-09 implements `ProposalService`.
 */
export interface ProposalCreationPort {
  createDraftProposalFromRecommendations(
    actor: ActorContext,
    input: {
      readonly agentRunId: string;
      readonly recommendationIds: readonly string[];
      readonly correlationId: string;
    },
  ): Promise<{
    readonly proposalId: string;
    readonly version: number;
    readonly itemCount: number;
    readonly expiresAt: Date;
    readonly status: ProposalStatus;
  }>;
}

/**
 * Post-`202` async execution scheduler (`DG-CORE-07-E`).
 * Kept framework-agnostic so `packages/agent` has zero `next/server` imports.
 */
export interface AgentRunScheduler {
  schedule(task: () => Promise<void>): void;
}

export interface AgentCatalogProductPage {
  readonly items: readonly ProductCatalogItemDto[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
}

export interface AgentActiveProductSummary {
  readonly id: string;
  readonly name: string;
  readonly sku: string | null;
}

export interface AgentCatalogReadPort {
  listCatalogProducts(
    actor: ActorContext,
    filter: {
      readonly search?: string;
      readonly connectionId?: string;
      readonly limit?: number;
    },
  ): Promise<readonly ProductCatalogItemDto[]>;

  /**
   * Cursor-paginated active product listing (`CP08-F01`, `CP08-F02`).
   * Reuses CORE-03 `CatalogService.listProducts` pagination contract.
   */
  listCatalogProductsPage?(
    actor: ActorContext,
    filter: {
      readonly search?: string;
      readonly connectionId?: string;
      readonly cursor?: string;
      readonly limit?: number;
    },
  ): Promise<AgentCatalogProductPage>;

  /** Direct authoritative lookup for an ACTIVE product by ID regardless of catalog page (`CP08-F01`). */
  findActiveProductById?(
    workspaceId: string,
    productId: string,
  ): Promise<AgentActiveProductSummary | null>;

  /** Loads all ACTIVE listing IDs for given product IDs, preventing DG-3.4 10-nested-listing truncation (`CP08-F01`). */
  listActiveListingIdsByProductIds?(
    workspaceId: string,
    productIds: readonly string[],
    connectionId?: string,
  ): Promise<readonly string[]>;

  listConnections(actor: ActorContext): Promise<readonly ConnectionDto[]>;

  loadListingContexts(
    workspaceId: string,
    listingIds: readonly string[],
  ): Promise<ReadonlyMap<string, RecommendationListingContext>>;
}

export type AgentRecommendationItemOutcome =
  | {
      readonly listingId: string;
      readonly outcome: "READY";
      readonly recommendation: PersistedPriceRecommendationRecord;
      readonly targetAlreadyMet: boolean;
    }
  | {
      readonly listingId: string;
      readonly outcome: "REJECTED";
      readonly errorCode: string;
      readonly statusCode: number;
      readonly message: string;
      readonly details?: readonly { readonly field: string; readonly issue: string }[];
    };

export interface AgentRecommendationBatchResult {
  readonly workspaceId: string;
  readonly mode: PricingMode;
  readonly items: readonly AgentRecommendationItemOutcome[];
  readonly summary: {
    readonly requestedCount: number;
    readonly readyCount: number;
    readonly rejectedCount: number;
    readonly aggregatedMonthlyImpact: AggregatedMonthlyImpact;
  };
  readonly correlationId: string;
}

export interface AgentRecommendationPort {
  generateRecommendations(
    actor: ActorContext,
    request: CreatePriceRecommendationsRequest,
    options: { readonly correlationId: string; readonly signal?: AbortSignal },
  ): Promise<AgentRecommendationBatchResult>;
}

/**
 * Framework-agnostic Gemini Model Gateway port (`CORE-08`, `ADR-009`, `DG-CORE-08-D`).
 * Bound to `null` when Gemini is unconfigured (`GEMINI_API_KEY` absent), failing closed with
 * `503 MODEL_UNAVAILABLE` (`ADR-008` `DG-CORE-07-D`).
 */
export interface GeminiFunctionDeclaration {
  readonly name: MvpToolName;
  readonly description: string;
  readonly parametersJsonSchema: Readonly<Record<string, unknown>>;
}

export type GeminiTurnPart =
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: "function_call";
      readonly callId?: string;
      readonly name: string;
      readonly args: unknown;
      /**
       * Opaque provider signature (`thoughtSignature`) echoed back verbatim on multi-turn
       * Gemini function-calling responses when present; never interpreted as business data.
       */
      readonly thoughtSignature?: string;
    }
  | {
      readonly kind: "function_response";
      readonly callId?: string;
      readonly name: MvpToolName;
      readonly response: Readonly<Record<string, unknown>>;
    };

export interface GeminiConversationContent {
  readonly role: "user" | "model";
  readonly parts: readonly GeminiTurnPart[];
}

export interface GeminiPricingSnapshotConfig {
  readonly pricingVersion: string;
  readonly provider: "google-gemini";
  readonly modelId: string;
  readonly inputPricePerMillionMicroUsd: bigint;
  readonly outputPricePerMillionMicroUsd: bigint;
  readonly status: "APPROVED" | "DRAFT" | "RETIRED";
}

export interface GeminiModelGenerateRequest {
  readonly modelId: string;
  readonly systemInstruction: string;
  readonly contents: readonly GeminiConversationContent[];
  readonly tools: readonly GeminiFunctionDeclaration[];
  readonly maxOutputTokens: number;
  readonly temperature: 0;
}

export interface GeminiUsageReport {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly thoughtsTokens: number;
  readonly totalBillableOutputTokens: number;
  readonly providerRequestId: string | null;
}

export interface GeminiModelTurnResponse {
  readonly modelId: string;
  readonly finishReason: string | null;
  readonly parts: readonly GeminiTurnPart[];
  readonly usage: GeminiUsageReport;
}

export interface AgentGeminiGatewayPort {
  readonly providerId: "gemini";
  readonly modelId: string;
  readonly pricing: GeminiPricingSnapshotConfig;
  isCircuitOpen?(): boolean;
  countInputTokens?(
    request: GeminiModelGenerateRequest,
    options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<number | null>;
  generateTurn(
    request: GeminiModelGenerateRequest,
    options?: {
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
      readonly correlationId?: string;
    },
  ): Promise<GeminiModelTurnResponse>;
}
