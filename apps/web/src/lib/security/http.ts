import { randomUUID } from "node:crypto";

import {
  AppError,
  fromZodError,
  scrubSensitiveText,
  toAppError,
  type ValidationErrorDetail,
} from "@carilaba/domain";
import type { z } from "zod";

import { logSecurityEvent } from "./logger";

const MAX_DEFAULT_JSON_BYTES = 16 * 1024;
const REQUEST_ID_PATTERN = /^[a-zA-Z0-9._-]{8,64}$/;

export function getOrCreateRequestId(request: Request): string {
  const incoming =
    request.headers.get("x-request-id")?.trim() || request.headers.get("x-correlation-id")?.trim();
  if (incoming && REQUEST_ID_PATTERN.test(incoming)) {
    return incoming;
  }
  return randomUUID();
}

async function readRequestTextWithByteLimit(request: Request, maxBytes: number): Promise<string> {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declaredLength = Number(contentLengthHeader.trim());
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "Ukuran payload melebihi batas maksimum.",
        details: [{ field: "body", issue: "Payload exceeds maximum allowed size" }],
      });
    }
  }

  if (!request.body) {
    return "";
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel("Payload exceeds maximum allowed size").catch(() => undefined);
        throw new AppError({
          code: "VALIDATION_ERROR",
          message: "Ukuran payload melebihi batas maksimum.",
          details: [{ field: "body", issue: "Payload exceeds maximum allowed size" }],
        });
      }

      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder("utf-8", { fatal: false }).decode(combined);
}

/**
 * Parses and strictly validates a JSON request body (API_CONTRACTS.md §4.4, ADR-006).
 * Enforces exact `application/json` media type, streaming byte-size limit, and sanitized Zod validation details.
 */
export async function parseStrictJsonBody<T>(
  request: Request,
  schema: z.ZodType<T>,
  maxBytes = MAX_DEFAULT_JSON_BYTES,
): Promise<T> {
  const contentType = request.headers.get("content-type") ?? "";
  const mediaType = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mediaType !== "application/json") {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Content-Type harus application/json.",
      details: [{ field: "content-type", issue: "Expected application/json" }],
    });
  }

  const rawText = await readRequestTextWithByteLimit(request, maxBytes);

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Format JSON tidak valid.",
      details: [{ field: "body", issue: "Invalid JSON syntax" }],
    });
  }

  const result = schema.safeParse(parsedJson);
  if (!result.success) {
    const details: ValidationErrorDetail[] = result.error.issues.slice(0, 10).map((issue) => ({
      field: issue.path.length > 0 ? issue.path.join(".") : "body",
      issue:
        issue.code === "unrecognized_keys"
          ? "Field tidak diizinkan."
          : scrubSensitiveText(issue.message),
    }));

    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Data permintaan tidak valid.",
      details,
    });
  }

  return result.data;
}

/**
 * Strictly validates URL query parameters against a Zod `.strict()` schema (API_CONTRACTS.md §4.4).
 * Rejects unrecognized keys (including client-supplied `workspaceId`/`role`) and duplicate keys
 * with sanitized `400 VALIDATION_ERROR` without echoing raw query values.
 */
export function parseStrictQueryParams<T>(request: Request, schema: z.ZodType<T>): T {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "URL permintaan tidak valid.",
      details: [{ field: "url", issue: "invalid_url" }],
    });
  }

  const rawParams: Record<string, string> = {};
  for (const [key, value] of url.searchParams.entries()) {
    if (Object.prototype.hasOwnProperty.call(rawParams, key)) {
      throw new AppError({
        code: "VALIDATION_ERROR",
        message: "Parameter query duplikat tidak diizinkan.",
        details: [{ field: key, issue: "duplicate_query_param" }],
      });
    }
    rawParams[key] = value;
  }

  const result = schema.safeParse(rawParams);
  if (!result.success) {
    throw fromZodError(result.error, "Parameter query tidak valid.");
  }

  return result.data;
}

/**
 * Enforces an empty request body (or empty `{}` JSON object) for command endpoints
 * whose baseline contract accepts no body parameters (API_CONTRACTS.md §7.5).
 */
export async function assertEmptyCommandBody(
  request: Request,
  maxBytes = MAX_DEFAULT_JSON_BYTES,
): Promise<void> {
  const rawText = await readRequestTextWithByteLimit(request, maxBytes);
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    return;
  }

  const contentType = request.headers.get("content-type") ?? "";
  const mediaType = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mediaType !== "application/json") {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Body permintaan tidak diizinkan untuk endpoint ini.",
      details: [{ field: "body", issue: "unexpected_body" }],
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Format JSON tidak valid.",
      details: [{ field: "body", issue: "invalid_json" }],
    });
  }

  if (
    parsed === null ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    Object.keys(parsed as Record<string, unknown>).length > 0
  ) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Body permintaan harus kosong pada kontrak baseline.",
      details: [{ field: "body", issue: "unrecognized_keys" }],
    });
  }
}

export function jsonSuccess<T>(
  body: T,
  options: {
    readonly status?: number;
    readonly requestId: string;
    readonly headers?: HeadersInit;
  },
): Response {
  const headers = new Headers(options.headers);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("X-Request-Id", options.requestId);
  headers.set("X-Correlation-Id", options.requestId);
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");

  return new Response(JSON.stringify(body), {
    status: options.status ?? 200,
    headers,
  });
}

export function jsonError(error: unknown, requestId: string): Response {
  const appError = toAppError(error);

  if (appError.statusCode >= 500) {
    logSecurityEvent({
      event: "http_internal_error",
      level: "error",
      requestId,
      errorCode: appError.code,
      metadata: {
        errorCategory: appError.category,
        errorName: error instanceof Error ? error.name : undefined,
      },
    });
  } else if (appError.statusCode === 401 || appError.statusCode === 403) {
    logSecurityEvent({
      event: "http_authz_denied",
      level: "warn",
      requestId,
      errorCode: appError.code,
      metadata: { statusCode: appError.statusCode },
    });
  }

  const headers = new Headers();
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("X-Request-Id", requestId);
  headers.set("X-Correlation-Id", requestId);
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");

  if (typeof appError.retryAfter === "number" && appError.retryAfter > 0) {
    headers.set("Retry-After", String(Math.ceil(appError.retryAfter)));
  }

  return new Response(JSON.stringify(appError.toPublicBody()), {
    status: appError.statusCode,
    headers,
  });
}
