import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { z } from "zod";

import { FIXTURE_VERSION } from "../fixtures/v1.ts";
import type { SimulatorStateStore } from "../state/store.ts";
import {
  SIMULATOR_FAULT_MODES,
  SimulatorHttpError,
  WIRE_PROVIDERS,
  type WireProvider,
} from "../types.ts";
import { assertBearerServiceAuth, parseSimulatorHeaders } from "./auth.ts";
import { emitSimulatorLog, type SimulatorLogObserver } from "./logger.ts";

const MAX_BODY_BYTES = 64 * 1024;
const DEFAULT_PAGE_LIMIT = 50;
const MAX_PAGE_LIMIT = 200;
const EXTERNAL_ID_PATTERN = /^[A-Za-z0-9._:-]{1,255}$/;
const POSITIVE_IDR_STRING_PATTERN = /^[1-9]\d{0,17}$/;

const updatePriceBodySchema = z
  .object({
    externalVariantId: z.string().regex(EXTERNAL_ID_PATTERN).nullable().optional(),
    expectedPrice: z.string().regex(POSITIVE_IDR_STRING_PATTERN),
    targetPrice: z.string().regex(POSITIVE_IDR_STRING_PATTERN),
    currency: z.literal("IDR").optional().default("IDR"),
    resetEpoch: z.number().int().min(0).optional(),
    operationId: z.string().min(1).max(160).optional(),
    correlationId: z.string().min(1).max(128).optional(),
  })
  .strict();

const setFaultModeBodySchema = z
  .object({
    mode: z.enum(SIMULATOR_FAULT_MODES),
    targetExternalListingId: z.string().regex(EXTERNAL_ID_PATTERN).nullable().optional(),
    resetEpoch: z.number().int().min(0).optional(),
  })
  .strict();

const resetWorkspaceBodySchema = z
  .object({
    resetId: z.string().min(1).max(160),
    expectedEpoch: z.number().int().min(0),
    newEpoch: z.number().int().min(1),
  })
  .strict();

export interface SimulatorHandlerOptions {
  readonly store: SimulatorStateStore;
  readonly serviceToken: string;
  readonly timeoutAfterWriteDelayMs: number;
  readonly logObserver?: SimulatorLogObserver | null;
}

function isWireProvider(segment: string): segment is WireProvider {
  return (WIRE_PROVIDERS as readonly string[]).includes(segment);
}

function decodePathSegment(raw: string, fieldName: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw new SimulatorHttpError({
      code: "VALIDATION_ERROR",
      message: `Segmen URL ${fieldName} tidak valid.`,
    });
  }

  if (
    decoded.includes("/") ||
    decoded.includes("\\") ||
    decoded.includes("..") ||
    !EXTERNAL_ID_PATTERN.test(decoded)
  ) {
    throw new SimulatorHttpError({
      code: "VALIDATION_ERROR",
      message: `Parameter ${fieldName} mengandung karakter yang tidak diizinkan.`,
    });
  }

  return decoded;
}

async function readJsonBody<T>(req: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  const contentType = req.headers["content-type"] ?? "";
  const mediaType = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mediaType !== "application/json") {
    throw new SimulatorHttpError({
      code: "VALIDATION_ERROR",
      message: "Content-Type harus application/json.",
    });
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_BODY_BYTES) {
      throw new SimulatorHttpError({
        code: "VALIDATION_ERROR",
        message: "Ukuran payload melebihi batas maksimum.",
      });
    }
    chunks.push(buf);
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new SimulatorHttpError({
      code: "VALIDATION_ERROR",
      message: "Format JSON permintaan tidak valid.",
    });
  }

  const result = schema.safeParse(parsedJson);
  if (!result.success) {
    throw new SimulatorHttpError({
      code: "VALIDATION_ERROR",
      message: "Schema payload permintaan tidak valid.",
    });
  }

  return result.data;
}

function writeJsonResponse(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  headers: Readonly<Record<string, string>> = {},
): void {
  if (res.writableEnded || res.destroyed) {
    return;
  }
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  res.end(JSON.stringify(body));
}

function sleepAbortable(ms: number, req: IncomingMessage): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (completed: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      req.off("close", onClose);
      resolve(completed);
    };

    const onClose = (): void => finish(false);
    const timer = setTimeout(() => finish(true), ms);
    timer.unref();
    req.once("close", onClose);
  });
}

function parseLimitParam(raw: string | null): number {
  if (raw === null || raw.trim() === "") {
    return DEFAULT_PAGE_LIMIT;
  }
  if (!/^\d+$/.test(raw.trim())) {
    throw new SimulatorHttpError({
      code: "VALIDATION_ERROR",
      message: "Parameter limit harus berupa bilangan bulat positif.",
    });
  }
  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_PAGE_LIMIT) {
    throw new SimulatorHttpError({
      code: "VALIDATION_ERROR",
      message: `Parameter limit harus antara 1 dan ${MAX_PAGE_LIMIT}.`,
    });
  }
  return value;
}

/**
 * Native node:http request handler implementing the 6 canonical ADR-005 routes:
 * 1. GET  /health
 * 2. GET  /internal/sim/:provider/listings
 * 3. GET  /internal/sim/:provider/listings/:externalListingId/price
 * 4. POST /internal/sim/:provider/listings/:externalListingId/price-updates
 * 5. POST /internal/sim/:provider/faults
 * 6. POST /internal/sim/:provider/reset
 */
export function createSimulatorRequestHandler(
  options: SimulatorHandlerOptions,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async function handleSimulatorRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    const rawUrl = req.url ?? "/";
    let correlationId: string = randomUUID();
    let logProvider: string | undefined;
    let logWorkspaceId: string | undefined;

    try {
      const parsedUrl = new URL(rawUrl, "http://127.0.0.1");
      const pathname = parsedUrl.pathname;

      // 1. Minimal liveness endpoint (zero business/workspace/secret leaks, ADR-005)
      if (method === "GET" && pathname === "/health") {
        writeJsonResponse(res, 200, {
          status: "ok",
          service: "carilaba-simulator",
          providers: WIRE_PROVIDERS,
          fixtureVersion: FIXTURE_VERSION,
        });
        return;
      }

      // 1b. Readiness endpoint probing real simulator database connectivity (ADR-015)
      if (method === "GET" && pathname === "/health/ready") {
        const databaseOk = await options.store.ping();
        writeJsonResponse(res, databaseOk ? 200 : 503, {
          status: databaseOk ? "ok" : "error",
          service: "carilaba-simulator",
          databaseOk,
          providers: WIRE_PROVIDERS,
          fixtureVersion: FIXTURE_VERSION,
        });
        return;
      }

      // All /internal/sim/* routes require service-to-service Bearer auth (ADR-005 §4.2)
      const segments = pathname.split("/").filter((seg) => seg.length > 0);
      if (segments.length < 4 || segments[0] !== "internal" || segments[1] !== "sim") {
        throw new SimulatorHttpError({
          code: "NOT_FOUND",
          message: "Endpoint simulator tidak ditemukan.",
        });
      }

      assertBearerServiceAuth(req.headers, options.serviceToken);

      const providerSegment = segments[2] ?? "";
      if (!isWireProvider(providerSegment)) {
        throw new SimulatorHttpError({
          code: "CAPABILITY_UNAVAILABLE",
          message: "Provider simulator tidak didukung pada wire protocol ini.",
        });
      }
      logProvider = providerSegment;

      // 2. GET /internal/sim/:provider/listings
      if (method === "GET" && segments.length === 4 && segments[3] === "listings") {
        const headers = parseSimulatorHeaders(req.headers);
        correlationId = headers.correlationId;
        logWorkspaceId = headers.workspaceId;

        const cursor = parsedUrl.searchParams.get("cursor");
        const limit = parseLimitParam(parsedUrl.searchParams.get("limit"));
        const result = await options.store.listListings({
          workspaceId: headers.workspaceId,
          provider: providerSegment,
          cursor: cursor && cursor.length > 0 ? cursor : null,
          limit,
          expectedResetEpoch: headers.resetEpoch,
          correlationId,
        });

        emitSimulatorLog(
          {
            level: "info",
            event: "simulator_list_listings",
            correlationId,
            provider: providerSegment,
            workspaceId: headers.workspaceId,
            statusCode: 200,
            metadata: { count: result.items.length, resetEpoch: result.resetEpoch },
          },
          options.logObserver,
        );

        writeJsonResponse(res, 200, result, { "X-Correlation-Id": correlationId });
        return;
      }

      // 3. GET /internal/sim/:provider/listings/:externalListingId/price
      if (
        method === "GET" &&
        segments.length === 6 &&
        segments[3] === "listings" &&
        segments[5] === "price"
      ) {
        const headers = parseSimulatorHeaders(req.headers);
        correlationId = headers.correlationId;
        logWorkspaceId = headers.workspaceId;

        const externalListingId = decodePathSegment(segments[4] ?? "", "externalListingId");
        const rawVariant = parsedUrl.searchParams.get("externalVariantId");
        const externalVariantId =
          rawVariant !== null && rawVariant.trim().length > 0
            ? decodePathSegment(rawVariant.trim(), "externalVariantId")
            : null;

        const result = await options.store.getPrice({
          workspaceId: headers.workspaceId,
          provider: providerSegment,
          externalListingId,
          externalVariantId,
          expectedResetEpoch: headers.resetEpoch,
          correlationId,
        });

        emitSimulatorLog(
          {
            level: "info",
            event: "simulator_get_price",
            correlationId,
            provider: providerSegment,
            workspaceId: headers.workspaceId,
            statusCode: 200,
            metadata: { externalListingId, resetEpoch: result.resetEpoch },
          },
          options.logObserver,
        );

        writeJsonResponse(res, 200, result, { "X-Correlation-Id": correlationId });
        return;
      }

      // 4. POST /internal/sim/:provider/listings/:externalListingId/price-updates
      if (
        method === "POST" &&
        segments.length === 6 &&
        segments[3] === "listings" &&
        segments[5] === "price-updates"
      ) {
        const headers = parseSimulatorHeaders(req.headers, {
          requireResetEpoch: true,
          requireIdempotencyKey: true,
        });
        correlationId = headers.correlationId;
        logWorkspaceId = headers.workspaceId;

        const externalListingId = decodePathSegment(segments[4] ?? "", "externalListingId");
        const body = await readJsonBody(req, updatePriceBodySchema);

        const effectiveEpoch = headers.resetEpoch!;
        if (body.resetEpoch !== undefined && body.resetEpoch !== effectiveEpoch) {
          throw new SimulatorHttpError({
            code: "VALIDATION_ERROR",
            message: "Nilai resetEpoch pada body dan header X-Reset-Epoch harus konsisten.",
          });
        }

        const result = await options.store.updatePrice({
          workspaceId: headers.workspaceId,
          provider: providerSegment,
          externalListingId,
          externalVariantId: body.externalVariantId ?? null,
          expectedPrice: body.expectedPrice,
          targetPrice: body.targetPrice,
          currency: body.currency,
          resetEpoch: effectiveEpoch,
          idempotencyKey: headers.idempotencyKey!,
          operationId: body.operationId,
          correlationId,
        });

        if (result.simulateTimeoutAfterCommit) {
          emitSimulatorLog(
            {
              level: "warn",
              event: "simulator_timeout_after_write_delay",
              correlationId,
              provider: providerSegment,
              workspaceId: headers.workspaceId,
              metadata: {
                externalListingId,
                delayMs: options.timeoutAfterWriteDelayMs,
              },
            },
            options.logObserver,
          );

          const completed = await sleepAbortable(options.timeoutAfterWriteDelayMs, req);
          if (!completed) {
            return;
          }
        }

        emitSimulatorLog(
          {
            level: "info",
            event: "simulator_update_price",
            correlationId,
            provider: providerSegment,
            workspaceId: headers.workspaceId,
            statusCode: 200,
            metadata: {
              externalListingId,
              replayed: result.replayed,
              resetEpoch: result.response.resetEpoch,
            },
          },
          options.logObserver,
        );

        writeJsonResponse(res, 200, result.response, {
          "X-Correlation-Id": correlationId,
          "X-Idempotency-Replayed": result.replayed ? "true" : "false",
        });
        return;
      }

      // 5. POST /internal/sim/:provider/faults
      if (method === "POST" && segments.length === 4 && segments[3] === "faults") {
        const headers = parseSimulatorHeaders(req.headers, {
          requireResetEpoch: true,
        });
        correlationId = headers.correlationId;
        logWorkspaceId = headers.workspaceId;

        const body = await readJsonBody(req, setFaultModeBodySchema);
        const effectiveEpoch = headers.resetEpoch!;
        if (body.resetEpoch !== undefined && body.resetEpoch !== effectiveEpoch) {
          throw new SimulatorHttpError({
            code: "VALIDATION_ERROR",
            message: "Nilai resetEpoch pada body dan header X-Reset-Epoch harus konsisten.",
          });
        }

        const result = await options.store.setFaultMode({
          workspaceId: headers.workspaceId,
          provider: providerSegment,
          mode: body.mode,
          targetExternalListingId: body.targetExternalListingId ?? null,
          resetEpoch: effectiveEpoch,
          idempotencyKey: headers.idempotencyKey,
          correlationId,
        });

        emitSimulatorLog(
          {
            level: "info",
            event: "simulator_set_fault_mode",
            correlationId,
            provider: providerSegment,
            workspaceId: headers.workspaceId,
            statusCode: 200,
            metadata: {
              faultMode: result.faultMode,
              targetExternalListingId: result.targetExternalListingId,
            },
          },
          options.logObserver,
        );

        writeJsonResponse(res, 200, result, { "X-Correlation-Id": correlationId });
        return;
      }

      // 6. POST /internal/sim/:provider/reset
      if (method === "POST" && segments.length === 4 && segments[3] === "reset") {
        const headers = parseSimulatorHeaders(req.headers, {
          requireIdempotencyKey: true,
        });
        correlationId = headers.correlationId;
        logWorkspaceId = headers.workspaceId;

        const body = await readJsonBody(req, resetWorkspaceBodySchema);
        const result = await options.store.resetWorkspace({
          workspaceId: headers.workspaceId,
          provider: providerSegment,
          resetId: body.resetId,
          expectedEpoch: body.expectedEpoch,
          newEpoch: body.newEpoch,
          idempotencyKey: headers.idempotencyKey!,
          correlationId,
        });

        emitSimulatorLog(
          {
            level: "info",
            event: "simulator_reset_workspace",
            correlationId,
            provider: providerSegment,
            workspaceId: headers.workspaceId,
            statusCode: 200,
            metadata: {
              resetId: result.resetId,
              resetEpoch: result.resetEpoch,
              listingCount: result.listingCount,
            },
          },
          options.logObserver,
        );

        writeJsonResponse(res, 200, result, { "X-Correlation-Id": correlationId });
        return;
      }

      // Unsupported capability or method -> fail closed
      if (
        segments.length >= 4 &&
        (segments[3] === "orders" || segments[3] === "stock" || segments[5] === "stock")
      ) {
        throw new SimulatorHttpError({
          code: "CAPABILITY_UNAVAILABLE",
          message: "Capability simulator ini tidak tersedia pada MVP Inti.",
          effectApplied: false,
        });
      }

      throw new SimulatorHttpError({
        code: "NOT_FOUND",
        message: "Route simulator tidak ditemukan.",
      });
    } catch (error) {
      const simError =
        error instanceof SimulatorHttpError
          ? error
          : new SimulatorHttpError({
              code: "INTERNAL_ERROR",
              message: "Terjadi kesalahan internal pada layanan simulator.",
            });

      emitSimulatorLog(
        {
          level: simError.statusCode >= 500 ? "error" : "warn",
          event: "simulator_request_error",
          correlationId,
          provider: logProvider,
          workspaceId: logWorkspaceId,
          statusCode: simError.statusCode,
          errorCode: simError.code,
          ...(simError.statusCode >= 500
            ? {
                metadata: {
                  errorName: error instanceof Error ? error.name : undefined,
                },
              }
            : {}),
        },
        options.logObserver,
      );

      const extraHeaders: Record<string, string> = {
        "X-Correlation-Id": correlationId,
      };
      if (simError.retryAfterSeconds !== undefined && simError.retryAfterSeconds > 0) {
        extraHeaders["Retry-After"] = String(Math.ceil(simError.retryAfterSeconds));
      }

      const errorPayload: Record<string, unknown> = {
        code: simError.code,
        message: simError.message,
      };
      if (simError.retryAfterSeconds !== undefined) {
        errorPayload.retryAfter = simError.retryAfterSeconds;
      }
      if (simError.effectApplied !== undefined) {
        errorPayload.effectApplied = simError.effectApplied;
      }
      if (simError.observedPrice !== undefined) {
        errorPayload.observedPrice = simError.observedPrice;
      }
      if (simError.currentResetEpoch !== undefined) {
        errorPayload.currentResetEpoch = simError.currentResetEpoch;
      }
      if (simError.providerRequestId !== undefined) {
        errorPayload.providerRequestId = simError.providerRequestId;
      }

      writeJsonResponse(res, simError.statusCode, errorPayload, extraHeaders);
    }
  };
}
