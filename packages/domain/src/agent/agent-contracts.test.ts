import { describe, expect, it } from "vitest";

import {
  AGENT_EVENT_SCHEMA_VERSION,
  AGENT_EVENT_TYPES,
  agentEventPayloadSchema,
  createAgentRunRequestSchema,
  isActiveAgentRunStatus,
  isTerminalAgentRunStatus,
  listAgentRunEventsQuerySchema,
  MARGIN_REVIEW_WORKFLOW_DEFAULTS,
  MVP_TOOL_NAMES,
  validateAgentEventPayload,
} from "./agent-contracts";

const SAMPLE_UUID_1 = "11111111-1111-4111-8111-111111111111";
const SAMPLE_UUID_2 = "22222222-2222-4222-8222-222222222222";

describe("CORE-07 canonical AgentEvent and request contracts (ADR-008)", () => {
  it("exposes exactly 5 canonical AgentEvent types and 8 MVP tool names", () => {
    expect(AGENT_EVENT_TYPES).toEqual([
      "progress",
      "response_summary",
      "clarification",
      "proposal_ref",
      "error",
    ]);
    expect(MVP_TOOL_NAMES).toEqual([
      "get_products",
      "get_sales_summary",
      "get_cost_config",
      "calculate_margins",
      "recommend_price",
      "propose_price_change",
      "get_proposal_status",
      "get_activity",
    ]);
    expect(AGENT_EVENT_SCHEMA_VERSION).toBe(1);
    expect(MARGIN_REVIEW_WORKFLOW_DEFAULTS.maxMarginPct).toBe("0.10");
    expect(MARGIN_REVIEW_WORKFLOW_DEFAULTS.targetMarginPct).toBe("0.15");
  });

  it("validates all 5 canonical AgentEvent payloads with schemaVersion 1", () => {
    const progress = validateAgentEventPayload("progress", {
      type: "progress",
      schemaVersion: 1,
      stage: "tool",
      toolName: "calculate_margins",
      status: "done",
      message: "Perhitungan margin selesai.",
    });
    expect(progress.type).toBe("progress");

    const summary = validateAgentEventPayload("response_summary", {
      type: "response_summary",
      schemaVersion: 1,
      templateId: "margin_list",
      title: "Ringkasan Cek Margin",
      body: "Ditemukan 1 listing dengan margin di bawah 10%.",
      facts: { lowMarginCount: 1 },
      disclaimers: ["Margin kontribusi bukan laba bersih usaha."],
    });
    expect(summary.type).toBe("response_summary");

    const clarification = validateAgentEventPayload("clarification", {
      type: "clarification",
      schemaVersion: 1,
      kind: "listing",
      question: "Pilih listing spesifik yang ingin dievaluasi.",
      options: [
        {
          id: SAMPLE_UUID_1,
          label: "Kemeja Polos — Toko A (Rp100.000)",
          kind: "listing",
        },
      ],
      requiresReplyToRunId: SAMPLE_UUID_2,
      resetEpoch: "1",
    });
    expect(clarification.type).toBe("clarification");

    const proposalRef = validateAgentEventPayload("proposal_ref", {
      type: "proposal_ref",
      schemaVersion: 1,
      proposalId: SAMPLE_UUID_1,
      version: 1,
      itemCount: 2,
      expiresAt: "2026-12-21T10:15:00.000Z",
      status: "PENDING",
    });
    expect(proposalRef.type).toBe("proposal_ref");

    const errorEvt = validateAgentEventPayload("error", {
      type: "error",
      schemaVersion: 1,
      code: "MODEL_UNAVAILABLE",
      message: "Mode AI belum aktif pada fase ini.",
      retryable: false,
      fallbackAvailable: true,
    });
    expect(errorEvt.type).toBe("error");
  });

  it("rejects malformed progress events, non-allowlisted tools, and type mismatches", () => {
    expect(
      agentEventPayloadSchema.safeParse({
        type: "progress",
        schemaVersion: 1,
        stage: "tool",
        status: "running",
        message: "Missing toolName",
      }).success,
    ).toBe(false);

    expect(
      agentEventPayloadSchema.safeParse({
        type: "progress",
        schemaVersion: 1,
        stage: "tool",
        toolName: "update_marketplace_price",
        status: "running",
        message: "Forbidden write tool",
      }).success,
    ).toBe(false);

    expect(
      agentEventPayloadSchema.safeParse({
        type: "progress",
        schemaVersion: 1,
        stage: "plan",
        toolName: "get_products",
        status: "running",
        message: "toolName not allowed on plan stage",
      }).success,
    ).toBe(false);

    expect(() =>
      validateAgentEventPayload("error", {
        type: "progress",
        schemaVersion: 1,
        stage: "plan",
        status: "running",
        message: "Type mismatch",
      }),
    ).toThrow(/konsisten/);
  });

  it("rejects forged tenant or extra fields on createAgentRunRequestSchema", () => {
    const forged = createAgentRunRequestSchema.safeParse({
      message: "Cek margin",
      mode: "FIXED",
      workspaceId: SAMPLE_UUID_1,
    });
    expect(forged.success).toBe(false);

    const validFixed = createAgentRunRequestSchema.parse({
      message: "  Cek margin produk saya  ",
      mode: "FIXED",
      workflow: {
        type: "margin_review",
        action: "RECOMMEND",
        maxMarginPct: "0.10",
        pricing: { mode: "TARGET_MARGIN", targetMargin: "0.15" },
        listingIds: [SAMPLE_UUID_1],
      },
    });
    expect(validFixed.message).toBe("Cek margin produk saya");
    expect(validFixed.workflow?.action).toBe("RECOMMEND");
  });

  it("enforces workflow parameter invariants and CORE-06 pricing mode reuse", () => {
    expect(
      createAgentRunRequestSchema.safeParse({
        message: "Cek margin",
        mode: "FIXED",
        workflow: {
          type: "margin_review",
          action: "ANALYSIS_ONLY",
          pricing: { mode: "EXPLICIT_PRICE", explicitPrice: "110000" },
        },
      }).success,
    ).toBe(false);

    expect(
      createAgentRunRequestSchema.safeParse({
        message: "Cek margin",
        mode: "FIXED",
        workflow: {
          type: "margin_review",
          action: "RECOMMEND",
          targetMarginPct: "0.15",
          pricing: { mode: "TARGET_MARGIN", targetMargin: "0.20" },
        },
      }).success,
    ).toBe(false);

    expect(
      createAgentRunRequestSchema.safeParse({
        message: "Cek margin",
        mode: "FIXED",
        workflow: {
          type: "margin_review",
          action: "RECOMMEND",
          listingIds: [SAMPLE_UUID_1, SAMPLE_UUID_1],
        },
      }).success,
    ).toBe(false);

    expect(
      createAgentRunRequestSchema.safeParse({
        message: "Naikkan harga +5%",
        mode: "FIXED",
        workflow: {
          type: "margin_review",
          action: "RECOMMEND",
          pricing: { mode: "RELATIVE_PRICE", relativePriceChange: "0.05" },
          listingIds: [SAMPLE_UUID_1],
        },
      }).success,
    ).toBe(true);

    // CP07-F06: Synchronous rejection of RELATIVE_PRICE zero (no-op) and out-of-±30% bounds
    expect(
      createAgentRunRequestSchema.safeParse({
        message: "Ubah 0%",
        mode: "FIXED",
        workflow: {
          type: "margin_review",
          action: "RECOMMEND",
          pricing: { mode: "RELATIVE_PRICE", relativePriceChange: "0" },
          listingIds: [SAMPLE_UUID_1],
        },
      }).success,
    ).toBe(false);

    expect(
      createAgentRunRequestSchema.safeParse({
        message: "Naik +50%",
        mode: "FIXED",
        workflow: {
          type: "margin_review",
          action: "RECOMMEND",
          pricing: { mode: "RELATIVE_PRICE", relativePriceChange: "0.50" },
          listingIds: [SAMPLE_UUID_1],
        },
      }).success,
    ).toBe(false);

    // CP07-F04: Synchronous rejection of threshold/target inversion
    expect(
      createAgentRunRequestSchema.safeParse({
        message: "Cek margin",
        mode: "FIXED",
        workflow: {
          type: "margin_review",
          action: "RECOMMEND",
          maxMarginPct: "0.20",
          targetMarginPct: "0.10",
        },
      }).success,
    ).toBe(false);
  });

  it("enforces bounded polling query params (after >= 0, limit 1..100 default 50)", () => {
    expect(listAgentRunEventsQuerySchema.parse({})).toEqual({ after: 0, limit: 50 });
    expect(listAgentRunEventsQuerySchema.parse({ after: "4", limit: "25" })).toEqual({
      after: 4,
      limit: 25,
    });
    expect(listAgentRunEventsQuerySchema.safeParse({ after: "-1" }).success).toBe(false);
    expect(listAgentRunEventsQuerySchema.safeParse({ limit: "0" }).success).toBe(false);
    expect(listAgentRunEventsQuerySchema.safeParse({ limit: "101" }).success).toBe(false);
    expect(listAgentRunEventsQuerySchema.safeParse({ workspaceId: SAMPLE_UUID_1 }).success).toBe(
      false,
    );
  });

  it("excludes WAITING_CLARIFICATION from active concurrent run statuses", () => {
    expect(isActiveAgentRunStatus("QUEUED")).toBe(true);
    expect(isActiveAgentRunStatus("RUNNING")).toBe(true);
    expect(isActiveAgentRunStatus("WAITING_CLARIFICATION")).toBe(false);
    expect(isActiveAgentRunStatus("COMPLETED")).toBe(false);
    expect(isTerminalAgentRunStatus("COMPLETED")).toBe(true);
    expect(isTerminalAgentRunStatus("FAILED")).toBe(true);
    expect(isTerminalAgentRunStatus("CANCELLED")).toBe(true);
    expect(isTerminalAgentRunStatus("WAITING_CLARIFICATION")).toBe(false);
  });
});
