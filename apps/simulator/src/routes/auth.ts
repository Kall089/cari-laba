import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";

import { SimulatorHttpError } from "../types.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CORRELATION_ID_PATTERN = /^[A-Za-z0-9._:-]{4,128}$/;
const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:/-]{1,160}$/;

function getSingleHeader(headers: IncomingHttpHeaders, name: string): string | null {
  const raw = headers[name.toLowerCase()];
  if (raw === undefined) {
    return null;
  }
  if (Array.isArray(raw)) {
    if (raw.length !== 1) {
      return null;
    }
    return raw[0]?.trim() ?? null;
  }
  return raw.trim();
}

function sha256Buffer(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Constant-time Bearer token verification (ADR-005 §4.2).
 * Hashes both candidate and expected token before `crypto.timingSafeEqual` to eliminate
 * both byte-timing and token-length side channels.
 */
export function assertBearerServiceAuth(headers: IncomingHttpHeaders, expectedToken: string): void {
  const authHeader = getSingleHeader(headers, "authorization");
  if (!authHeader) {
    throw new SimulatorHttpError({
      code: "UNAUTHENTICATED",
      message: "Otentikasi layanan internal diperlukan.",
    });
  }

  const spaceIndex = authHeader.indexOf(" ");
  if (spaceIndex <= 0) {
    throw new SimulatorHttpError({
      code: "UNAUTHENTICATED",
      message: "Format otentikasi layanan internal tidak valid.",
    });
  }

  const scheme = authHeader.slice(0, spaceIndex);
  const candidateToken = authHeader.slice(spaceIndex + 1).trim();
  if (scheme.toLowerCase() !== "bearer" || candidateToken.length === 0) {
    throw new SimulatorHttpError({
      code: "UNAUTHENTICATED",
      message: "Skema otentikasi layanan internal harus Bearer.",
    });
  }

  const candidateDigest = sha256Buffer(candidateToken);
  const expectedDigest = sha256Buffer(expectedToken);
  if (!timingSafeEqual(candidateDigest, expectedDigest)) {
    throw new SimulatorHttpError({
      code: "FORBIDDEN",
      message: "Token layanan internal ditolak.",
    });
  }
}

export interface ParsedSimulatorHeaders {
  readonly workspaceId: string;
  readonly resetEpoch: number | null;
  readonly correlationId: string;
  readonly idempotencyKey: string | null;
}

export function parseSimulatorHeaders(
  headers: IncomingHttpHeaders,
  options: {
    readonly requireResetEpoch?: boolean;
    readonly requireIdempotencyKey?: boolean;
  } = {},
): ParsedSimulatorHeaders {
  const workspaceId = getSingleHeader(headers, "x-workspace-id");
  if (!workspaceId || !UUID_PATTERN.test(workspaceId)) {
    throw new SimulatorHttpError({
      code: "VALIDATION_ERROR",
      message: "Header X-Workspace-Id harus berupa UUID yang valid.",
    });
  }

  const rawEpoch = getSingleHeader(headers, "x-reset-epoch");
  let resetEpoch: number | null = null;
  if (rawEpoch !== null && rawEpoch.length > 0) {
    if (!/^\d+$/.test(rawEpoch)) {
      throw new SimulatorHttpError({
        code: "VALIDATION_ERROR",
        message: "Header X-Reset-Epoch harus berupa bilangan bulat non-negatif.",
      });
    }
    const parsedEpoch = Number.parseInt(rawEpoch, 10);
    if (!Number.isSafeInteger(parsedEpoch) || parsedEpoch < 0) {
      throw new SimulatorHttpError({
        code: "VALIDATION_ERROR",
        message: "Header X-Reset-Epoch di luar batas bilangan bulat aman.",
      });
    }
    resetEpoch = parsedEpoch;
  } else if (options.requireResetEpoch) {
    throw new SimulatorHttpError({
      code: "VALIDATION_ERROR",
      message: "Header X-Reset-Epoch wajib disertakan.",
    });
  }

  const rawCorrelation = getSingleHeader(headers, "x-correlation-id");
  let correlationId: string;
  if (rawCorrelation && CORRELATION_ID_PATTERN.test(rawCorrelation)) {
    correlationId = rawCorrelation;
  } else {
    correlationId = randomUUID();
  }

  const rawIdempotency = getSingleHeader(headers, "idempotency-key");
  let idempotencyKey: string | null = null;
  if (rawIdempotency !== null && rawIdempotency.length > 0) {
    if (!IDEMPOTENCY_KEY_PATTERN.test(rawIdempotency)) {
      throw new SimulatorHttpError({
        code: "VALIDATION_ERROR",
        message: "Header Idempotency-Key mengandung format yang tidak valid.",
      });
    }
    idempotencyKey = rawIdempotency;
  } else if (options.requireIdempotencyKey) {
    throw new SimulatorHttpError({
      code: "VALIDATION_ERROR",
      message: "Header Idempotency-Key wajib disertakan untuk operasi mutasi.",
    });
  }

  return {
    workspaceId: workspaceId.toLowerCase(),
    resetEpoch,
    correlationId,
    idempotencyKey,
  };
}
