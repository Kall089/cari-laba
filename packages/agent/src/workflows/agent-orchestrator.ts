import {
  AGENT_CLARIFICATION_KINDS,
  AGENT_EVENT_SCHEMA_VERSION,
  AGENT_MAX_MODEL_CALLS_PER_RUN,
  AGENT_MODEL_CALL_TIMEOUT_MS,
  AppError,
  isGeminiConsentActive,
  parseDecimalRate,
  parseIdrString,
  type ActorContext,
  type AgentActivityReadPort,
  type AgentBudgetLedgerPort,
  type AgentCatalogReadPort,
  type AgentClarificationKind,
  type AgentClarificationOption,
  type AgentCostConfigReadPort,
  type AgentEventPayload,
  type AgentGeminiGatewayPort,
  type AgentProposalReadPort,
  type AgentRecommendationPort,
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
  buildAgentSystemInstruction,
  buildInitialAgentUserContent,
  requiresOutboundGeminiCall,
} from "../gemini/context-builder";
import { convertPercentLiteralToDecimalRateString } from "../router/local-router";
import {
  extractExplicitIdrMentions,
  extractExplicitRelativeChangeMentions,
  extractExplicitTargetMarginMentions,
} from "../tools/provenance-parser";
import { AgentToolExecutor, MVP_GEMINI_FUNCTION_DECLARATIONS } from "../tools/tool-registry";
import {
  boundDisplayLabel,
  buildApprovalRefusalSummary,
  buildGroundedResponseSummary,
  buildGreetingSummary,
  buildOfftopicSummary,
  buildSegmentedGroundedResponseSummary,
  CONTRIBUTION_MARGIN_DISCLAIMER,
  ESTIMATED_COST_DISCLAIMER,
  INCOMPLETE_COST_DISCLAIMER,
  MAX_SUMMARY_BODY_LENGTH,
  PROJECTION_SENSITIVITY_DISCLAIMER,
  PROPOSAL_DEFERRED_CORE09_DISCLAIMER,
  sanitizeDisplayText,
  trustedText,
  TrustedNumberRegistry,
  untrustedLabel,
  validateSegmentedNumberGrounding,
  type GroundedTextSegment,
} from "../validator/templates-and-grounding";

const CLARIFICATION_PREFIX_REGEX = /^\[KLARIFIKASI:([a-z_]+)\]\s*(.+)$/is;
const UNCERTAIN_EXECUTION_DISCLAIMER =
  "Terdapat eksekusi berstatus UNKNOWN atau UNVERIFIED. Harga aktual marketplace belum dapat dipastikan dan tidak boleh dilakukan retry paksa tanpa rekonsiliasi.";
const STALE_DATA_DISCLAIMER =
  "Sebagian data belum lengkap, tidak tersedia, atau berstatus usang (STALE); lakukan sinkronisasi atau lengkapi data sebelum mengambil keputusan harga.";

const VALID_CLARIFICATION_KINDS: ReadonlySet<string> = new Set<string>(AGENT_CLARIFICATION_KINDS);

export interface AgentWorkflowExecutionContext {
  readonly actor: ActorContext;
  readonly runId: string;
  readonly request: CreateAgentRunRequest;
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
  readonly now: () => Date;
}

export interface AgentWorkflowExecutionOutcome {
  readonly finalStatus: "COMPLETED" | "WAITING_CLARIFICATION";
  readonly clarificationContext?: Readonly<Record<string, unknown>>;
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

function seedRegistryFromValidatedUserMessage(
  registry: TrustedNumberRegistry,
  message: string,
): void {
  for (const idrStr of extractExplicitIdrMentions(message).keys()) {
    try {
      registry.addIdr(parseIdrString(idrStr, "userIdr"));
    } catch {
      // Ignore
    }
  }
  for (const rateStr of extractExplicitTargetMarginMentions(message).keys()) {
    try {
      registry.addDecimalRatePercent(parseDecimalRate(rateStr, "userTargetRate"));
    } catch {
      // Ignore
    }
  }
  for (const relStr of extractExplicitRelativeChangeMentions(message).keys()) {
    try {
      registry.addDecimalRatePercent(parseDecimalRate(relStr, "userRelRate"));
    } catch {
      // Ignore
    }
  }
  // Register threshold percentages mentioned by user (e.g. "di bawah 10%") using pure string math.
  for (const m of message.matchAll(/\b(\d{1,2}(?:[.,]\d{1,2})?)\s*%/g)) {
    const rateStr = convertPercentLiteralToDecimalRateString(m[1] ?? "");
    if (rateStr) {
      try {
        registry.addDecimalRatePercent(parseDecimalRate(rateStr, "pct"));
      } catch {
        // Ignore
      }
    }
  }
  if (/\b7\s*(?:hari|h|d)\b/i.test(message)) {
    registry.addInteger(7);
  }
  if (/\b30\s*(?:hari|h|d)\b/i.test(message)) {
    registry.addInteger(30);
  }
}

/**
 * Splits model prose into `trusted_text` and `untrusted_label` segments ONLY for exact multi-char
 * entity names (containing letters, length >= 4, bounded by non-digit/non-word boundaries) so
 * product names containing digits (e.g., "Kemeja Linen 2026") do not cause false validator rejections
 * while NEVER performing global digit stripping (`CP07-F01`).
 */
function segmentModelTextWithKnownEntityLabels(
  text: string,
  knownEntityLabels: readonly string[],
): readonly GroundedTextSegment[] {
  const candidates = knownEntityLabels
    .filter((label) => label.length >= 4 && /[A-Za-z]/.test(label))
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
) {
  const facts = executor.getExecutedFacts();
  const lines = facts.flatMap((f) => f.summaryLines).slice(0, 12);
  const bodySegments: GroundedTextSegment[] = [];

  if (lines.length === 0) {
    bodySegments.push(
      trustedText(
        "Permintaan telah diproses, namun tidak terdapat fakta numerik terverifikasi dari backend untuk ditampilkan. Gunakan mode Terpandu (FIXED) untuk analisis terstruktur.",
      ),
    );
  } else {
    bodySegments.push(trustedText("Ringkasan fakta terverifikasi dari backend CariLaba:\n"));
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
          "Hasil backend telah diproses, tetapi respons teks gagal validasi kecocokan angka. Tinjau data produk/rekomendasi melalui halaman Produk atau gunakan mode Terpandu (FIXED).",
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
        : "margin_list",
    titleSegments: [trustedText("Hasil Analisis CariLaba")],
    bodySegments: clampedBody,
    facts: {
      mode: "AGENT",
      fallbackGroundedRendererUsed: true,
      executedTools: facts.map((f) => f.toolName),
    },
    disclaimers,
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
      await ctx.emitEvent(buildGreetingSummary());
    } else if (preRoute.kind === "offtopic") {
      await ctx.emitEvent(buildOfftopicSummary());
    } else if (preRoute.kind === "approval_refusal") {
      await ctx.emitEvent(buildApprovalRefusalSummary());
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
  seedRegistryFromValidatedUserMessage(registry, ctx.request.message);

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

  const structuredWorkflowPricing =
    ctx.request.workflow?.pricing ??
    (ctx.request.workflow?.targetMarginPct
      ? {
          mode: "TARGET_MARGIN" as const,
          targetMargin: ctx.request.workflow.targetMarginPct,
        }
      : undefined);

  const toolExecutor = new AgentToolExecutor({
    actor: ctx.actor,
    runId: ctx.runId,
    userMessage: ctx.request.message,
    structuredWorkflowPricing,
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

  const systemInstruction = buildAgentSystemInstruction();
  const contents: GeminiConversationContent[] = [buildInitialAgentUserContent(ctx.request)];

  await ctx.emitEvent({
    type: "progress",
    schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
    stage: "plan",
    status: "running",
    message: "Menyusun rencana analisis dengan model AI (Gemini).",
  });

  let invalidToolSchemaRetries = 0;
  let finalModelText = "";

  for (let turn = 0; turn < AGENT_MAX_MODEL_CALLS_PER_RUN; turn += 1) {
    ctx.checkDeadline();

    const response = await budgetGuard.executeGuardedModelTurn({
      systemInstruction,
      contents,
      tools: MVP_GEMINI_FUNCTION_DECLARATIONS,
      signal: ctx.signal,
      timeoutMs: AGENT_MODEL_CALL_TIMEOUT_MS,
      correlationId: ctx.correlationId,
      verifyConsentBeforeCall: verifyLiveConsent,
      verifyWorkspaceBeforeCall: ctx.verifyWorkspaceActive,
    });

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

      const isKnownMvpTool = MVP_GEMINI_FUNCTION_DECLARATIONS.some((d) => d.name === call.name);
      if (isKnownMvpTool) {
        await ctx.emitEvent({
          type: "progress",
          schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
          stage: "tool",
          toolName: call.name as MvpToolName,
          status: "running",
          message: `Menjalankan tool backend ${call.name}.`,
        });
      }

      const execution = await toolExecutor.executeToolCall(call.name, call.args);

      if (execution.allowed) {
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
  }

  await ctx.emitEvent({
    type: "progress",
    schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
    stage: "validate",
    status: "running",
    message: "Memvalidasi kecocokan angka dan kontrak jawaban terhadap data backend.",
  });

  // Emit proposal_ref ONLY if a real persisted proposal was created via `proposalCreationPort`.
  const createdProposal = toolExecutor.getCreatedProposalRef();
  if (createdProposal) {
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

  // Handle explicit clarification requests (`AM01–AM06`).
  const clarification = extractClarificationIfPresent(finalModelText);
  if (clarification.isClarification && !createdProposal) {
    const options: AgentClarificationOption[] = toolExecutor
      .getObservedOptions()
      .slice(0, 10)
      .map((opt) => ({
        id: opt.id,
        label: boundDisplayLabel(opt.label, 240),
        kind: opt.kind,
      }));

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
      question: clarification.question,
      options,
      requiresReplyToRunId: ctx.runId,
      resetEpoch: ctx.actor.resetEpoch.toString(10),
    });

    return {
      finalStatus: "WAITING_CLARIFICATION",
      clarificationContext: {
        kind: clarification.kind,
        observedOptionCount: options.length,
        toolCallsExecuted: toolExecutor.getExecutedToolCallCount(),
      },
    };
  }

  const disclaimers = collectMandatoryDisclaimers(toolExecutor);
  const telemetry = budgetGuard.getTelemetry();

  if (finalModelText.length > 0) {
    const boundedProse =
      finalModelText.length <= MAX_SUMMARY_BODY_LENGTH
        ? finalModelText
        : `${finalModelText.slice(0, MAX_SUMMARY_BODY_LENGTH - 3).trimEnd()}...`;
    const bodySegments = segmentModelTextWithKnownEntityLabels(
      boundedProse,
      toolExecutor.getKnownEntityLabels(),
    );
    const grounding = validateSegmentedNumberGrounding(bodySegments, registry);

    if (grounding.valid) {
      await ctx.emitEvent({
        type: "progress",
        schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
        stage: "validate",
        status: "done",
        message: "Validasi angka dan fakta backend selesai.",
      });

      const summaryEvent = buildSegmentedGroundedResponseSummary({
        templateId: createdProposal
          ? "proposal_ready"
          : toolExecutor.sawRecommendationProjection
            ? "recommendation_ready"
            : "margin_list",
        titleSegments: [trustedText("Ringkasan CariLaba AI")],
        bodySegments,
        facts: {
          mode: "AGENT",
          modelId: ctx.gateway.modelId,
          modelCallsUsed: telemetry.modelCallsUsed,
          toolCallsExecuted: toolExecutor.getExecutedToolCallCount(),
          executedTools: toolExecutor.getExecutedFacts().map((f) => f.toolName),
          earlyWarningTriggered: telemetry.earlyWarningTriggered,
        },
        disclaimers,
        registry,
      });

      await ctx.emitEvent(summaryEvent);
      return { finalStatus: "COMPLETED" };
    }
  }

  // C08 Safety Net: Model prose contained ungrounded/hallucinated number(s) or was empty.
  // Never emit hallucinated figures — render deterministic grounded summary from tool facts.
  await ctx.emitEvent({
    type: "progress",
    schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
    stage: "validate",
    status: "done",
    message:
      "Teks model tidak lolos validasi angka; menyusun ringkasan terverifikasi langsung dari fakta backend.",
  });

  const fallbackSummary = buildDeterministicFallbackSummaryFromTools(
    toolExecutor,
    registry,
    disclaimers,
  );
  await ctx.emitEvent(fallbackSummary);

  return { finalStatus: "COMPLETED" };
}
