import { z } from "zod";

/**
 * Shared domain enums aligned with DATABASE_SCHEMA.md §5.1,
 * APPROVAL_EXECUTION_SPEC.md §3, ADR-004, and ADR-005.
 */

export const CONNECTION_STATUSES = [
  "CONNECTED",
  "REAUTH_REQUIRED",
  "DISCONNECTED",
  "ERROR",
] as const;
export type ConnectionStatus = (typeof CONNECTION_STATUSES)[number];
export const connectionStatusSchema = z.enum(CONNECTION_STATUSES);

export const PRODUCT_STATUSES = ["ACTIVE", "ARCHIVED"] as const;
export type ProductStatus = (typeof PRODUCT_STATUSES)[number];
export const productStatusSchema = z.enum(PRODUCT_STATUSES);

export const LISTING_STATUSES = ["ACTIVE", "INACTIVE", "ARCHIVED", "UNMAPPED"] as const;
export type ListingStatus = (typeof LISTING_STATUSES)[number];
export const listingStatusSchema = z.enum(LISTING_STATUSES);

export const DATA_FRESHNESS_VALUES = ["FRESH", "STALE", "UNKNOWN", "CONFLICT"] as const;
export type DataFreshness = (typeof DATA_FRESHNESS_VALUES)[number];
export const dataFreshnessSchema = z.enum(DATA_FRESHNESS_VALUES);

export const COST_COMPLETENESS_VALUES = ["COMPLETE", "ESTIMATED", "INCOMPLETE"] as const;
export type CostCompleteness = (typeof COST_COMPLETENESS_VALUES)[number];
export const costCompletenessSchema = z.enum(COST_COMPLETENESS_VALUES);

export const PRICING_MODES = ["TARGET_MARGIN", "EXPLICIT_PRICE", "RELATIVE_PRICE"] as const;
export type PricingMode = (typeof PRICING_MODES)[number];
export const pricingModeSchema = z.enum(PRICING_MODES);

export const RECOMMENDATION_STATUSES = ["READY", "STALE", "EXPIRED", "REJECTED"] as const;
export type RecommendationStatus = (typeof RECOMMENDATION_STATUSES)[number];
export const recommendationStatusSchema = z.enum(RECOMMENDATION_STATUSES);

export const PROPOSAL_STATUSES = [
  "PENDING",
  "APPROVED",
  "REJECTED",
  "EXPIRED",
  "SUPERSEDED",
] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];
export const proposalStatusSchema = z.enum(PROPOSAL_STATUSES);

export const APPROVAL_DECISIONS = ["APPROVED", "REJECTED"] as const;
export type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number];
export const approvalDecisionSchema = z.enum(APPROVAL_DECISIONS);

export const EXECUTION_STATUSES = [
  "QUEUED",
  "EXECUTING",
  "UNKNOWN",
  "UNVERIFIED",
  "VERIFIED",
  "FAILED",
  "STALE",
  "EXPIRED",
] as const;
export type ExecutionStatus = (typeof EXECUTION_STATUSES)[number];
export const executionStatusSchema = z.enum(EXECUTION_STATUSES);

/**
 * Physical execution_attempts status values defined by ADR-004 (ACCEPTED).
 */
export const EXECUTION_ATTEMPT_STATUSES = [
  "STARTED",
  "PROVIDER_ACCEPTED",
  "VERIFIED",
  "FAILED",
  "STALE",
  "UNKNOWN",
  "UNVERIFIED",
  "EXPIRED",
] as const;
export type ExecutionAttemptStatus = (typeof EXECUTION_ATTEMPT_STATUSES)[number];
export const executionAttemptStatusSchema = z.enum(EXECUTION_ATTEMPT_STATUSES);

export const EXECUTION_TRIGGER_TYPES = ["INITIAL", "MANUAL_RETRY", "RECOVERY"] as const;
export type ExecutionTriggerType = (typeof EXECUTION_TRIGGER_TYPES)[number];
export const executionTriggerTypeSchema = z.enum(EXECUTION_TRIGGER_TYPES);

/**
 * Derived aggregate outcome across multiple listing executions for one proposal.
 * PARTIAL is strictly a derived summary — never a per-listing ExecutionStatus.
 * UNVERIFIED is kept explicitly separate and MUST NOT collapse into VERIFIED.
 */
export const DERIVED_PROPOSAL_OUTCOMES = [
  "IN_PROGRESS",
  "VERIFIED",
  "PARTIAL",
  "FAILED",
  "UNVERIFIED",
] as const;
export type DerivedProposalOutcome = (typeof DERIVED_PROPOSAL_OUTCOMES)[number];
export const derivedProposalOutcomeSchema = z.enum(DERIVED_PROPOSAL_OUTCOMES);

export const AGENT_MODES = ["FIXED", "AGENT"] as const;
export type AgentMode = (typeof AGENT_MODES)[number];
export const agentModeSchema = z.enum(AGENT_MODES);

export const AGENT_RUN_STATUSES = [
  "QUEUED",
  "RUNNING",
  "WAITING_CLARIFICATION",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
] as const;
export type AgentRunStatus = (typeof AGENT_RUN_STATUSES)[number];
export const agentRunStatusSchema = z.enum(AGENT_RUN_STATUSES);

export const OUTBOX_STATUSES = ["PENDING", "PUBLISHED", "FAILED"] as const;
export type OutboxStatus = (typeof OUTBOX_STATUSES)[number];
export const outboxStatusSchema = z.enum(OUTBOX_STATUSES);

export const AUDIT_ACTOR_TYPES = ["USER", "SYSTEM", "WORKER"] as const;
export type AuditActorType = (typeof AUDIT_ACTOR_TYPES)[number];
export const auditActorTypeSchema = z.enum(AUDIT_ACTOR_TYPES);

export const BUDGET_ENTRY_TYPES = ["RESERVE", "SETTLE", "RELEASE", "HOLD", "ADJUSTMENT"] as const;
export type BudgetEntryType = (typeof BUDGET_ENTRY_TYPES)[number];
export const budgetEntryTypeSchema = z.enum(BUDGET_ENTRY_TYPES);

export const BUDGET_PERIOD_STATUSES = ["OPEN", "CLOSED", "EXCEEDED"] as const;
export type BudgetPeriodStatus = (typeof BUDGET_PERIOD_STATUSES)[number];
export const budgetPeriodStatusSchema = z.enum(BUDGET_PERIOD_STATUSES);

/**
 * Deterministic simulator fault modes defined by ADR-005 (ACCEPTED).
 */
export const SIMULATOR_FAIL_MODES = [
  "NORMAL",
  "FAIL_BEFORE_WRITE",
  "FAIL_ONCE",
  "TIMEOUT_AFTER_WRITE",
  "RATE_LIMITED",
] as const;
export type SimulatorFailMode = (typeof SIMULATOR_FAIL_MODES)[number];
export const simulatorFailModeSchema = z.enum(SIMULATOR_FAIL_MODES);

export const PROVIDER_CAPABILITIES = [
  "LIST_PRODUCTS",
  "GET_PRICE",
  "UPDATE_PRICE",
  "LIST_ORDERS",
  "READ_STOCK",
] as const;
export type ProviderCapability = (typeof PROVIDER_CAPABILITIES)[number];
export const providerCapabilitySchema = z.enum(PROVIDER_CAPABILITIES);

/**
 * Single authoritative active listing reservation enums ratified by DG-2.3 (APPROVED 2026-12-20).
 */
export const LISTING_RESERVATION_HOLDER_TYPES = ["PROPOSAL", "EXECUTION"] as const;
export type ListingReservationHolderType = (typeof LISTING_RESERVATION_HOLDER_TYPES)[number];
export const listingReservationHolderTypeSchema = z.enum(LISTING_RESERVATION_HOLDER_TYPES);

export const LISTING_RESERVATION_REASONS = [
  "PENDING_PROPOSAL",
  "EXECUTION_ACTIVE",
  "FAILED_RETRYABLE",
  "UNKNOWN_RECONCILING",
  "UNVERIFIED_QUARANTINE",
] as const;
export type ListingReservationReason = (typeof LISTING_RESERVATION_REASONS)[number];
export const listingReservationReasonSchema = z.enum(LISTING_RESERVATION_REASONS);

export const LISTING_RESERVATION_RELEASE_REASONS = [
  "VERIFIED",
  "REJECTED",
  "EXPIRED",
  "SUPERSEDED",
  "NOT_SELECTED",
  "STALE",
  "ABANDONED",
  "RETRY_EXHAUSTED",
  "RECONCILED",
  "RESET_DEMO",
] as const;
export type ListingReservationReleaseReason = (typeof LISTING_RESERVATION_RELEASE_REASONS)[number];
export const listingReservationReleaseReasonSchema = z.enum(LISTING_RESERVATION_RELEASE_REASONS);
