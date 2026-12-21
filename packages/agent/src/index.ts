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
