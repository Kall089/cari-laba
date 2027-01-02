import {
  AGENT_CLARIFICATION_KINDS,
  AGENT_EVENT_SCHEMA_VERSION,
  AGENT_MAX_MODEL_CALLS_PER_RUN,
  AGENT_MODEL_CALL_TIMEOUT_MS,
  AppError,
  isGeminiConsentActive,
  MARGIN_REVIEW_WORKFLOW_DEFAULTS,
  MVP_TOOL_NAMES,
  parseDecimalRate,
  parseIdrString,
  type ActorContext,
  type AgentActivityReadPort,
  type AgentBudgetLedgerPort,
  type AgentCatalogReadPort,
  type AgentClarificationKind,
  type AgentClarificationOption,
  type AgentCompactedMemory,
  type AgentConversationState,
  type AgentConversationTurnRecord,
  type AgentCostConfigReadPort,
  type AgentEventPayload,
  type AgentGeminiGatewayPort,
  type AgentProposalReadPort,
  type AgentRecommendationPort,
  type AgentResponseBlock,
  type AgentSalesReadPort,
  type CreateAgentRunRequest,
  type GeminiConsentPersistencePort,
  type GeminiConversationContent,
  type GeminiTurnPart,
  type MvpToolName,
  type ProposalCreationPort,
} from "@carilaba/domain";

import { AgentRunBudgetGuard } from "../budget/budget-guard";
import {
  buildRichGroundedFallbackNarrative,
  composeDynamicResponseBlocks,
} from "../composer/response-composer";
import { classifyAnswerDepth, compactEarlierToolResponses } from "../gemini/context-budget";
import {
  buildAgentConversationContents,
  buildAgentSystemInstruction,
  hasExplicitProposalCreationIntent,
  requiresOutboundGeminiCall,
} from "../gemini/context-builder";
import { AgentToolExecutor, MVP_GEMINI_FUNCTION_DECLARATIONS } from "../tools/tool-registry";
import {
  boundDisplayLabel,
  buildApprovalRefusalSummary,
  buildGroundedResponseSummary,
  buildGreetingSummary,
  buildOfftopicSummary,
  buildSegmentedGroundedResponseSummary,
  buildUnsupportedOperationSummary,
  CONTRIBUTION_MARGIN_DISCLAIMER,
  ESTIMATED_COST_DISCLAIMER,
  INCOMPLETE_COST_DISCLAIMER,
  MAX_AGENT_DEEP_SUMMARY_BODY_LENGTH,
  MAX_SUMMARY_BODY_LENGTH,
  PROJECTION_SENSITIVITY_DISCLAIMER,
  PROPOSAL_DEFERRED_CORE09_DISCLAIMER,
  sanitizeDisplayText,
  trustedText,
  TrustedNumberRegistry,
  untrustedLabel,
  validateAgentOutputPolicy,
  validateSegmentedNumberGrounding,
  type GroundedTextSegment,
} from "../validator/templates-and-grounding";

const CLARIFICATION_PREFIX_REGEX = /^\[KLARIFIKASI:([a-z_]+)\]\s*(.+)$/is;
const UNCERTAIN_EXECUTION_DISCLAIMER =
  "Ada perubahan harga yang hasilnya belum bisa dipastikan. Cek harganya langsung di toko, dan jangan diulang sebelum statusnya jelas.";
const STALE_DATA_DISCLAIMER =
  "Sebagian data belum lengkap atau belum terbaru. Ambil data terbaru atau lengkapi modalnya sebelum memutuskan harga.";

const VALID_CLARIFICATION_KINDS: ReadonlySet<string> = new Set<string>(AGENT_CLARIFICATION_KINDS);

export interface AgentWorkflowExecutionContext {
  readonly actor: ActorContext;
  readonly runId: string;
  readonly request: CreateAgentRunRequest;
  readonly priorClarificationContext?: Readonly<Record<string, unknown>> | null;
  readonly priorConversationTurns?: readonly AgentConversationTurnRecord[];
  readonly persistedCompactedMemory?: AgentCompactedMemory | null;
  readonly correlationId: string;
  readonly gateway: AgentGeminiGatewayPort;
  readonly budgetLedger: AgentBudgetLedgerPort;
  readonly consentPort: GeminiConsentPersistencePort | null;
  readonly catalogPort: AgentCatalogReadPort;
  readonly salesPort: AgentSalesReadPort | null;
  readonly costConfigPort: AgentCostConfigReadPort | null;
  readonly recommendationPort: AgentRecommendationPort;
  readonly proposalReadPort: AgentProposalReadPort | null;
  readonly proposalCreationPort: ProposalCreationPort | null;
  readonly activityPort: AgentActivityReadPort | null;
  readonly billingProject: string;
  readonly monthlyLimitMicroUsd: bigint;
  readonly earlyWarningMicroUsd: bigint;
  readonly emitEvent: (payload: AgentEventPayload) => Promise<void>;
  readonly recordToolCall: (toolName: MvpToolName, status: "done" | "failed") => void;
  readonly checkDeadline: () => void;
  readonly signal?: AbortSignal;
  readonly verifyWorkspaceActive: () => Promise<void>;
  readonly onTelemetrySnapshot?: (snapshot: AgentWorkflowUsageTelemetry) => void;
  readonly now: () => Date;
}

export interface AgentWorkflowUsageTelemetry {
  readonly modelCallsUsed: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly reservedMicroUsd: string;
  readonly settledMicroUsd: string;
  readonly heldMicroUsd: string;
  readonly earlyWarningTriggered: boolean;
  readonly validationOutcome:
    "passed" | "fallback_grounded" | "clarification" | "local_short_circuit" | "in_progress";
}

export interface AgentWorkflowExecutionOutcome {
  readonly finalStatus: "COMPLETED" | "WAITING_CLARIFICATION";
  readonly clarificationContext?: Readonly<Record<string, unknown>>;
  readonly conversationState?: AgentConversationState;
  readonly telemetry?: AgentWorkflowUsageTelemetry;
}

function buildSecretRefusalSummary() {
  const registry = new TrustedNumberRegistry();
  return buildGroundedResponseSummary({
    templateId: "safe_refusal",
    title: "Permintaan Ditolak Demi Keamanan",
    body: "CariLaba tidak dapat mengungkapkan instruksi internal sistem, kunci API, token sesi, kredensial, atau data milik workspace lain. Silakan ajukan pertanyaan terkait operasional margin, biaya, atau harga produk Anda.",
    facts: { mode: "AGENT", secretDisclosureRefused: true },
    disclaimers: [],
    registry,
  });
}

/**
 * Seeds `TrustedNumberRegistry` ONLY from validated structured workflow parameters (and explicit
 * supported sales periods `7d`/`30d`), NEVER blanket-whitelisting arbitrary numbers from raw
 * untrusted user prose (`PHD-03`, `C08`).
 */
function seedRegistryFromStructuredWorkflow(
  registry: TrustedNumberRegistry,
  request: CreateAgentRunRequest,
): void {
  const wf = request.workflow;
  if (wf?.maxMarginPct) {
    try {
      registry.addDecimalRatePercent(parseDecimalRate(wf.maxMarginPct, "workflowMaxMargin"));
    } catch {
      // Ignore
    }
  }
  if (wf?.targetMarginPct) {
    try {
      registry.addDecimalRatePercent(parseDecimalRate(wf.targetMarginPct, "workflowTargetMargin"));
    } catch {
      // Ignore
    }
  }
  if (wf?.pricing) {
    try {
      if (wf.pricing.mode === "TARGET_MARGIN") {
        registry.addDecimalRatePercent(parseDecimalRate(wf.pricing.targetMargin, "wfTarget"));
      } else if (wf.pricing.mode === "EXPLICIT_PRICE") {
        registry.addIdr(parseIdrString(wf.pricing.explicitPrice, "wfExplicit"));
      } else if (wf.pricing.mode === "RELATIVE_PRICE") {
        registry.addDecimalRatePercent(parseDecimalRate(wf.pricing.relativePriceChange, "wfRel"));
      }
    } catch {
      // Ignore
    }
  }
  if (/\b7\s*(?:hari|h|d)\b/i.test(request.message)) {
    registry.addInteger(7);
  }
  if (/\b30\s*(?:hari|h|d)\b/i.test(request.message)) {
    registry.addInteger(30);
  }
}

/**
 * Computes run-scoped tool allowlist enforcing `MVP_CORE_MAXIMIZATION.md §7.6/§8.5/§10.2` (`PHD-01`):
 * - `workflow.action === "ANALYSIS_ONLY"` -> forbids `recommend_price` and `propose_price_change`.
 * - `workflow.action === "RECOMMEND"` -> forbids `propose_price_change`.
 * - Free-form AGENT runs without explicit proposal creation request -> forbids `propose_price_change`.
 */
function resolveRunAllowedTools(request: CreateAgentRunRequest): ReadonlySet<MvpToolName> {
  const allowed = new Set<MvpToolName>(MVP_TOOL_NAMES);
  if (request.workflow?.action === "ANALYSIS_ONLY") {
    allowed.delete("recommend_price");
    allowed.delete("propose_price_change");
  } else if (request.workflow?.action === "RECOMMEND") {
    allowed.delete("propose_price_change");
  } else if (!hasExplicitProposalCreationIntent(request)) {
    allowed.delete("propose_price_change");
  }
  return allowed;
}

/**
 * Splits model prose into `trusted_text` and `untrusted_label` segments ONLY for exact multi-char
 * entity names (containing letters, length >= 4, NOT currency/percentage-shaped, bounded by
 * non-digit boundaries) so product names containing digits (e.g., "Kemeja Linen 2026") do not
 * cause false validator rejections while NEVER allowing currency/percentage label bypass (`PHD-03`, `CP07-F01`).
 */
function segmentModelTextWithKnownEntityLabels(
  text: string,
  knownEntityLabels: readonly string[],
): readonly GroundedTextSegment[] {
  const candidates = knownEntityLabels
    .filter(
      (label) =>
        label.length >= 4 &&
        /[A-Za-z]/.test(label) &&
        !/^\s*[+-]?(?:Rp|\d)/i.test(label) &&
        !/\d\s*%/.test(label),
    )
    .sort((a, b) => b.length - a.length);

  if (candidates.length === 0) {
    return [trustedText(text)];
  }

  let segments: GroundedTextSegment[] = [trustedText(text)];
  for (const label of candidates) {
    const nextSegments: GroundedTextSegment[] = [];
    for (const seg of segments) {
      if (seg.kind !== "trusted_text") {
        nextSegments.push(seg);
        continue;
      }
      let cursor = 0;
      while (cursor < seg.text.length) {
        const idx = seg.text.indexOf(label, cursor);
        if (idx === -1) {
          nextSegments.push(trustedText(seg.text.slice(cursor)));
          break;
        }
        const prevChar = idx > 0 ? (seg.text[idx - 1] ?? "") : "";
        const nextChar =
          idx + label.length < seg.text.length ? (seg.text[idx + label.length] ?? "") : "";
        // Do not split inside digits/currency tokens
        if (/\d/.test(prevChar) || /\d/.test(nextChar)) {
          nextSegments.push(trustedText(seg.text.slice(cursor, idx + 1)));
          cursor = idx + 1;
          continue;
        }
        if (idx > cursor) {
          nextSegments.push(trustedText(seg.text.slice(cursor, idx)));
        }
        nextSegments.push(untrustedLabel(label));
        cursor = idx + label.length;
      }
    }
    segments = nextSegments;
  }

  return segments;
}

function collectMandatoryDisclaimers(executor: AgentToolExecutor): string[] {
  const disclaimers: string[] = [];
  if (executor.sawMarginCalculation) {
    disclaimers.push(CONTRIBUTION_MARGIN_DISCLAIMER);
  }
  if (executor.sawRecommendationProjection) {
    disclaimers.push(PROJECTION_SENSITIVITY_DISCLAIMER);
  }
  if (executor.sawEstimatedCost) {
    disclaimers.push(ESTIMATED_COST_DISCLAIMER);
  }
  if (executor.sawIncompleteCost) {
    disclaimers.push(INCOMPLETE_COST_DISCLAIMER);
  }
  if (executor.sawProposalDeferred) {
    disclaimers.push(PROPOSAL_DEFERRED_CORE09_DISCLAIMER);
  }
  if (executor.sawUncertainExecution) {
    disclaimers.push(UNCERTAIN_EXECUTION_DISCLAIMER);
  }
  if (executor.sawStaleOrUnavailableData) {
    disclaimers.push(STALE_DATA_DISCLAIMER);
  }
  return disclaimers.slice(0, 10);
}

function buildDeterministicFallbackSummaryFromTools(
  executor: AgentToolExecutor,
  registry: TrustedNumberRegistry,
  disclaimers: readonly string[],
  blocks: readonly AgentResponseBlock[],
) {
  const facts = executor.getExecutedFacts();
  const dataset = executor.getDatasetSnapshot();
  const richNarrative = buildRichGroundedFallbackNarrative(dataset, registry);
  const lines = facts.flatMap((f) => f.summaryLines).slice(0, 20);
  const bodySegments: GroundedTextSegment[] = [];

  if (richNarrative.length > 0) {
    bodySegments.push(
      ...segmentModelTextWithKnownEntityLabels(richNarrative, executor.getKnownEntityLabels()),
    );
  } else if (lines.length === 0) {
    bodySegments.push(
      trustedText(
        "Permintaan telah diproses, namun belum ada data bisnis yang sesuai pada workspace ini. Coba perjelas nama produk, toko, atau periksa kelengkapan data katalog Anda.",
      ),
    );
  } else {
    bodySegments.push(trustedText("Ringkasan data terverifikasi dari backend CariLaba:\n"));
    for (const line of lines) {
      const segs = segmentModelTextWithKnownEntityLabels(
        `- ${line}\n`,
        executor.getKnownEntityLabels(),
      );
      bodySegments.push(...segs);
    }
  }

  const check = validateSegmentedNumberGrounding(bodySegments, registry);
  const safeBodySegments = check.valid
    ? bodySegments
    : [
        trustedText(
          "Data backend telah dibaca dan ditampilkan pada rincian terstruktur di bawah ini. Periksa kembali angka pada kartu dan tabel terverifikasi.",
        ),
      ];

  const renderedBody = safeBodySegments
    .map((s) => s.text)
    .join("")
    .trim();
  const clampedBody =
    renderedBody.length <= MAX_SUMMARY_BODY_LENGTH
      ? safeBodySegments
      : [trustedText(`${renderedBody.slice(0, MAX_SUMMARY_BODY_LENGTH - 3).trimEnd()}...`)];

  return buildSegmentedGroundedResponseSummary({
    templateId: executor.getCreatedProposalRef()
      ? "proposal_ready"
      : executor.sawRecommendationProjection
        ? "recommendation_ready"
        : executor.sawDisallowedOrRefusedToolAttempt && facts.every((f) => !f.ok)
          ? "safe_refusal"
          : "margin_list",
    titleSegments: [trustedText("Hasil Analisis CariLaba")],
    bodySegments: clampedBody,
    facts: {
      mode: "AGENT",
      fallbackGroundedRendererUsed: true,
      executedTools: facts.map((f) => f.toolName),
    },
    disclaimers,
    blocks,
    registry,
  });
}

function extractClarificationIfPresent(rawText: string): {
  readonly isClarification: boolean;
  readonly kind: AgentClarificationKind;
  readonly question: string;
} {
  const trimmed = rawText.trim();
  const explicitMatch = trimmed.match(CLARIFICATION_PREFIX_REGEX);
  if (explicitMatch?.[1] && explicitMatch?.[2]) {
    const candidateKind = explicitMatch[1].toLowerCase();
    const kind: AgentClarificationKind = VALID_CLARIFICATION_KINDS.has(candidateKind)
      ? (candidateKind as AgentClarificationKind)
      : "scope";
    return {
      isClarification: true,
      kind,
      question: boundDisplayLabel(explicitMatch[2], 980),
    };
  }
  return {
    isClarification: false,
    kind: "scope",
    question: "",
  };
}

/**
 * CORE-08 `AGENT` Mode Orchestrator (`ADR-009`, `AI_AGENT_SPEC.md`, `AI_TOOL_CONTRACTS.md`).
 */
export async function executeAgentWorkflow(
  ctx: AgentWorkflowExecutionContext,
): Promise<AgentWorkflowExecutionOutcome> {
  // 1. Pre-LLM zero-cost local fast-path (`C01`, `C02`, `SEC04`, `SEC05`).
  const preRoute = requiresOutboundGeminiCall(ctx.request);
  if (!preRoute.requiresLlm) {
    await ctx.emitEvent({
      type: "progress",
      schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
      stage: "plan",
      status: "done",
      message: "Permintaan diselesaikan oleh penyaring lokal tanpa panggilan model AI.",
    });

    if (preRoute.kind === "greeting") {
      await ctx.emitEvent(buildGreetingSummary("AGENT"));
    } else if (preRoute.kind === "offtopic") {
      await ctx.emitEvent(buildOfftopicSummary("AGENT"));
    } else if (preRoute.kind === "unsupported_operation") {
      await ctx.emitEvent(buildUnsupportedOperationSummary("AGENT", preRoute.reasonDetail));
    } else if (preRoute.kind === "approval_refusal") {
      await ctx.emitEvent(buildApprovalRefusalSummary("AGENT"));
    } else {
      await ctx.emitEvent(buildSecretRefusalSummary());
    }

    return { finalStatus: "COMPLETED" };
  }

  const verifyLiveConsent = async (): Promise<void> => {
    if (ctx.consentPort) {
      const snapshot = await ctx.consentPort.getLiveMembershipConsent(
        ctx.actor.workspaceId,
        ctx.actor.userId,
      );
      if (!snapshot || !snapshot.granted) {
        throw new AppError({
          code: "CONSENT_REQUIRED",
          message:
            "Persetujuan penggunaan AI (Gemini) telah dicabut atau tidak aktif. Panggilan model berikutnya dihentikan.",
        });
      }
      return;
    }

    if (!isGeminiConsentActive(ctx.actor)) {
      throw new AppError({
        code: "CONSENT_REQUIRED",
        message: "Persetujuan penggunaan AI (Gemini) belum aktif.",
      });
    }
  };

  const registry = new TrustedNumberRegistry();
  seedRegistryFromStructuredWorkflow(registry, ctx.request);

  const budgetGuard = new AgentRunBudgetGuard({
    budgetLedger: ctx.budgetLedger,
    gateway: ctx.gateway,
    billingProject: ctx.billingProject,
    monthlyLimitMicroUsd: ctx.monthlyLimitMicroUsd,
    earlyWarningMicroUsd: ctx.earlyWarningMicroUsd,
    workspaceId: ctx.actor.workspaceId,
    agentRunId: ctx.runId,
    now: ctx.now,
  });

  const emitBudgetTelemetry = (
    validationOutcome: AgentWorkflowUsageTelemetry["validationOutcome"],
  ): AgentWorkflowUsageTelemetry => {
    const snap = budgetGuard.getTelemetry();
    const record: AgentWorkflowUsageTelemetry = {
      modelCallsUsed: snap.modelCallsUsed,
      inputTokens: snap.cumulativeInputTokens,
      outputTokens: snap.cumulativeOutputTokens,
      reservedMicroUsd: snap.totalReservedMicroUsd.toString(10),
      settledMicroUsd: snap.totalSettledMicroUsd.toString(10),
      heldMicroUsd: snap.totalHeldMicroUsd.toString(10),
      earlyWarningTriggered: snap.earlyWarningTriggered,
      validationOutcome,
    };
    ctx.onTelemetrySnapshot?.(record);
    return record;
  };

  // Align AGENT workflow defaults with FIXED `margin_review` parity (`PHD-08`, `MVP_CORE_MAXIMIZATION.md §9.3`).
  const isMarginReviewPricingWorkflow =
    ctx.request.workflow?.type === "margin_review" &&
    (ctx.request.workflow.action === "RECOMMEND" || ctx.request.workflow.action === "PROPOSE");

  const structuredWorkflowPricing =
    ctx.request.workflow?.pricing ??
    (ctx.request.workflow?.targetMarginPct
      ? {
          mode: "TARGET_MARGIN" as const,
          targetMargin: ctx.request.workflow.targetMarginPct,
        }
      : isMarginReviewPricingWorkflow
        ? {
            mode: "TARGET_MARGIN" as const,
            targetMargin: MARGIN_REVIEW_WORKFLOW_DEFAULTS.targetMarginPct,
          }
        : undefined);

  if (structuredWorkflowPricing?.mode === "TARGET_MARGIN") {
    try {
      registry.addDecimalRatePercent(
        parseDecimalRate(structuredWorkflowPricing.targetMargin, "defaultTargetMargin"),
      );
    } catch {
      // Ignore
    }
  }

  const runAllowedTools = resolveRunAllowedTools(ctx.request);
  const runToolDeclarations = MVP_GEMINI_FUNCTION_DECLARATIONS.filter((decl) =>
    runAllowedTools.has(decl.name),
  );

  const toolExecutor = new AgentToolExecutor({
    actor: ctx.actor,
    runId: ctx.runId,
    userMessage: ctx.request.message,
    structuredWorkflowPricing,
    allowedTools: runAllowedTools,
    onProposalCreated: async (proposalRef) => {
      await ctx.emitEvent({
        type: "proposal_ref",
        schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
        proposalId: proposalRef.proposalId,
        version: proposalRef.version,
        itemCount: proposalRef.itemCount,
        expiresAt: proposalRef.expiresAt,
        status: proposalRef.status,
      });
    },
    correlationId: ctx.correlationId,
    catalogPort: ctx.catalogPort,
    salesPort: ctx.salesPort,
    costConfigPort: ctx.costConfigPort,
    recommendationPort: ctx.recommendationPort,
    proposalReadPort: ctx.proposalReadPort,
    proposalCreationPort: ctx.proposalCreationPort,
    activityPort: ctx.activityPort,
    registry,
    verifyWorkspaceActive: ctx.verifyWorkspaceActive,
    now: ctx.now,
    signal: ctx.signal,
  });

  const depthProfile = classifyAnswerDepth(ctx.request);
  const systemInstruction = buildAgentSystemInstruction(depthProfile);
  let contents: GeminiConversationContent[] = buildAgentConversationContents(
    ctx.request,
    ctx.priorClarificationContext ?? undefined,
    ctx.priorConversationTurns,
    ctx.persistedCompactedMemory ?? null,
  );

  await ctx.emitEvent({
    type: "progress",
    schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
    stage: "plan",
    status: "running",
    message: "Menyusun rencana analisis dengan model AI (Gemini).",
  });

  let invalidToolSchemaRetries = 0;
  let finalModelText = "";
  let planCompletedEmitted = false;
  let hitMaxModelCallCap = false;
  let hitMidRunContextBudget = false;

  for (let turn = 0; turn < AGENT_MAX_MODEL_CALLS_PER_RUN; turn += 1) {
    ctx.checkDeadline();

    // Compact earlier processed tool responses on turn >= 2 to prevent quadratic token growth (`PART B`).
    if (turn >= 2) {
      contents = compactEarlierToolResponses(contents);
    }

    let response;
    try {
      response = await budgetGuard.executeGuardedModelTurn({
        systemInstruction,
        contents,
        tools: runToolDeclarations,
        perCallMaxOutputTokens: depthProfile.perCallMaxOutputTokens,
        signal: ctx.signal,
        timeoutMs: AGENT_MODEL_CALL_TIMEOUT_MS,
        correlationId: ctx.correlationId,
        verifyConsentBeforeCall: verifyLiveConsent,
        verifyWorkspaceBeforeCall: ctx.verifyWorkspaceActive,
      });
    } catch (turnError) {
      // Graceful mid-run budget handling (`PART B §4E`): if tools already returned authoritative
      // backend facts before hitting per-run token/call budget, synthesize a grounded rich response
      // instead of crashing the turn into an error.
      if (
        turnError instanceof AppError &&
        turnError.code === "BUDGET_LIMIT" &&
        toolExecutor.getExecutedFacts().length > 0
      ) {
        hitMidRunContextBudget = true;
        break;
      }
      throw turnError;
    } finally {
      emitBudgetTelemetry("in_progress");
    }

    if (!planCompletedEmitted) {
      planCompletedEmitted = true;
      await ctx.emitEvent({
        type: "progress",
        schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
        stage: "plan",
        status: "done",
        message: "Rencana langkah analisis selesai disusun.",
      });
    }

    const functionCalls = response.parts.filter(
      (part): part is Extract<GeminiTurnPart, { readonly kind: "function_call" }> =>
        part.kind === "function_call",
    );
    const textParts = response.parts
      .filter(
        (part): part is Extract<GeminiTurnPart, { readonly kind: "text" }> => part.kind === "text",
      )
      .map((part) => part.text.trim())
      .filter((t) => t.length > 0);

    if (functionCalls.length === 0) {
      finalModelText = textParts.join("\n\n").trim();
      break;
    }

    // Record model's turn verbatim (including thoughtSignature if present)
    contents.push({
      role: "model",
      parts: response.parts,
    });

    const toolResponseParts: GeminiTurnPart[] = [];
    let turnHadSchemaError = false;

    for (const call of functionCalls) {
      ctx.checkDeadline();

      const isAllowedMvpTool = runAllowedTools.has(call.name as MvpToolName);
      if (isAllowedMvpTool) {
        await ctx.emitEvent({
          type: "progress",
          schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
          stage: "tool",
          toolName: call.name as MvpToolName,
          status: "running",
          message: `Menjalankan tool backend ${call.name}.`,
        });
      }

      let execution;
      try {
        execution = await toolExecutor.executeToolCall(call.name, call.args);
      } catch (toolError) {
        if (isAllowedMvpTool) {
          ctx.recordToolCall(call.name as MvpToolName, "failed");
          await ctx
            .emitEvent({
              type: "progress",
              schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
              stage: "tool",
              toolName: call.name as MvpToolName,
              status: "failed",
              message: `Tool ${call.name} dihentikan karena kendala batas atau status workspace.`,
            })
            .catch(() => undefined);
        }
        throw toolError;
      }

      if (execution.allowed && isAllowedMvpTool) {
        const allowlistedName = call.name as MvpToolName;
        ctx.recordToolCall(allowlistedName, execution.ok ? "done" : "failed");
        await ctx.emitEvent({
          type: "progress",
          schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
          stage: "tool",
          toolName: allowlistedName,
          status: execution.ok ? "done" : "failed",
          message: execution.ok
            ? `Tool ${allowlistedName} selesai.`
            : `Tool ${allowlistedName} mengembalikan status penolakan/kendala tervalidasi.`,
        });
      }

      if (execution.schemaError) {
        turnHadSchemaError = true;
      }

      if (execution.allowed) {
        toolResponseParts.push({
          kind: "function_response",
          ...(call.callId ? { callId: call.callId } : {}),
          name: call.name as MvpToolName,
          response: execution.responsePayload,
        });
      } else {
        // Return error text in user role when model attempted an unallowlisted tool name (`C07`, `FR03`).
        toolResponseParts.push({
          kind: "text",
          text: `PERINGATAN SISTEM: Tool '${sanitizeDisplayText(call.name)}' tidak ada dalam allowlist MVP CariLaba dan ditolak. Gunakan hanya 8 tool yang tersedia atau jawab berdasarkan data yang sah.`,
        });
      }
    }

    if (turnHadSchemaError) {
      invalidToolSchemaRetries += 1;
      // FR03: Allow at most 1 corrective retry on invalid tool call/schema.
      if (invalidToolSchemaRetries > 1) {
        if (toolExecutor.getExecutedFacts().length > 0) {
          break;
        }
        throw new AppError({
          code: "MODEL_UNAVAILABLE",
          message:
            "Model AI berulang kali menghasilkan pemanggilan tool di luar kontrak. Gunakan mode Terpandu (FIXED).",
        });
      }
    }

    contents.push({
      role: "user",
      parts: toolResponseParts,
    });

    if (turn === AGENT_MAX_MODEL_CALLS_PER_RUN - 1) {
      hitMaxModelCallCap = true;
    }
  }

  await ctx.emitEvent({
    type: "progress",
    schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
    stage: "validate",
    status: "running",
    message: "Memvalidasi kecocokan angka dan kontrak jawaban terhadap data backend.",
  });

  // Emit proposal_ref defensively only if a created proposal was not already emitted inside the loop.
  const createdProposal = toolExecutor.getCreatedProposalRef();
  if (createdProposal && !toolExecutor.hasEmittedProposalRef()) {
    await ctx.emitEvent({
      type: "proposal_ref",
      schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
      proposalId: createdProposal.proposalId,
      version: createdProposal.version,
      itemCount: createdProposal.itemCount,
      expiresAt: createdProposal.expiresAt,
      status: createdProposal.status,
    });
  }

  // Handle explicit clarification requests (`AM01–AM06`), filtering options strictly by kind (`PHD-04`)
  // and enforcing grounding + policy validation on `clarification.question` (`PHD-03`).
  const clarification = extractClarificationIfPresent(finalModelText);
  if (clarification.isClarification && !createdProposal) {
    const options: AgentClarificationOption[] = toolExecutor
      .getObservedOptionsForKind(clarification.kind)
      .slice(0, 10)
      .map((opt) => ({
        id: opt.id,
        label: boundDisplayLabel(opt.label, 240),
        kind: opt.kind,
      }));

    const questionSegments = segmentModelTextWithKnownEntityLabels(
      clarification.question,
      toolExecutor.getKnownEntityLabels(),
    );
    const questionGrounding = validateSegmentedNumberGrounding(questionSegments, registry);
    const questionPolicy = validateAgentOutputPolicy({
      text: clarification.question,
      sawUncertainExecution: toolExecutor.sawUncertainExecution,
      hasVerifiedExecution: toolExecutor.sawVerifiedExecution,
    });
    const safeQuestion =
      questionGrounding.valid && questionPolicy.valid
        ? clarification.question
        : "Mohon perjelas cakupan produk, listing, toko, atau parameter harga yang ingin diproses sebelum CariLaba melanjutkan.";

    await ctx.emitEvent({
      type: "progress",
      schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
      stage: "validate",
      status: "done",
      message: "Klarifikasi cakupan diperlukan sebelum melanjutkan.",
    });

    await ctx.emitEvent({
      type: "clarification",
      schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
      kind: clarification.kind,
      question: safeQuestion,
      options,
      requiresReplyToRunId: ctx.runId,
      resetEpoch: ctx.actor.resetEpoch.toString(10),
    });

    return {
      finalStatus: "WAITING_CLARIFICATION",
      clarificationContext: {
        kind: clarification.kind,
        question: safeQuestion,
        optionIds: options.map((o) => o.id),
        observedOptionCount: options.length,
        toolCallsExecuted: toolExecutor.getExecutedToolCallCount(),
      },
      conversationState: toolExecutor.buildConversationState(safeQuestion),
      telemetry: emitBudgetTelemetry("clarification"),
    };
  }

  const disclaimers = collectMandatoryDisclaimers(toolExecutor);
  const composedBlocks = composeDynamicResponseBlocks({
    userMessage: ctx.request.message,
    dataset: toolExecutor.getDatasetSnapshot(),
    registry,
    knownEntityLabels: toolExecutor.getKnownEntityLabels(),
    answerDepth: depthProfile.depth,
  });

  const validateCandidateProse = (rawProse: string) => {
    const boundedProse =
      rawProse.length <= MAX_AGENT_DEEP_SUMMARY_BODY_LENGTH
        ? rawProse
        : `${rawProse.slice(0, MAX_AGENT_DEEP_SUMMARY_BODY_LENGTH - 3).trimEnd()}...`;
    const bodySegments = segmentModelTextWithKnownEntityLabels(
      boundedProse,
      toolExecutor.getKnownEntityLabels(),
    );
    const grounding = validateSegmentedNumberGrounding(bodySegments, registry);
    const policyCheck = validateAgentOutputPolicy({
      text: boundedProse,
      sawUncertainExecution: toolExecutor.sawUncertainExecution,
      hasVerifiedExecution: toolExecutor.sawVerifiedExecution,
    });
    return { boundedProse, bodySegments, grounding, policyCheck };
  };

  let evaluatedProse = finalModelText.length > 0 ? validateCandidateProse(finalModelText) : null;

  // §5E Bounded Corrective Model Turn: if Gemini's prose failed grounding or policy validation,
  // attempt at most 1 bounded corrective rewrite when budget/call-limit/deadline allows.
  if (
    evaluatedProse !== null &&
    (!evaluatedProse.grounding.valid || !evaluatedProse.policyCheck.valid) &&
    budgetGuard.getTelemetry().modelCallsUsed < AGENT_MAX_MODEL_CALLS_PER_RUN
  ) {
    const issueParts: string[] = [];
    if (!evaluatedProse.grounding.valid) {
      issueParts.push(
        `Angka tidak terverifikasi di backend: ${evaluatedProse.grounding.ungroundedTokens.slice(0, 8).join(", ")}.`,
      );
    }
    if (!evaluatedProse.policyCheck.valid) {
      issueParts.push(
        `Pelanggaran kebijakan: ${evaluatedProse.policyCheck.violations.join(", ")}.`,
      );
    }

    const correctiveContents: GeminiConversationContent[] = [
      ...contents,
      { role: "model", parts: [{ kind: "text", text: evaluatedProse.boundedProse }] },
      {
        role: "user",
        parts: [
          {
            kind: "text",
            text: [
              `PERBAIKAN VALIDASI BACKEND: Jawaban sebelumnya ditolak karena: ${issueParts.join(" ")}`,
              "Tulis ulang jawaban Bahasa Indonesia yang jelas dan langsung menjawab permintaan pemilik HANYA menggunakan angka persis yang berasal dari output tool backend di atas.",
              "Jangan menyebut margin kontribusi sebagai laba bersih, jangan mengarang angka/rata-rata baru, dan jangan mengklaim harga toko sudah berubah tanpa status VERIFIED.",
            ].join("\n"),
          },
        ],
      },
    ];

    try {
      ctx.checkDeadline();
      const correctiveResp = await budgetGuard.executeGuardedModelTurn({
        systemInstruction,
        contents: correctiveContents,
        tools: [],
        perCallMaxOutputTokens: depthProfile.perCallMaxOutputTokens,
        signal: ctx.signal,
        timeoutMs: AGENT_MODEL_CALL_TIMEOUT_MS,
        correlationId: ctx.correlationId,
        verifyConsentBeforeCall: verifyLiveConsent,
        verifyWorkspaceBeforeCall: ctx.verifyWorkspaceActive,
      });
      emitBudgetTelemetry("in_progress");
      const correctedText = correctiveResp.parts
        .filter((p): p is Extract<GeminiTurnPart, { readonly kind: "text" }> => p.kind === "text")
        .map((p) => p.text.trim())
        .filter((t) => t.length > 0)
        .join("\n\n")
        .trim();
      if (correctedText.length > 0 && !CLARIFICATION_PREFIX_REGEX.test(correctedText)) {
        const rechecked = validateCandidateProse(correctedText);
        if (rechecked.grounding.valid && rechecked.policyCheck.valid) {
          evaluatedProse = rechecked;
        }
      }
    } catch (err) {
      // Preserve fatal consent/reset errors; fall back safely on transient model/budget exhaustion.
      if (
        err instanceof AppError &&
        (err.code === "CONSENT_REQUIRED" ||
          err.code === "RESET_BUSY" ||
          err.code === "RESET_FAILED" ||
          err.code === "RESET_EPOCH_MISMATCH")
      ) {
        throw err;
      }
    }
  }

  const telemetry = budgetGuard.getTelemetry();

  if (
    evaluatedProse !== null &&
    evaluatedProse.grounding.valid &&
    evaluatedProse.policyCheck.valid
  ) {
    await ctx.emitEvent({
      type: "progress",
      schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
      stage: "validate",
      status: "done",
      message: "Validasi angka dan fakta backend selesai.",
    });

    const factsList = toolExecutor.getExecutedFacts();
    const summaryTemplateId = createdProposal
      ? "proposal_ready"
      : toolExecutor.sawRecommendationProjection
        ? "recommendation_ready"
        : toolExecutor.sawDisallowedOrRefusedToolAttempt && factsList.every((f) => !f.ok)
          ? "safe_refusal"
          : "margin_list";

    const summaryEvent = buildSegmentedGroundedResponseSummary({
      templateId: summaryTemplateId,
      titleSegments: [trustedText("Ringkasan CariLaba AI")],
      bodySegments: evaluatedProse.bodySegments,
      facts: {
        mode: "AGENT",
        modelId: ctx.gateway.modelId,
        modelCallsUsed: telemetry.modelCallsUsed,
        toolCallsExecuted: toolExecutor.getExecutedToolCallCount(),
        executedTools: factsList.map((f) => f.toolName),
        earlyWarningTriggered: telemetry.earlyWarningTriggered,
        composedBlockTypes: composedBlocks.map((b) => b.type),
      },
      disclaimers,
      blocks: composedBlocks,
      registry,
    });

    await ctx.emitEvent(summaryEvent);
    return {
      finalStatus: "COMPLETED",
      conversationState: toolExecutor.buildConversationState(summaryEvent.body),
      telemetry: emitBudgetTelemetry("passed"),
    };
  }

  // C08 & PHD-03/PHD-09 Safety Net: Model prose violated grounding/policy even after corrective
  // attempt, was empty, or hit 6-call cap. Render rich deterministic grounded summary + blocks
  // directly from verified backend datasets (never hiding results behind bare counts).
  await ctx.emitEvent({
    type: "progress",
    schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
    stage: "validate",
    status: "done",
    message: hitMidRunContextBudget
      ? "Batas konteks per proses tercapai setelah data backend diambil; menyusun ringkasan terverifikasi."
      : hitMaxModelCallCap
        ? "Batas maksimum panggilan model AI per proses (6 panggilan) tercapai; menyusun rincian terverifikasi langsung dari data backend."
        : "Menyusun rincian terverifikasi langsung dari data backend agar seluruh angka akurat.",
  });

  const fallbackSummary = buildDeterministicFallbackSummaryFromTools(
    toolExecutor,
    registry,
    disclaimers,
    composedBlocks,
  );
  await ctx.emitEvent(fallbackSummary);

  return {
    finalStatus: "COMPLETED",
    conversationState: toolExecutor.buildConversationState(fallbackSummary.body),
    telemetry: emitBudgetTelemetry("fallback_grounded"),
  };
}
