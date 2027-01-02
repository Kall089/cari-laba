import type { ProviderCode } from "@carilaba/domain";
import type { z } from "zod";

import {
  IntegrationError,
  redactSensitiveText,
  type NormalizedIntegrationError,
} from "../contracts/errors";
import { toSimulatorWireProvider } from "../providers/provider-routing";
import type { SimulatorClientConfig } from "./config";
import { simulatorErrorWireSchema, type SimulatorErrorWirePayload } from "./schemas";

const EXTERNAL_ID_SAFE_PATTERN = /^[A-Za-z0-9._:-]{1,255}$/;

export interface SimulatorHttpRequestOptions<TResponse> {
  readonly provider: ProviderCode;
  readonly method: "GET" | "POST";
  readonly path: string;
  readonly workspaceId: string;
  readonly resetEpoch: number;
  readonly correlationId: string;
  readonly idempotencyKey?: string;
  readonly body?: unknown;
  readonly timeoutMs: number;
  readonly isExternalWrite?: boolean;
  readonly responseSchema: z.ZodType<TResponse>;
}

export interface SimulatorHttpSuccess<TResponse> {
  readonly data: TResponse;
  readonly replayed: boolean;
}

export type IntegrationTelemetryObserver = (entry: string) => void;

export function assertSafeExternalSegment(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (
    !EXTERNAL_ID_SAFE_PATTERN.test(trimmed) ||
    trimmed.includes("..") ||
    trimmed.includes("/") ||
    trimmed.includes("\\")
  ) {
    throw new IntegrationError({
      code: "VALIDATION_ERROR",
      safeMessage: `Parameter ${fieldName} tidak valid.`,
      retryHint: "NEVER",
      operationMayHaveApplied: false,
    });
  }
  return encodeURIComponent(trimmed);
}

function parseRetryAfterHeader(raw: string | null): number | undefined {
  if (!raw) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number.parseInt(trimmed, 10);
    return seconds > 0 ? seconds : undefined;
  }
  return undefined;
}

function classifyHttpError(input: {
  readonly status: number;
  readonly retryAfterHeader: string | null;
  readonly parsedBody: SimulatorErrorWirePayload | null;
  readonly isExternalWrite: boolean;
  readonly serviceToken: string;
}): NormalizedIntegrationError {
  const { status, retryAfterHeader, parsedBody, isExternalWrite, serviceToken } = input;
  const code = parsedBody?.code;
  const providerRequestId = parsedBody?.providerRequestId;
  const retryAfterSeconds = parsedBody?.retryAfter ?? parseRetryAfterHeader(retryAfterHeader);
  const safeRawMessage = parsedBody?.message
    ? redactSensitiveText(parsedBody.message, [serviceToken])
    : null;

  if (status === 400 || code === "VALIDATION_ERROR") {
    return {
      code: "VALIDATION_ERROR",
      safeMessage: safeRawMessage ?? "Permintaan ke simulator tidak valid.",
      retryHint: "NEVER",
      providerRequestId,
      operationMayHaveApplied: false,
    };
  }

  if (status === 401) {
    return {
      code: "AUTH_EXPIRED",
      safeMessage: "Otentikasi layanan simulator tidak valid atau kedaluwarsa.",
      retryHint: "AFTER_REAUTH",
      providerRequestId,
      operationMayHaveApplied: false,
    };
  }

  if (status === 403) {
    return {
      code: "AUTH_REVOKED",
      safeMessage: "Akses layanan simulator ditolak.",
      retryHint: "AFTER_REAUTH",
      providerRequestId,
      operationMayHaveApplied: false,
    };
  }

  if (status === 404 || code === "NOT_FOUND") {
    return {
      code: "NOT_FOUND",
      safeMessage: safeRawMessage ?? "Resource listing tidak ditemukan pada simulator.",
      retryHint: "NEVER",
      providerRequestId,
      operationMayHaveApplied: false,
    };
  }

  if (status === 409) {
    if (code === "RESET_EPOCH_MISMATCH") {
      return {
        code: "RESET_EPOCH_MISMATCH",
        safeMessage: "Reset epoch tidak sesuai dengan state simulator saat ini.",
        retryHint: "NEVER",
        providerRequestId,
        currentResetEpoch: parsedBody?.currentResetEpoch,
        operationMayHaveApplied: false,
      };
    }

    if (code === "IDEMPOTENCY_CONFLICT") {
      return {
        code: "CONFLICT",
        conflictReason: "IDEMPOTENCY_CONFLICT",
        safeMessage: "Idempotency-Key telah digunakan untuk payload yang berbeda.",
        retryHint: "NEVER",
        providerRequestId,
        operationMayHaveApplied: false,
      };
    }

    return {
      code: "CONFLICT",
      conflictReason: code === "STALE_PRICE" ? "STALE_PRICE" : "VERSION_CONFLICT",
      safeMessage: safeRawMessage ?? "Harga aktual pada simulator telah berubah.",
      retryHint: "NEVER",
      providerRequestId,
      observedPrice: parsedBody?.observedPrice,
      operationMayHaveApplied: false,
    };
  }

  if (status === 422) {
    if (code === "PRICE_OUT_OF_RANGE") {
      return {
        code: "PRICE_OUT_OF_RANGE",
        safeMessage: "Harga target melanggar batas min/max atau kelipatan provider.",
        retryHint: "NEVER",
        providerRequestId,
        observedPrice: parsedBody?.observedPrice,
        operationMayHaveApplied: false,
      };
    }

    return {
      code: "CAPABILITY_UNAVAILABLE",
      safeMessage: safeRawMessage ?? "Capability operasi tidak didukung oleh simulator.",
      retryHint: "NEVER",
      providerRequestId,
      operationMayHaveApplied: false,
    };
  }

  if (status === 429 || code === "RATE_LIMITED") {
    return {
      code: "RATE_LIMITED",
      safeMessage: "Simulator membatasi laju permintaan sementara.",
      retryHint: isExternalWrite ? "NEVER" : "SAFE_READ_RETRY",
      retryAfterSeconds,
      providerRequestId,
      operationMayHaveApplied: false,
    };
  }

  if (status >= 500) {
    // Only treat 5xx write as confirmed non-applied if simulator explicitly proved effectApplied === false
    if (isExternalWrite && parsedBody?.effectApplied !== false) {
      return {
        code: "UNKNOWN_OUTCOME",
        safeMessage:
          "Respons mutasi simulator tidak dapat dipastikan; lakukan read-back sebelum tindakan lanjutan.",
        retryHint: "RECONCILE_FIRST",
        providerRequestId,
        operationMayHaveApplied: true,
      };
    }

    return {
      code: "PROVIDER_UNAVAILABLE",
      safeMessage: safeRawMessage ?? "Layanan simulator sedang tidak tersedia sementara.",
      retryHint: isExternalWrite ? "NEVER" : "SAFE_READ_RETRY",
      providerRequestId,
      operationMayHaveApplied: false,
    };
  }

  return {
    code: isExternalWrite ? "UNKNOWN_OUTCOME" : "PROVIDER_REJECTED",
    safeMessage: "Simulator mengembalikan respons yang tidak terduga.",
    retryHint: isExternalWrite ? "RECONCILE_FIRST" : "NEVER",
    providerRequestId,
    operationMayHaveApplied: isExternalWrite,
  };
}

/**
 * Low-level HTTP transport client for internal Simulator A/B communication (ADR-005).
 * Enforces server-only Bearer auth, AbortController timeouts, strict Zod response schemas,
 * secret/header redaction, and fail-safe UNKNOWN_OUTCOME classification on ambiguous writes.
 */
export class SimulatorHttpClient {
  private readonly config: SimulatorClientConfig;
  private readonly fetchFn: typeof fetch;
  private readonly telemetryObserver?: IntegrationTelemetryObserver;

  constructor(
    config: SimulatorClientConfig,
    options: {
      readonly fetchFn?: typeof fetch;
      readonly telemetryObserver?: IntegrationTelemetryObserver;
    } = {},
  ) {
    this.config = config;
    this.fetchFn = options.fetchFn ?? fetch;
    this.telemetryObserver = options.telemetryObserver;
  }

  public get timeouts(): {
    readonly readTimeoutMs: number;
    readonly writeTimeoutMs: number;
    readonly resetTimeoutMs: number;
  } {
    return {
      readTimeoutMs: this.config.readTimeoutMs,
      writeTimeoutMs: this.config.writeTimeoutMs,
      resetTimeoutMs: this.config.resetTimeoutMs,
    };
  }

  private resolveBaseUrl(provider: ProviderCode): string {
    const wire = toSimulatorWireProvider(provider);
    return wire === "sim-a" ? this.config.simulatorABaseUrl : this.config.simulatorBBaseUrl;
  }

  private emitTelemetry(event: string, data: Record<string, unknown>): void {
    if (!this.telemetryObserver) {
      return;
    }
    const serialized = redactSensitiveText(
      JSON.stringify({ ts: new Date().toISOString(), event, ...data }),
      [this.config.serviceToken],
    );
    this.telemetryObserver(serialized);
  }

  public async requestJson<TResponse>(
    options: SimulatorHttpRequestOptions<TResponse>,
  ): Promise<SimulatorHttpSuccess<TResponse>> {
    const baseUrl = this.resolveBaseUrl(options.provider);
    const fullUrl = `${baseUrl}${options.path}`;
    const isExternalWrite = options.isExternalWrite === true;

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.config.serviceToken}`,
      "X-Workspace-Id": options.workspaceId,
      "X-Reset-Epoch": String(options.resetEpoch),
      "X-Correlation-Id": options.correlationId,
      Accept: "application/json",
    };

    if (options.idempotencyKey) {
      headers["Idempotency-Key"] = options.idempotencyKey;
    }

    let serializedBody: string | undefined;
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      serializedBody = JSON.stringify(options.body);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs);

    let response: Response;
    try {
      response = await this.fetchFn(fullUrl, {
        method: options.method,
        headers,
        body: serializedBody,
        signal: controller.signal,
      });
    } catch (error) {
      const isAbort =
        (error instanceof Error && error.name === "AbortError") || controller.signal.aborted;

      this.emitTelemetry("simulator_http_transport_error", {
        provider: options.provider,
        method: options.method,
        path: options.path,
        correlationId: options.correlationId,
        isAbort,
        isExternalWrite,
      });

      if (isExternalWrite) {
        // CRITICAL INVARIANT: Timeout or network failure on external write MUST become UNKNOWN_OUTCOME,
        // NEVER confirmed failure or blind retry (INTEGRATION_CONTRACTS.md §9.4, §12.2).
        throw new IntegrationError(
          {
            code: "UNKNOWN_OUTCOME",
            safeMessage: isAbort
              ? "Permintaan pembaruan harga timeout; status perubahan harga belum dapat dipastikan dan memerlukan read-back."
              : "Koneksi terputus saat pembaruan harga; status perubahan harga memerlukan read-back.",
            retryHint: "RECONCILE_FIRST",
            operationMayHaveApplied: true,
          },
          error,
        );
      }

      throw new IntegrationError(
        {
          code: isAbort ? "TIMEOUT" : "NETWORK_ERROR",
          safeMessage: isAbort
            ? "Permintaan ke layanan simulator melebihi batas waktu."
            : "Tidak dapat terhubung ke layanan simulator.",
          retryHint: "SAFE_READ_RETRY",
          operationMayHaveApplied: false,
        },
        error,
      );
    } finally {
      clearTimeout(timer);
    }

    const rawText = await response.text().catch(() => "");
    let parsedJson: unknown = null;
    if (rawText.length > 0) {
      try {
        parsedJson = JSON.parse(rawText);
      } catch {
        parsedJson = null;
      }
    }

    if (!response.ok) {
      const errBody = simulatorErrorWireSchema.safeParse(parsedJson);
      const normalized = classifyHttpError({
        status: response.status,
        retryAfterHeader: response.headers.get("retry-after"),
        parsedBody: errBody.success ? errBody.data : null,
        isExternalWrite,
        serviceToken: this.config.serviceToken,
      });

      this.emitTelemetry("simulator_http_error_response", {
        provider: options.provider,
        method: options.method,
        path: options.path,
        status: response.status,
        code: normalized.code,
        correlationId: options.correlationId,
      });

      throw new IntegrationError(normalized);
    }

    const validated = options.responseSchema.safeParse(parsedJson);
    if (!validated.success) {
      this.emitTelemetry("simulator_http_schema_mismatch", {
        provider: options.provider,
        method: options.method,
        path: options.path,
        correlationId: options.correlationId,
        isExternalWrite,
      });

      if (isExternalWrite) {
        throw new IntegrationError({
          code: "UNKNOWN_OUTCOME",
          safeMessage:
            "Respons simulator setelah mutasi tidak sesuai kontrak; lakukan read-back untuk memverifikasi harga aktual.",
          retryHint: "RECONCILE_FIRST",
          operationMayHaveApplied: true,
        });
      }

      throw new IntegrationError({
        code: "PROVIDER_UNAVAILABLE",
        safeMessage: "Format respons simulator tidak sesuai kontrak integrasi.",
        retryHint: "NEVER",
        operationMayHaveApplied: false,
      });
    }

    return {
      data: validated.data,
      replayed: response.headers.get("x-idempotency-replayed") === "true",
    };
  }

  /**
   * Probes the simulator's `/health/ready` endpoint with a bounded timeout (`CORE-15`, `ADR-015`).
   * Never exposes secrets or raw connection URIs in the returned detail.
   */
  public async checkProviderHealth(
    provider: ProviderCode,
    timeoutMs = 2_000,
  ): Promise<{ readonly ok: boolean; readonly latencyMs: number; readonly detail?: string }> {
    const startMs = Date.now();
    const wireProvider = toSimulatorWireProvider(provider);
    const baseUrl =
      wireProvider === "sim-a" ? this.config.simulatorABaseUrl : this.config.simulatorBBaseUrl;

    let healthUrl: string;
    try {
      healthUrl = `${new URL(baseUrl).origin}/health/ready`;
    } catch {
      return {
        ok: false,
        latencyMs: Math.max(0, Date.now() - startMs),
        detail: "invalid_simulator_url",
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(250, timeoutMs));
    try {
      const response = await this.fetchFn(healthUrl, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: controller.signal,
      });
      const latencyMs = Math.max(0, Date.now() - startMs);
      if (response.ok) {
        return { ok: true, latencyMs };
      }
      return { ok: false, latencyMs, detail: `http_${response.status}` };
    } catch {
      return {
        ok: false,
        latencyMs: Math.max(0, Date.now() - startMs),
        detail: "unreachable",
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
