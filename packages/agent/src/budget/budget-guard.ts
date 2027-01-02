import {
  AGENT_DEFAULT_PER_CALL_MAX_OUTPUT_TOKENS,
  AGENT_MAX_CUMULATIVE_INPUT_TOKENS,
  AGENT_MAX_CUMULATIVE_OUTPUT_TOKENS,
  AGENT_MAX_MODEL_CALLS_PER_RUN,
  AppError,
  computeGeminiCallCostMicroUsd,
  estimateConservativeInputTokens,
  formatUtcBillingMonthStart,
  GeminiGatewayError,
  PINNED_GEMINI_MODEL_ID,
  type AgentBudgetLedgerPort,
  type AgentGeminiGatewayPort,
  type GeminiConversationContent,
  type GeminiFunctionDeclaration,
  type GeminiModelGenerateRequest,
  type GeminiModelTurnResponse,
} from "@carilaba/domain";

export interface AgentRunBudgetGuardOptions {
  readonly budgetLedger: AgentBudgetLedgerPort;
  readonly gateway: AgentGeminiGatewayPort;
  readonly billingProject: string;
  readonly monthlyLimitMicroUsd: bigint;
  readonly earlyWarningMicroUsd: bigint;
  readonly workspaceId: string;
  readonly agentRunId: string;
  readonly now: () => Date;
}

export interface GuardedModelTurnInput {
  readonly systemInstruction: string;
  readonly contents: readonly GeminiConversationContent[];
  readonly tools: readonly GeminiFunctionDeclaration[];
  readonly perCallMaxOutputTokens?: number;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly correlationId?: string;
  readonly verifyConsentBeforeCall: () => Promise<void>;
  readonly verifyWorkspaceBeforeCall: () => Promise<void>;
}

export interface AgentRunBudgetTelemetry {
  readonly modelCallsUsed: number;
  readonly cumulativeInputTokens: number;
  readonly cumulativeOutputTokens: number;
  readonly totalReservedMicroUsd: bigint;
  readonly totalSettledMicroUsd: bigint;
  readonly totalHeldMicroUsd: bigint;
  readonly earlyWarningTriggered: boolean;
}

/**
 * Per-run Gemini Budget & Token Envelope Guard (`CORE-08`, `ADR-009` `DG-CORE-08-A`, `GEMINI_BUDGET.md`).
 *
 * Guarantees:
 * - Zero Prisma/HTTP/Next imports (`packages/agent` purity).
 * - Live workspace reset check (`CP06-F06`) + live DB membership consent check (`CF07`) before EVERY call.
 * - Enforces <= 6 model calls, <= 12,000 cumulative input tokens, and <= 2,000 cumulative billable
 *   output tokens (candidates + thoughts) per run.
 * - Atomic `RESERVE` BEFORE outbound Gemini call -> `SETTLE` on verified `usageMetadata` ->
 *   `HOLD` retaining reserve on timeout / 5xx / unknown usage (`CF09`); `RELEASE` ONLY when
 *   `dispatchMayHaveOccurred === false`.
 */
export class AgentRunBudgetGuard {
  private readonly budgetLedger: AgentBudgetLedgerPort;
  private readonly gateway: AgentGeminiGatewayPort;
  private readonly billingProject: string;
  private readonly monthlyLimitMicroUsd: bigint;
  private readonly earlyWarningMicroUsd: bigint;
  private readonly workspaceId: string;
  private readonly agentRunId: string;
  private readonly now: () => Date;

  private modelCallsUsed = 0;
  private cumulativeInputTokens = 0;
  private cumulativeOutputTokens = 0;
  private totalReservedMicroUsd = 0n;
  private totalSettledMicroUsd = 0n;
  private totalHeldMicroUsd = 0n;
  private earlyWarningTriggered = false;

  constructor(options: AgentRunBudgetGuardOptions) {
    this.budgetLedger = options.budgetLedger;
    this.gateway = options.gateway;
    this.billingProject = options.billingProject;
    this.monthlyLimitMicroUsd = options.monthlyLimitMicroUsd;
    this.earlyWarningMicroUsd = options.earlyWarningMicroUsd;
    this.workspaceId = options.workspaceId;
    this.agentRunId = options.agentRunId;
    this.now = options.now;
  }

  public getTelemetry(): AgentRunBudgetTelemetry {
    return {
      modelCallsUsed: this.modelCallsUsed,
      cumulativeInputTokens: this.cumulativeInputTokens,
      cumulativeOutputTokens: this.cumulativeOutputTokens,
      totalReservedMicroUsd: this.totalReservedMicroUsd,
      totalSettledMicroUsd: this.totalSettledMicroUsd,
      totalHeldMicroUsd: this.totalHeldMicroUsd,
      earlyWarningTriggered: this.earlyWarningTriggered,
    };
  }

  public async executeGuardedModelTurn(
    input: GuardedModelTurnInput,
  ): Promise<GeminiModelTurnResponse> {
    // 1. Re-verify live workspace status/epoch and live DB membership consent BEFORE reserving or calling.
    await input.verifyWorkspaceBeforeCall();
    await input.verifyConsentBeforeCall();

    if (
      this.gateway.modelId !== PINNED_GEMINI_MODEL_ID ||
      this.gateway.pricing.modelId !== PINNED_GEMINI_MODEL_ID ||
      this.gateway.pricing.status !== "APPROVED"
    ) {
      throw new AppError({
        code: "MODEL_UNAVAILABLE",
        message:
          "Model AI tidak sesuai kebijakan pin atau tarif belum disahkan. Gunakan mode Terpandu (FIXED).",
      });
    }

    if (this.gateway.isCircuitOpen?.()) {
      throw new AppError({
        code: "MODEL_UNAVAILABLE",
        message:
          "Layanan AI (Gemini) sedang dalam masa pemulihan gangguan. Gunakan mode Terpandu (FIXED).",
      });
    }

    if (this.modelCallsUsed >= AGENT_MAX_MODEL_CALLS_PER_RUN) {
      throw new AppError({
        code: "BUDGET_LIMIT",
        message: "Batas maksimum panggilan model AI per proses (6 panggilan) telah tercapai.",
      });
    }

    const remainingOutputTokens = AGENT_MAX_CUMULATIVE_OUTPUT_TOKENS - this.cumulativeOutputTokens;
    if (remainingOutputTokens <= 0) {
      throw new AppError({
        code: "BUDGET_LIMIT",
        message:
          "Jawaban kali ini mencapai batas panjang satu proses. Riwayat percakapan tetap tersimpan — silakan lanjutkan dengan pertanyaan lanjutan yang lebih fokus.",
      });
    }

    const requestedMaxOutput =
      input.perCallMaxOutputTokens ?? AGENT_DEFAULT_PER_CALL_MAX_OUTPUT_TOKENS;
    const callMaxOutputTokens = Math.max(1, Math.min(requestedMaxOutput, remainingOutputTokens));

    const generateRequest: GeminiModelGenerateRequest = {
      modelId: PINNED_GEMINI_MODEL_ID,
      systemInstruction: input.systemInstruction,
      contents: input.contents,
      tools: input.tools,
      maxOutputTokens: callMaxOutputTokens,
      temperature: 0,
    };

    let estimatedInputTokens: number | null = null;
    if (this.gateway.countInputTokens) {
      try {
        estimatedInputTokens = await this.gateway.countInputTokens(generateRequest, {
          signal: input.signal,
        });
      } catch {
        estimatedInputTokens = null;
      }
    }
    const effectiveEstimatedInputTokens =
      estimatedInputTokens !== null &&
      Number.isSafeInteger(estimatedInputTokens) &&
      estimatedInputTokens >= 0
        ? estimatedInputTokens
        : estimateConservativeInputTokens(JSON.stringify(generateRequest));

    if (
      this.cumulativeInputTokens + effectiveEstimatedInputTokens >
      AGENT_MAX_CUMULATIVE_INPUT_TOKENS
    ) {
      throw new AppError({
        code: "BUDGET_LIMIT",
        message:
          "Data yang diproses untuk satu giliran ini cukup besar sehingga mencapai batas konteks per proses. Percakapan Anda tetap tersimpan — coba lanjutkan dengan fokus ke produk atau toko tertentu.",
      });
    }

    const computedReserve = computeGeminiCallCostMicroUsd({
      inputTokens: effectiveEstimatedInputTokens,
      outputTokens: callMaxOutputTokens,
      pricing: this.gateway.pricing,
    });
    const reserveMicroUsd = computedReserve > 0n ? computedReserve : 1n;

    const callIndex = this.modelCallsUsed + 1;
    const callNow = this.now();
    const billingMonth = formatUtcBillingMonthStart(callNow);
    const reserveKey = `gemini:run:${this.agentRunId}:call:${callIndex}:reserve`;
    const settleKey = `gemini:run:${this.agentRunId}:call:${callIndex}:settle`;
    const holdKey = `gemini:run:${this.agentRunId}:call:${callIndex}:hold`;
    const releaseKey = `gemini:run:${this.agentRunId}:call:${callIndex}:release`;

    // 2. Atomic PostgreSQL budget reservation BEFORE outbound model call (fail-closed).
    const reservation = await this.budgetLedger.reserveCallBudget({
      billingProject: this.billingProject,
      billingMonth,
      monthlyLimitMicroUsd: this.monthlyLimitMicroUsd,
      earlyWarningMicroUsd: this.earlyWarningMicroUsd,
      workspaceId: this.workspaceId,
      agentRunId: this.agentRunId,
      modelId: this.gateway.modelId,
      pricingVersion: this.gateway.pricing.pricingVersion,
      estimatedInputTokens: effectiveEstimatedInputTokens,
      maxOutputTokens: callMaxOutputTokens,
      reserveMicroUsd,
      idempotencyKey: reserveKey,
      now: callNow,
    });

    this.modelCallsUsed = callIndex;
    this.totalReservedMicroUsd += reservation.reservedMicroUsd;
    if (reservation.earlyWarningTriggered) {
      this.earlyWarningTriggered = true;
    }

    // 3. Outbound Gemini call with strict settlement vs HOLD vs pre-dispatch RELEASE.
    try {
      const response = await this.gateway.generateTurn(generateRequest, {
        signal: input.signal,
        timeoutMs: input.timeoutMs,
        ...(input.correlationId ? { correlationId: input.correlationId } : {}),
      });

      this.cumulativeInputTokens += response.usage.inputTokens;
      this.cumulativeOutputTokens += response.usage.totalBillableOutputTokens;

      const actualMicroUsd = computeGeminiCallCostMicroUsd({
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.totalBillableOutputTokens,
        pricing: this.gateway.pricing,
      });

      const settleResult = await this.budgetLedger.settleCallBudget({
        billingProject: this.billingProject,
        billingMonth,
        monthlyLimitMicroUsd: this.monthlyLimitMicroUsd,
        earlyWarningMicroUsd: this.earlyWarningMicroUsd,
        workspaceId: this.workspaceId,
        agentRunId: this.agentRunId,
        modelId: this.gateway.modelId,
        pricingVersion: this.gateway.pricing.pricingVersion,
        reservedMicroUsd: reservation.reservedMicroUsd,
        actualInputTokens: response.usage.inputTokens,
        actualOutputTokens: response.usage.totalBillableOutputTokens,
        thoughtsTokens: response.usage.thoughtsTokens,
        actualMicroUsd,
        providerRequestId: response.usage.providerRequestId,
        reserveIdempotencyKey: reserveKey,
        settleIdempotencyKey: settleKey,
        now: this.now(),
      });

      this.totalSettledMicroUsd += settleResult.actualMicroUsd;
      if (settleResult.earlyWarningTriggered) {
        this.earlyWarningTriggered = true;
      }

      return response;
    } catch (error) {
      const dispatchMayHaveOccurred =
        error instanceof GeminiGatewayError ? error.dispatchMayHaveOccurred : true;

      if (!dispatchMayHaveOccurred) {
        await this.budgetLedger
          .releasePreDispatchReservation({
            billingProject: this.billingProject,
            billingMonth,
            workspaceId: this.workspaceId,
            agentRunId: this.agentRunId,
            modelId: this.gateway.modelId,
            pricingVersion: this.gateway.pricing.pricingVersion,
            reservedMicroUsd: reservation.reservedMicroUsd,
            reason: error instanceof AppError ? error.code : "PRE_DISPATCH_ERROR",
            reserveIdempotencyKey: reserveKey,
            releaseIdempotencyKey: releaseKey,
            now: this.now(),
          })
          .catch(() => undefined);
      } else {
        this.totalHeldMicroUsd += reservation.reservedMicroUsd;
        await this.budgetLedger
          .holdCallBudgetOnUnknownUsage({
            billingProject: this.billingProject,
            billingMonth,
            workspaceId: this.workspaceId,
            agentRunId: this.agentRunId,
            modelId: this.gateway.modelId,
            pricingVersion: this.gateway.pricing.pricingVersion,
            heldMicroUsd: reservation.reservedMicroUsd,
            reason:
              error instanceof AppError
                ? `${error.code}:UNKNOWN_USAGE_AFTER_DISPATCH`
                : "UNKNOWN_USAGE_AFTER_DISPATCH",
            reserveIdempotencyKey: reserveKey,
            holdIdempotencyKey: holdKey,
            now: this.now(),
          })
          .catch(() => undefined);
      }

      throw error;
    }
  }
}
