import { AppError } from "@carilaba/domain";

/**
 * Canonical 15-code internal integration error taxonomy (INTEGRATION_CONTRACTS.md §12.1).
 */
export const INTEGRATION_ERROR_CODES = [
  "VALIDATION_ERROR",
  "AUTH_EXPIRED",
  "AUTH_REVOKED",
  "NOT_FOUND",
  "CAPABILITY_UNAVAILABLE",
  "RATE_LIMITED",
  "PRICE_OUT_OF_RANGE",
  "CONFLICT",
  "TIMEOUT",
  "NETWORK_ERROR",
  "PROVIDER_UNAVAILABLE",
  "PROVIDER_REJECTED",
  "UNKNOWN_OUTCOME",
  "RESET_EPOCH_MISMATCH",
  "INTERNAL_ERROR",
] as const;

export type IntegrationErrorCode = (typeof INTEGRATION_ERROR_CODES)[number];

export type IntegrationRetryHint = "NEVER" | "SAFE_READ_RETRY" | "AFTER_REAUTH" | "RECONCILE_FIRST";

export type IntegrationConflictReason = "STALE_PRICE" | "IDEMPOTENCY_CONFLICT" | "VERSION_CONFLICT";

export interface NormalizedIntegrationError {
  readonly code: IntegrationErrorCode;
  readonly safeMessage: string;
  readonly retryHint: IntegrationRetryHint;
  readonly retryAfterSeconds?: number;
  readonly providerRequestId?: string;
  readonly operationMayHaveApplied?: boolean;
  readonly observedPrice?: string | null;
  readonly currentResetEpoch?: number;
  readonly conflictReason?: IntegrationConflictReason;
}

const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const CONNECTION_URI_PATTERN =
  /\b(postgres(?:ql)?|redis|rediss|mysql|mongodb(?:\+srv)?):\/\/[^\s"']+/gi;

export function redactSensitiveText(input: string, secretsToScrub: readonly string[] = []): string {
  let result = input
    .replace(BEARER_PATTERN, "Bearer [REDACTED]")
    .replace(CONNECTION_URI_PATTERN, "$1://[REDACTED]");

  for (const secret of secretsToScrub) {
    if (secret && secret.length >= 4) {
      result = result.split(secret).join("[REDACTED]");
    }
  }
  return result;
}

export class IntegrationError extends Error {
  public readonly normalized: NormalizedIntegrationError;

  constructor(normalized: NormalizedIntegrationError, cause?: unknown) {
    super(normalized.safeMessage, cause !== undefined ? { cause } : undefined);
    this.name = "IntegrationError";
    this.normalized = normalized;
  }
}

export function isIntegrationError(value: unknown): value is IntegrationError {
  return value instanceof IntegrationError;
}

/**
 * Maps internal 15-code NormalizedIntegrationError deterministically onto the
 * existing 27-code public AppError registry (ADR-006, DG-4.4 — zero new public error codes).
 */
export function mapIntegrationErrorToAppError(error: unknown): AppError {
  if (error instanceof AppError) {
    return error;
  }

  if (!isIntegrationError(error)) {
    return new AppError({
      code: "PROVIDER_UNAVAILABLE",
      category: "INTEGRATION",
      message: "Layanan marketplace sedang tidak tersedia.",
      cause: error,
    });
  }

  const n = error.normalized;
  switch (n.code) {
    case "VALIDATION_ERROR":
      return new AppError({
        code: "VALIDATION_ERROR",
        category: "VALIDATION",
        message: n.safeMessage,
        cause: error,
      });

    case "NOT_FOUND":
      return new AppError({
        code: "NOT_FOUND",
        category: "NOT_FOUND",
        message: n.safeMessage,
        cause: error,
      });

    case "CAPABILITY_UNAVAILABLE":
      return new AppError({
        code: "CAPABILITY_UNAVAILABLE",
        category: "DOMAIN_RULE",
        message: n.safeMessage,
        cause: error,
      });

    case "PRICE_OUT_OF_RANGE":
      return new AppError({
        code: "PRICE_OUT_OF_RANGE",
        category: "DOMAIN_RULE",
        message: n.safeMessage,
        cause: error,
      });

    case "RATE_LIMITED":
      return new AppError({
        code: "RATE_LIMITED",
        category: "RATE_LIMIT",
        message: n.safeMessage,
        retryAfter: n.retryAfterSeconds,
        cause: error,
      });

    case "RESET_EPOCH_MISMATCH":
      return new AppError({
        code: "RESET_EPOCH_MISMATCH",
        category: "CONFLICT",
        message: n.safeMessage,
        cause: error,
      });

    case "CONFLICT":
      if (n.conflictReason === "STALE_PRICE") {
        return new AppError({
          code: "STALE_PRICE",
          category: "CONFLICT",
          message: n.safeMessage,
          cause: error,
        });
      }
      if (n.conflictReason === "IDEMPOTENCY_CONFLICT") {
        return new AppError({
          code: "IDEMPOTENCY_CONFLICT",
          category: "CONFLICT",
          message: n.safeMessage,
          cause: error,
        });
      }
      return new AppError({
        code: "VERSION_CONFLICT",
        category: "CONFLICT",
        message: n.safeMessage,
        cause: error,
      });

    case "TIMEOUT":
      return new AppError({
        code: "PROVIDER_TIMEOUT",
        category: "INTEGRATION",
        message: n.safeMessage,
        cause: error,
      });

    case "UNKNOWN_OUTCOME":
      return new AppError({
        code: "EXECUTION_UNKNOWN",
        category: "EXECUTION",
        message: n.safeMessage,
        cause: error,
      });

    case "AUTH_EXPIRED":
    case "AUTH_REVOKED":
    case "NETWORK_ERROR":
    case "PROVIDER_UNAVAILABLE":
    case "PROVIDER_REJECTED":
      return new AppError({
        code: "PROVIDER_UNAVAILABLE",
        category: "INTEGRATION",
        message: n.safeMessage,
        cause: error,
      });

    case "INTERNAL_ERROR":
      return new AppError({
        code: "INTERNAL_ERROR",
        category: "INTERNAL",
        message: n.safeMessage,
        cause: error,
      });
  }
}
