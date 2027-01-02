import {
  AGENT_MODEL_CALL_TIMEOUT_MS,
  DEFAULT_GEMINI_3_1_FLASH_LITE_PRICING,
  GeminiGatewayError,
  MVP_TOOL_NAMES,
  PINNED_GEMINI_MODEL_ID,
  type AgentGeminiGatewayPort,
  type GeminiConversationContent,
  type GeminiFunctionDeclaration,
  type GeminiModelGenerateRequest,
  type GeminiModelTurnResponse,
  type GeminiPricingSnapshotConfig,
  type GeminiTurnPart,
  type MvpToolName,
} from "@carilaba/domain";
import { z } from "zod";

import { redactSensitiveText } from "../contracts/errors";

const DEFAULT_GEMINI_BASE_URL = "https://generativelanguage.googleapis.com";
const DEFAULT_CB_FAILURE_THRESHOLD = 3;
const DEFAULT_CB_FAILURE_WINDOW_MS = 5 * 60_000;
const DEFAULT_CB_COOLDOWN_MS = 10 * 60_000;

const ALLOWLISTED_TOOL_SET: ReadonlySet<string> = new Set<string>(MVP_TOOL_NAMES);

const geminiWirePartSchema = z
  .object({
    text: z.string().optional(),
    thought: z.boolean().optional(),
    thoughtSignature: z.string().optional(),
    functionCall: z
      .object({
        id: z.string().optional(),
        name: z.string().min(1),
        args: z.unknown().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

const geminiGenerateContentResponseSchema = z
  .object({
    candidates: z
      .array(
        z
          .object({
            content: z
              .object({
                role: z.string().optional(),
                parts: z.array(geminiWirePartSchema).optional(),
              })
              .passthrough()
              .optional(),
            finishReason: z.string().optional(),
          })
          .passthrough(),
      )
      .optional(),
    usageMetadata: z
      .object({
        promptTokenCount: z.number().int().min(0),
        candidatesTokenCount: z.number().int().min(0).optional(),
        thoughtsTokenCount: z.number().int().min(0).optional(),
        totalTokenCount: z.number().int().min(0).optional(),
      })
      .passthrough()
      .optional(),
    modelVersion: z.string().optional(),
    responseId: z.string().optional(),
  })
  .passthrough();

const geminiCountTokensResponseSchema = z
  .object({
    totalTokens: z.number().int().min(0),
  })
  .passthrough();

export interface GeminiCircuitBreakerOptions {
  readonly failureThreshold?: number;
  readonly failureWindowMs?: number;
  readonly cooldownMs?: number;
}

export type GeminiTelemetryObserver = (entry: string) => void;

export interface GeminiRestModelGatewayOptions {
  readonly apiKey: string;
  readonly modelId?: string;
  readonly baseUrl?: string;
  readonly pricing?: GeminiPricingSnapshotConfig;
  readonly fetchFn?: typeof fetch;
  readonly now?: () => Date;
  readonly circuitBreaker?: GeminiCircuitBreakerOptions;
  readonly enableRemoteCountTokens?: boolean;
  readonly telemetryObserver?: GeminiTelemetryObserver;
}

function scrubSecretFromText(raw: string, apiKey: string): string {
  const withoutKey = apiKey.length >= 4 ? raw.split(apiKey).join("[REDACTED_API_KEY]") : raw;
  return redactSensitiveText(withoutKey).slice(0, 400);
}

function parseRetryAfterHeader(value: string | null): number | undefined {
  if (!value) {
    return undefined;
  }
  const parsed = Number.parseInt(value.trim(), 10);
  if (Number.isSafeInteger(parsed) && parsed > 0 && parsed <= 86_400) {
    return parsed;
  }
  return undefined;
}

function serializeConversationContents(
  contents: readonly GeminiConversationContent[],
): Array<Record<string, unknown>> {
  return contents.map((turn) => ({
    role: turn.role,
    parts: turn.parts.map((part) => {
      switch (part.kind) {
        case "text":
          return { text: part.text };
        case "function_call":
          return {
            functionCall: {
              ...(part.callId ? { id: part.callId } : {}),
              name: part.name,
              args:
                part.args !== null && typeof part.args === "object" && !Array.isArray(part.args)
                  ? part.args
                  : {},
            },
            ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
          };
        case "function_response":
          return {
            functionResponse: {
              ...(part.callId ? { id: part.callId } : {}),
              name: part.name,
              response: part.response,
            },
          };
      }
    }),
  }));
}

function serializeFunctionDeclarations(
  tools: readonly GeminiFunctionDeclaration[],
): Array<Record<string, unknown>> {
  return tools.map((tool) => {
    if (!ALLOWLISTED_TOOL_SET.has(tool.name)) {
      throw new GeminiGatewayError({
        code: "VALIDATION_ERROR",
        message: "Deklarasi tool di luar allowlist MVP ditolak sebelum pengiriman ke Gemini.",
        dispatchMayHaveOccurred: false,
      });
    }
    return {
      name: tool.name,
      description: tool.description,
      parametersJsonSchema: tool.parametersJsonSchema,
    };
  });
}

function buildGenerateContentBody(request: GeminiModelGenerateRequest): Record<string, unknown> {
  const declarations = serializeFunctionDeclarations(request.tools);
  return {
    systemInstruction: {
      parts: [{ text: request.systemInstruction }],
    },
    contents: serializeConversationContents(request.contents),
    ...(declarations.length > 0
      ? {
          tools: [{ functionDeclarations: declarations }],
          toolConfig: {
            functionCallingConfig: {
              mode: "AUTO",
            },
          },
        }
      : {}),
    generationConfig: {
      temperature: 0,
      maxOutputTokens: request.maxOutputTokens,
    },
  };
}

/**
 * Concrete Gemini REST API gateway (`packages/integrations`, `ADR-009` `DG-CORE-08-D`).
 *
 * Security, budget & reliability invariants:
 * - Zero new production npm dependencies (uses native Node `fetch` + `AbortSignal` + Zod).
 * - Pinned strictly to `gemini-3.1-flash-lite`; refuses any unapproved model switch (`dispatchMayHaveOccurred: false`).
 * - Never enables Google Search, Maps grounding, or code-execution tools.
 * - Sends `GEMINI_API_KEY` exclusively in `x-goog-api-key` header (NEVER in URL query parameters) and
 *   scrubs credentials from all thrown error messages.
 * - Enforces <= `10,000ms` per-call timeout and circuit breaker (`3` provider failures within `5m` -> `10m` open).
 * - Accurately sets `dispatchMayHaveOccurred: true` whenever an HTTP call started and timed out, returned `5xx`,
 *   dropped mid-stream, or omitted `usageMetadata`, ensuring `BudgetGuard` records `HOLD` (`CF09`).
 */
export class GeminiRestModelGateway implements AgentGeminiGatewayPort {
  public readonly providerId = "gemini" as const;
  public readonly modelId: string;
  public readonly pricing: GeminiPricingSnapshotConfig;

  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => Date;
  private readonly enableRemoteCountTokens: boolean;
  private readonly telemetryObserver?: GeminiTelemetryObserver;

  private readonly cbFailureThreshold: number;
  private readonly cbFailureWindowMs: number;
  private readonly cbCooldownMs: number;
  private recentFailureTimestampsMs: number[] = [];
  private circuitOpenUntilMs: number | null = null;

  constructor(options: GeminiRestModelGatewayOptions) {
    this.apiKey = options.apiKey.trim();
    this.modelId = (options.modelId ?? PINNED_GEMINI_MODEL_ID).trim();
    this.baseUrl = (options.baseUrl ?? DEFAULT_GEMINI_BASE_URL).trim().replace(/\/+$/, "");
    this.pricing = options.pricing ?? DEFAULT_GEMINI_3_1_FLASH_LITE_PRICING;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.now = options.now ?? (() => new Date());
    this.enableRemoteCountTokens = options.enableRemoteCountTokens ?? false;
    this.telemetryObserver = options.telemetryObserver;

    this.cbFailureThreshold = Math.max(
      1,
      options.circuitBreaker?.failureThreshold ?? DEFAULT_CB_FAILURE_THRESHOLD,
    );
    this.cbFailureWindowMs = Math.max(
      1_000,
      options.circuitBreaker?.failureWindowMs ?? DEFAULT_CB_FAILURE_WINDOW_MS,
    );
    this.cbCooldownMs = Math.max(
      1_000,
      options.circuitBreaker?.cooldownMs ?? DEFAULT_CB_COOLDOWN_MS,
    );
  }

  public isCircuitOpen(): boolean {
    if (this.circuitOpenUntilMs === null) {
      return false;
    }
    if (this.now().getTime() >= this.circuitOpenUntilMs) {
      this.circuitOpenUntilMs = null;
      this.recentFailureTimestampsMs = [];
      return false;
    }
    return true;
  }

  private recordProviderFailure(): void {
    const nowMs = this.now().getTime();
    const windowCutoff = nowMs - this.cbFailureWindowMs;
    this.recentFailureTimestampsMs = this.recentFailureTimestampsMs.filter(
      (ts) => ts >= windowCutoff,
    );
    this.recentFailureTimestampsMs.push(nowMs);
    if (this.recentFailureTimestampsMs.length >= this.cbFailureThreshold) {
      this.circuitOpenUntilMs = nowMs + this.cbCooldownMs;
    }
  }

  private recordProviderSuccess(): void {
    this.recentFailureTimestampsMs = [];
    this.circuitOpenUntilMs = null;
  }

  private assertPreDispatchReady(request: GeminiModelGenerateRequest, signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw new GeminiGatewayError({
        code: "MODEL_UNAVAILABLE",
        message: "Permintaan ke model AI dibatalkan sebelum pengiriman.",
        dispatchMayHaveOccurred: false,
      });
    }

    if (this.apiKey.length === 0) {
      throw new GeminiGatewayError({
        code: "MODEL_UNAVAILABLE",
        message: "Kunci API Gemini belum dikonfigurasi. Gunakan mode Terpandu (FIXED).",
        dispatchMayHaveOccurred: false,
      });
    }

    if (
      this.modelId !== PINNED_GEMINI_MODEL_ID ||
      request.modelId !== PINNED_GEMINI_MODEL_ID ||
      this.pricing.modelId !== PINNED_GEMINI_MODEL_ID
    ) {
      throw new GeminiGatewayError({
        code: "MODEL_UNAVAILABLE",
        message:
          "Model AI tidak sesuai pin kebijakan (gemini-3.1-flash-lite). Pergantian model otomatis dinonaktifkan.",
        dispatchMayHaveOccurred: false,
      });
    }

    if (this.pricing.status !== "APPROVED") {
      throw new GeminiGatewayError({
        code: "MODEL_UNAVAILABLE",
        message: "Konfigurasi tarif model AI belum disahkan.",
        dispatchMayHaveOccurred: false,
      });
    }

    if (request.temperature !== 0) {
      throw new GeminiGatewayError({
        code: "VALIDATION_ERROR",
        message: "Konfigurasi temperature Gemini wajib 0.",
        dispatchMayHaveOccurred: false,
      });
    }

    if (
      !Number.isSafeInteger(request.maxOutputTokens) ||
      request.maxOutputTokens < 1 ||
      request.maxOutputTokens > 2_000
    ) {
      throw new GeminiGatewayError({
        code: "VALIDATION_ERROR",
        message: "Batas maxOutputTokens Gemini di luar envelope yang diizinkan.",
        dispatchMayHaveOccurred: false,
      });
    }

    if (this.isCircuitOpen()) {
      throw new GeminiGatewayError({
        code: "MODEL_UNAVAILABLE",
        message:
          "Layanan AI (Gemini) sedang dalam masa pemulihan gangguan (circuit breaker terbuka). Gunakan mode Terpandu (FIXED).",
        dispatchMayHaveOccurred: false,
      });
    }
  }

  public async countInputTokens(
    request: GeminiModelGenerateRequest,
    options?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ): Promise<number | null> {
    if (!this.enableRemoteCountTokens) {
      return null;
    }
    this.assertPreDispatchReady(request, options?.signal);

    const url = `${this.baseUrl}/v1beta/models/${encodeURIComponent(this.modelId)}:countTokens`;
    const wireBody = {
      generateContentRequest: {
        model: `models/${this.modelId}`,
        ...buildGenerateContentBody(request),
      },
    };
    const serialized = JSON.stringify(wireBody);

    const boundedTimeoutMs = Math.max(
      250,
      Math.min(options?.timeoutMs ?? 3_000, AGENT_MODEL_CALL_TIMEOUT_MS),
    );
    const controller = new AbortController();
    const onParentAbort = (): void => controller.abort();
    options?.signal?.addEventListener("abort", onParentAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), boundedTimeoutMs);

    try {
      const response = await this.fetchFn(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": this.apiKey,
        },
        body: serialized,
        signal: controller.signal,
      });
      if (!response.ok) {
        return null;
      }
      const rawJson: unknown = await response.json();
      const parsed = geminiCountTokensResponseSchema.safeParse(rawJson);
      return parsed.success ? parsed.data.totalTokens : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      options?.signal?.removeEventListener("abort", onParentAbort);
    }
  }

  private emitTelemetry(payload: {
    readonly event: string;
    readonly outcome: "ok" | "error" | "circuit_open";
    readonly latencyMs: number;
    readonly correlationId?: string;
    readonly statusCode?: number;
    readonly errorCode?: string;
    readonly inputTokens?: number;
    readonly outputTokens?: number;
  }): void {
    if (!this.telemetryObserver) {
      return;
    }
    this.telemetryObserver(
      JSON.stringify({
        ts: this.now().toISOString(),
        service: "carilaba-gemini-gateway",
        modelId: this.modelId,
        ...payload,
      }),
    );
  }

  public async generateTurn(
    request: GeminiModelGenerateRequest,
    options?: {
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
      readonly correlationId?: string;
    },
  ): Promise<GeminiModelTurnResponse> {
    const startMs = this.now().getTime();
    try {
      this.assertPreDispatchReady(request, options?.signal);
    } catch (error) {
      this.emitTelemetry({
        event: "gemini_generate_turn",
        outcome: this.isCircuitOpen() ? "circuit_open" : "error",
        latencyMs: Math.max(0, this.now().getTime() - startMs),
        ...(options?.correlationId ? { correlationId: options.correlationId } : {}),
        errorCode: error instanceof GeminiGatewayError ? error.code : "MODEL_UNAVAILABLE",
      });
      throw error;
    }

    const wireBody = buildGenerateContentBody(request);
    const serializedBody = JSON.stringify(wireBody);
    const endpointUrl = `${this.baseUrl}/v1beta/models/${encodeURIComponent(this.modelId)}:generateContent`;

    const effectiveTimeoutMs = Math.max(
      100,
      Math.min(options?.timeoutMs ?? AGENT_MODEL_CALL_TIMEOUT_MS, AGENT_MODEL_CALL_TIMEOUT_MS),
    );

    const controller = new AbortController();
    let timedOutLocally = false;
    const onParentAbort = (): void => controller.abort();
    options?.signal?.addEventListener("abort", onParentAbort, { once: true });
    const timer = setTimeout(() => {
      timedOutLocally = true;
      controller.abort();
    }, effectiveTimeoutMs);

    let response: Response;
    try {
      response = await this.fetchFn(endpointUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": this.apiKey,
        },
        body: serializedBody,
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(timer);
      options?.signal?.removeEventListener("abort", onParentAbort);
      this.recordProviderFailure();

      this.emitTelemetry({
        event: "gemini_generate_turn",
        outcome: "error",
        latencyMs: Math.max(0, this.now().getTime() - startMs),
        ...(options?.correlationId ? { correlationId: options.correlationId } : {}),
        errorCode: timedOutLocally ? "MODEL_TIMEOUT" : "MODEL_UNAVAILABLE",
      });

      const rawCause = error instanceof Error ? error.message : "Network error";
      const safeDetail = scrubSecretFromText(rawCause, this.apiKey);
      throw new GeminiGatewayError({
        code: "MODEL_UNAVAILABLE",
        message: timedOutLocally
          ? "Batas waktu panggilan model AI (10 detik) terlampaui. Gunakan mode Terpandu (FIXED)."
          : `Gagal menghubungi layanan model AI (${safeDetail}). Gunakan mode Terpandu (FIXED).`,
        dispatchMayHaveOccurred: true,
      });
    }

    try {
      const providerRequestId =
        response.headers.get("x-goog-request-id") ?? response.headers.get("x-request-id") ?? null;

      if (response.status === 429) {
        const retryAfter = parseRetryAfterHeader(response.headers.get("retry-after"));
        this.emitTelemetry({
          event: "gemini_generate_turn",
          outcome: "error",
          latencyMs: Math.max(0, this.now().getTime() - startMs),
          ...(options?.correlationId ? { correlationId: options.correlationId } : {}),
          statusCode: 429,
          errorCode: "RATE_LIMITED",
        });
        throw new GeminiGatewayError({
          code: "RATE_LIMITED",
          message:
            "Kuota sementara penyedia model AI (Gemini 429) sedang penuh. Silakan coba lagi atau gunakan mode Terpandu (FIXED).",
          // Explicit 429 admission rejection occurs before generation billing; distinct from timeout/5xx.
          dispatchMayHaveOccurred: false,
          ...(retryAfter !== undefined ? { retryAfter } : {}),
        });
      }

      if (response.status === 401 || response.status === 403) {
        this.emitTelemetry({
          event: "gemini_generate_turn",
          outcome: "error",
          latencyMs: Math.max(0, this.now().getTime() - startMs),
          ...(options?.correlationId ? { correlationId: options.correlationId } : {}),
          statusCode: response.status,
          errorCode: "MODEL_UNAVAILABLE",
        });
        throw new GeminiGatewayError({
          code: "MODEL_UNAVAILABLE",
          message:
            "Autentikasi ke penyedia model AI ditolak. Gunakan mode Terpandu (FIXED) sementara konfigurasi diperiksa.",
          dispatchMayHaveOccurred: false,
        });
      }

      if (response.status >= 500) {
        this.recordProviderFailure();
        this.emitTelemetry({
          event: "gemini_generate_turn",
          outcome: "error",
          latencyMs: Math.max(0, this.now().getTime() - startMs),
          ...(options?.correlationId ? { correlationId: options.correlationId } : {}),
          statusCode: response.status,
          errorCode: "MODEL_UNAVAILABLE",
        });
        throw new GeminiGatewayError({
          code: "MODEL_UNAVAILABLE",
          message: `Layanan model AI mengalami gangguan (${response.status}). Gunakan mode Terpandu (FIXED).`,
          dispatchMayHaveOccurred: true,
        });
      }

      if (!response.ok) {
        this.emitTelemetry({
          event: "gemini_generate_turn",
          outcome: "error",
          latencyMs: Math.max(0, this.now().getTime() - startMs),
          ...(options?.correlationId ? { correlationId: options.correlationId } : {}),
          statusCode: response.status,
          errorCode: "MODEL_UNAVAILABLE",
        });
        throw new GeminiGatewayError({
          code: "MODEL_UNAVAILABLE",
          message: `Permintaan ke layanan model AI gagal (${response.status}). Gunakan mode Terpandu (FIXED).`,
          dispatchMayHaveOccurred: true,
        });
      }

      let rawJson: unknown;
      try {
        rawJson = await response.json();
      } catch {
        this.recordProviderFailure();
        this.emitTelemetry({
          event: "gemini_generate_turn",
          outcome: "error",
          latencyMs: Math.max(0, this.now().getTime() - startMs),
          ...(options?.correlationId ? { correlationId: options.correlationId } : {}),
          statusCode: response.status,
          errorCode: "MODEL_INVALID_JSON",
        });
        throw new GeminiGatewayError({
          code: "MODEL_UNAVAILABLE",
          message: "Respons JSON dari layanan model AI tidak dapat dibaca.",
          dispatchMayHaveOccurred: true,
        });
      }

      const parsed = geminiGenerateContentResponseSchema.safeParse(rawJson);
      if (!parsed.success || !parsed.data.usageMetadata) {
        this.recordProviderFailure();
        this.emitTelemetry({
          event: "gemini_generate_turn",
          outcome: "error",
          latencyMs: Math.max(0, this.now().getTime() - startMs),
          ...(options?.correlationId ? { correlationId: options.correlationId } : {}),
          statusCode: response.status,
          errorCode: "MODEL_MISSING_USAGE",
        });
        throw new GeminiGatewayError({
          code: "MODEL_UNAVAILABLE",
          message:
            "Respons model AI tidak menyertakan usageMetadata yang sah. Reservasi anggaran ditahan untuk rekonsiliasi.",
          dispatchMayHaveOccurred: true,
        });
      }

      const candidate = parsed.data.candidates?.[0];
      const rawParts = candidate?.content?.parts ?? [];
      const turnParts: GeminiTurnPart[] = [];
      let pendingThoughtSignature: string | undefined;

      for (const part of rawParts) {
        if (part.thought === true && !part.functionCall) {
          if (part.thoughtSignature) {
            pendingThoughtSignature = part.thoughtSignature;
          }
          continue;
        }
        if (part.functionCall) {
          const effectiveSignature = part.thoughtSignature ?? pendingThoughtSignature;
          pendingThoughtSignature = undefined;
          turnParts.push({
            kind: "function_call",
            ...(part.functionCall.id ? { callId: part.functionCall.id } : {}),
            name: part.functionCall.name,
            args: part.functionCall.args ?? {},
            ...(effectiveSignature ? { thoughtSignature: effectiveSignature } : {}),
          });
        } else if (typeof part.text === "string" && part.text.trim().length > 0) {
          turnParts.push({
            kind: "text",
            text: part.text,
          });
        }
      }

      const inputTokens = parsed.data.usageMetadata.promptTokenCount;
      const outputTokens = parsed.data.usageMetadata.candidatesTokenCount ?? 0;
      const thoughtsTokens = parsed.data.usageMetadata.thoughtsTokenCount ?? 0;
      const totalBillableOutputTokens = outputTokens + thoughtsTokens;

      this.recordProviderSuccess();
      this.emitTelemetry({
        event: "gemini_generate_turn",
        outcome: "ok",
        latencyMs: Math.max(0, this.now().getTime() - startMs),
        ...(options?.correlationId ? { correlationId: options.correlationId } : {}),
        inputTokens,
        outputTokens: totalBillableOutputTokens,
      });

      return {
        modelId: this.modelId,
        finishReason: candidate?.finishReason ?? null,
        parts: turnParts,
        usage: {
          inputTokens,
          outputTokens,
          thoughtsTokens,
          totalBillableOutputTokens,
          providerRequestId: parsed.data.responseId ?? providerRequestId,
        },
      };
    } finally {
      clearTimeout(timer);
      options?.signal?.removeEventListener("abort", onParentAbort);
    }
  }
}

export type { MvpToolName };
