"use client";

import type { ErrorCategory, ErrorCode, PublicErrorBody, RetryDisposition } from "@carilaba/domain";

/** Dikirim saat permintaan mana pun ditolak karena sesi habis; ditangani `SessionProvider`. */
export const SESSION_EXPIRED_EVENT = "carilaba:session-expired";

const SERVER_TROUBLE_TEXT = "Layanan sedang bermasalah. Coba lagi sebentar.";

/** Pesan `INTERNAL_ERROR` ditulis untuk pengembang; pemilik cukup tahu harus berbuat apa. */
const ownerMessage = (code: string | undefined, message: string): string =>
  code === "INTERNAL_ERROR" ? SERVER_TROUBLE_TEXT : message;

let inMemoryCsrfToken: string | null = null;

export function setInMemoryCsrfToken(token: string | null): void {
  inMemoryCsrfToken = token;
}

export function getInMemoryCsrfToken(): string | null {
  return inMemoryCsrfToken;
}

export function generateClientUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export class ApiClientError extends Error {
  readonly status: number;
  readonly code: ErrorCode | "NETWORK_ERROR" | "UNKNOWN_ERROR";
  readonly category: ErrorCategory | "NETWORK";
  readonly retryDisposition: RetryDisposition;
  readonly requestId: string | null;
  readonly details: ReadonlyArray<{ readonly field?: string; readonly issue: string }>;

  constructor(params: {
    status: number;
    code: ErrorCode | "NETWORK_ERROR" | "UNKNOWN_ERROR";
    message: string;
    category?: ErrorCategory | "NETWORK";
    retryDisposition?: RetryDisposition;
    requestId?: string | null;
    details?: ReadonlyArray<{ readonly field?: string; readonly issue: string }>;
  }) {
    super(params.message);
    this.name = "ApiClientError";
    this.status = params.status;
    this.code = params.code;
    this.category = params.category ?? "NETWORK";
    this.retryDisposition = params.retryDisposition ?? "NEVER";
    this.requestId = params.requestId ?? null;
    this.details = params.details ?? [];
  }
}

interface RequestOptions {
  readonly method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  readonly body?: unknown;
  readonly idempotencyKey?: string;
  readonly signal?: AbortSignal;
  readonly requireCsrf?: boolean;
}

interface ApiErrorEnvelope {
  readonly error?: Partial<PublicErrorBody> & {
    readonly category?: ErrorCategory;
    readonly retryDisposition?: RetryDisposition;
    readonly requestId?: string | null;
  };
  readonly code?: ErrorCode;
  readonly message?: string;
  readonly details?: ReadonlyArray<{ readonly field?: string; readonly issue: string }>;
}

async function parseErrorResponse(response: Response): Promise<ApiClientError> {
  const headerRequestId =
    response.headers.get("x-request-id") ?? response.headers.get("x-correlation-id");

  try {
    const raw = (await response.json()) as ApiErrorEnvelope;
    const nested = raw?.error;
    if (nested && typeof nested === "object" && typeof nested.message === "string") {
      return new ApiClientError({
        status: response.status,
        code: nested.code ?? "UNKNOWN_ERROR",
        message: ownerMessage(nested.code, nested.message),
        category: nested.category ?? "INTERNAL",
        retryDisposition: nested.retryDisposition ?? "NEVER",
        requestId: nested.requestId ?? headerRequestId,
        details: Array.isArray(nested.details) ? nested.details : [],
      });
    }
    if (raw && typeof raw === "object" && typeof raw.message === "string") {
      return new ApiClientError({
        status: response.status,
        code: raw.code ?? "UNKNOWN_ERROR",
        message: ownerMessage(raw.code, raw.message),
        category: "INTERNAL",
        retryDisposition: "NEVER",
        requestId: headerRequestId,
        details: Array.isArray(raw.details) ? raw.details : [],
      });
    }
  } catch {
    // Response was not JSON; fall through to generic safe error
  }

  return new ApiClientError({
    status: response.status,
    code: "UNKNOWN_ERROR",
    message:
      response.status === 401
        ? "Sesi Anda telah berakhir. Silakan masuk kembali."
        : SERVER_TROUBLE_TEXT,
    requestId: headerRequestId,
  });
}

export async function apiRequest<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const method = options.method ?? "GET";
  const headers: Record<string, string> = {
    Accept: "application/json",
  };

  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  const isMutation = method !== "GET";
  if (isMutation && options.requireCsrf !== false && inMemoryCsrfToken) {
    headers["X-CSRF-Token"] = inMemoryCsrfToken;
  }

  if (options.idempotencyKey) {
    headers["Idempotency-Key"] = options.idempotencyKey;
  }

  let response: Response;
  try {
    response = await fetch(path, {
      method,
      headers,
      credentials: "include",
      cache: "no-store",
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: options.signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw error;
    }
    throw new ApiClientError({
      status: 0,
      code: "NETWORK_ERROR",
      message: "Tidak dapat terhubung ke server CariLaba. Periksa koneksi Anda lalu coba lagi.",
      retryDisposition: "SAFE_RETRY",
    });
  }

  if (!response.ok) {
    // Token CSRF hanya ada setelah sesi terbaca, jadi 401 di sini berarti sesinya baru berakhir.
    if (response.status === 401 && inMemoryCsrfToken) {
      window.dispatchEvent(new Event(SESSION_EXPIRED_EVENT));
    }
    throw await parseErrorResponse(response);
  }

  if (response.status === 204) {
    return undefined as T;
  }

  return (await response.json()) as T;
}

export function apiGet<T>(path: string, signal?: AbortSignal): Promise<T> {
  return apiRequest<T>(path, { method: "GET", signal });
}

export function apiPost<T>(
  path: string,
  body?: unknown,
  options?: { readonly idempotencyKey?: string; readonly requireCsrf?: boolean },
): Promise<T> {
  return apiRequest<T>(path, {
    method: "POST",
    body,
    idempotencyKey: options?.idempotencyKey,
    requireCsrf: options?.requireCsrf,
  });
}

export function apiPatch<T>(
  path: string,
  body: unknown,
  options?: { readonly idempotencyKey?: string },
): Promise<T> {
  return apiRequest<T>(path, {
    method: "PATCH",
    body,
    idempotencyKey: options?.idempotencyKey,
  });
}
