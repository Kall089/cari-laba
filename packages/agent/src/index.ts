/**
 * `@carilaba/agent` — CORE-07 Guided/FIXED Agent Workflow & Run Orchestration.
 *
 * Package boundary invariants (`ADR-008`, `AGENTS.md §4/§7`):
 * - Depends ONLY on `@carilaba/domain` and `zod`.
 * - ZERO Prisma/DB, Next.js, Redis, marketplace HTTP adapter, or Gemini SDK imports.
 */
export {
  AGENT_EVENT_SCHEMA_VERSION,
  AGENT_EVENT_TYPES,
  FIXED_WORKFLOW_PROMPT_VERSION,
  MARGIN_REVIEW_WORKFLOW_DEFAULTS,
  MVP_TOOL_NAMES,
  type AgentEventPayload,
  type AgentEventType,
  type AgentRunScheduler,
  type ProposalCreationPort,
} from "@carilaba/domain";

export {
  convertPercentLiteralToDecimalRateString,
  extractQuotedOrNamedProductQuery,
  routeLocalFixedRequest,
  type LocalRouteDecision,
} from "./router/local-router";

export {
  boundDisplayLabel,
  buildApprovalRefusalSummary,
  buildGreetingSummary,
  buildGroundedResponseSummary,
  buildOfftopicSummary,
  buildSegmentedGroundedResponseSummary,
  buildUnsupportedFixedOfferSummary,
  buildUnsupportedOperationSummary,
  clampSegmentedBodyBlocks,
  CONTRIBUTION_MARGIN_DISCLAIMER,
  ESTIMATED_COST_DISCLAIMER,
  formatIdrDisplay,
  formatPercentDisplay,
  INCOMPLETE_COST_DISCLAIMER,
  MAX_CLARIFICATION_LABEL_LENGTH,
  MAX_SUMMARY_BODY_LENGTH,
  PROJECTION_SENSITIVITY_DISCLAIMER,
  PROPOSAL_DEFERRED_CORE09_DISCLAIMER,
  renderGroundedSegments,
  sanitizeDisplayText,
  sanitizeUserMessageForStorage,
  trustedText,
  TrustedNumberRegistry,
  untrustedLabel,
  validateNumberGrounding,
  validateResponseBlocksGrounding,
  validateSegmentedNumberGrounding,
  type BlockValidationResult,
  type GroundedSummaryInput,
  type GroundedTextSegment,
  type NumberGroundingResult,
  type SegmentedGroundedSummaryInput,
} from "./validator/templates-and-grounding";

export {
  buildRichGroundedFallbackNarrative,
  composeDynamicResponseBlocks,
} from "./composer/response-composer";

export {
  executeFixedWorkflow,
  type FixedWorkflowExecutionContext,
  type FixedWorkflowExecutionOutcome,
} from "./workflows/margin-review";

export {
  AgentRunBudgetGuard,
  type AgentRunBudgetGuardOptions,
  type AgentRunBudgetTelemetry,
  type GuardedModelTurnInput,
} from "./budget/budget-guard";

export {
  buildBudgetedConversationContents,
  classifyAnswerDepth,
  compactEarlierToolResponses,
  updateCompactedConversationMemory,
  type AgentAnswerDepth,
  type AnswerDepthProfile,
} from "./gemini/context-budget";

export {
  buildAgentConversationContents,
  buildAgentSystemInstruction,
  buildInitialAgentUserContent,
  hasExplicitProposalCreationIntent,
  requiresOutboundGeminiCall,
  type AgentPreRouteDecision,
} from "./gemini/context-builder";

export {
  extractExplicitIdrMentions,
  extractExplicitRelativeChangeMentions,
  extractExplicitTargetMarginMentions,
  verifyRecommendPriceProvenance,
  type RecommendPriceProvenanceCheck,
} from "./tools/provenance-parser";

export {
  AgentToolExecutor,
  MVP_GEMINI_FUNCTION_DECLARATIONS,
  type AgentToolExecutionResult,
  type AgentToolExecutorOptions,
  type CreatedProposalRefSummary,
  type ExecutedToolFactRecord,
  type ObservedToolEntityOption,
  type ToolDatasetSnapshot,
} from "./tools/tool-registry";

export {
  executeAgentWorkflow,
  type AgentWorkflowExecutionContext,
  type AgentWorkflowExecutionOutcome,
} from "./workflows/agent-orchestrator";

export {
  GOLDEN_SET_30_CASES,
  GOLDEN_SET_DATASET_VERSION,
  runOfflineGoldenSetEvaluation,
  type GoldenCaseCategory,
  type GoldenSetCaseOutcome,
  type GoldenSetCaseSpec,
  type GoldenSetEvaluationReport,
} from "./evaluation/golden-set";

export { AgentRunManager, type AgentRunManagerDependencies } from "./run-manager";
