import type { ZodError } from "zod";

export type ErrorCode =
  | "VALIDATION_ERROR"
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "CONSENT_REQUIRED"
  | "NOT_FOUND"
  | "VERSION_CONFLICT"
  | "LISTING_BUSY"
  | "STALE_PRICE"
  | "RESET_BUSY"
  | "RESET_EPOCH_MISMATCH"
  | "IDEMPOTENCY_CONFLICT"
  | "EXPIRED"
  | "PRICE_BOUND"
  | "PRICE_OUT_OF_RANGE"
  | "COST_INCOMPLETE"
  | "COST_INVALID"
  | "STALE_DATA"
  | "RETRY_NOT_ALLOWED"
  | "CAPABILITY_UNAVAILABLE"
  | "RATE_LIMITED"
  | "BUDGET_LIMIT"
  | "INTERNAL_ERROR"
  | "PROVIDER_UNAVAILABLE"
  | "PROVIDER_TIMEOUT"
  | "MODEL_UNAVAILABLE"
  | "EXECUTION_UNKNOWN"
  | "RESET_FAILED";

export type ErrorCategory =
  | "VALIDATION"
  | "AUTHENTICATION"
  | "AUTHORIZATION"
  | "NOT_FOUND"
  | "DOMAIN_RULE"
  | "CONFLICT"
  | "PERSISTENCE"
  | "INTEGRATION"
  | "MODEL"
  | "BUDGET"
  | "QUEUE"
  | "EXECUTION"
  | "RATE_LIMIT"
  | "CANCELLED"
  | "INTERNAL";

export type RetryDisposition =
  | "NEVER"
  | "SAFE_RETRY"
  | "RETRY_AFTER"
  | "REFRESH_AND_RETRY"
  | "REAUTHENTICATE"
  | "RECONCILE_FIRST"
  | "MANUAL_ACTION";

export const ERROR_STATUS_MAP: Readonly<Record<ErrorCode, number>> = {
  VALIDATION_ERROR: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  CONSENT_REQUIRED: 403,
  NOT_FOUND: 404,
  VERSION_CONFLICT: 409,
  LISTING_BUSY: 409,
  STALE_PRICE: 409,
  RESET_BUSY: 409,
  RESET_EPOCH_MISMATCH: 409,
  IDEMPOTENCY_CONFLICT: 409,
  EXPIRED: 410,
  PRICE_BOUND: 422,
  PRICE_OUT_OF_RANGE: 422,
  COST_INCOMPLETE: 422,
  COST_INVALID: 422,
  STALE_DATA: 422,
  RETRY_NOT_ALLOWED: 422,
  CAPABILITY_UNAVAILABLE: 422,
  RATE_LIMITED: 429,
  BUDGET_LIMIT: 429,
  INTERNAL_ERROR: 500,
  PROVIDER_UNAVAILABLE: 503,
  PROVIDER_TIMEOUT: 503,
  MODEL_UNAVAILABLE: 503,
  EXECUTION_UNKNOWN: 503,
  RESET_FAILED: 503,
};

export const ERROR_CATEGORY_MAP: Readonly<Record<ErrorCode, ErrorCategory>> = {
  VALIDATION_ERROR: "VALIDATION",
  UNAUTHENTICATED: "AUTHENTICATION",
  FORBIDDEN: "AUTHORIZATION",
  CONSENT_REQUIRED: "BUDGET",
  NOT_FOUND: "NOT_FOUND",
  VERSION_CONFLICT: "CONFLICT",
  LISTING_BUSY: "CONFLICT",
  STALE_PRICE: "CONFLICT",
  RESET_BUSY: "CONFLICT",
  RESET_EPOCH_MISMATCH: "CONFLICT",
  IDEMPOTENCY_CONFLICT: "CONFLICT",
  EXPIRED: "DOMAIN_RULE",
  PRICE_BOUND: "DOMAIN_RULE",
  PRICE_OUT_OF_RANGE: "DOMAIN_RULE",
  COST_INCOMPLETE: "DOMAIN_RULE",
  COST_INVALID: "DOMAIN_RULE",
  STALE_DATA: "DOMAIN_RULE",
  RETRY_NOT_ALLOWED: "DOMAIN_RULE",
  CAPABILITY_UNAVAILABLE: "DOMAIN_RULE",
  RATE_LIMITED: "RATE_LIMIT",
  BUDGET_LIMIT: "BUDGET",
  INTERNAL_ERROR: "INTERNAL",
  PROVIDER_UNAVAILABLE: "INTEGRATION",
  PROVIDER_TIMEOUT: "INTEGRATION",
  MODEL_UNAVAILABLE: "MODEL",
  EXECUTION_UNKNOWN: "EXECUTION",
  RESET_FAILED: "EXECUTION",
};

export const ERROR_RETRY_DISPOSITION_MAP: Readonly<Record<ErrorCode, RetryDisposition>> = {
  VALIDATION_ERROR: "NEVER",
  UNAUTHENTICATED: "REAUTHENTICATE",
  FORBIDDEN: "NEVER",
  CONSENT_REQUIRED: "MANUAL_ACTION",
  NOT_FOUND: "NEVER",
  VERSION_CONFLICT: "REFRESH_AND_RETRY",
  LISTING_BUSY: "REFRESH_AND_RETRY",
  STALE_PRICE: "REFRESH_AND_RETRY",
  RESET_BUSY: "RETRY_AFTER",
  RESET_EPOCH_MISMATCH: "REFRESH_AND_RETRY",
  IDEMPOTENCY_CONFLICT: "NEVER",
  EXPIRED: "REFRESH_AND_RETRY",
  PRICE_BOUND: "MANUAL_ACTION",
  PRICE_OUT_OF_RANGE: "MANUAL_ACTION",
  COST_INCOMPLETE: "MANUAL_ACTION",
  COST_INVALID: "MANUAL_ACTION",
  STALE_DATA: "REFRESH_AND_RETRY",
  RETRY_NOT_ALLOWED: "NEVER",
  CAPABILITY_UNAVAILABLE: "MANUAL_ACTION",
  RATE_LIMITED: "RETRY_AFTER",
  BUDGET_LIMIT: "MANUAL_ACTION",
  INTERNAL_ERROR: "NEVER",
  PROVIDER_UNAVAILABLE: "RETRY_AFTER",
  PROVIDER_TIMEOUT: "RECONCILE_FIRST",
  MODEL_UNAVAILABLE: "MANUAL_ACTION",
  EXECUTION_UNKNOWN: "RECONCILE_FIRST",
  RESET_FAILED: "MANUAL_ACTION",
};

export interface ValidationErrorDetail {
  readonly field: string;
  readonly issue: string;
}

export interface PublicErrorBody {
  readonly code: ErrorCode;
  readonly message: string;
  readonly retryAfter?: number;
  readonly details?: readonly ValidationErrorDetail[];
}

export interface AppErrorOptions {
  readonly code: ErrorCode;
  readonly message: string;
  readonly statusCode?: number;
  readonly category?: ErrorCategory;
  readonly retryDisposition?: RetryDisposition;
  readonly retryAfter?: number;
  readonly details?: readonly ValidationErrorDetail[];
  readonly cause?: unknown;
}

export const MAX_PUBLIC_VALIDATION_DETAILS = 20;

export class AppError extends Error {
  public readonly code: ErrorCode;
  public readonly statusCode: number;
  public readonly category: ErrorCategory;
  public readonly retryDisposition: RetryDisposition;
  public readonly retryAfter?: number;
  public readonly details?: readonly ValidationErrorDetail[];

  constructor(options: AppErrorOptions) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "AppError";
    this.code = options.code;
    this.statusCode = options.statusCode ?? ERROR_STATUS_MAP[options.code];
    this.category = options.category ?? ERROR_CATEGORY_MAP[options.code];
    this.retryDisposition = options.retryDisposition ?? ERROR_RETRY_DISPOSITION_MAP[options.code];
    this.retryAfter = options.retryAfter;
    this.details = options.details;
  }

  public toPublicBody(): PublicErrorBody {
    const body: {
      code: ErrorCode;
      message: string;
      retryAfter?: number;
      details?: readonly ValidationErrorDetail[];
    } = {
      code: this.code,
      message: this.message,
    };

    if (typeof this.retryAfter === "number" && this.retryAfter > 0) {
      body.retryAfter = Math.ceil(this.retryAfter);
    }

    if (this.code === "VALIDATION_ERROR" && this.details && this.details.length > 0) {
      body.details = this.details.slice(0, MAX_PUBLIC_VALIDATION_DETAILS).map((d) => ({
        field: d.field,
        issue: d.issue,
      }));
    }

    return body;
  }
}

export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError;
}

/**
 * Converts a ZodError into a sanitized 400 VALIDATION_ERROR AppError.
 * Emits only field path and Zod issue code; never echoes raw user values, secrets, or PII.
 */
export function fromZodError(error: ZodError, message = "Data permintaan tidak valid."): AppError {
  const details: ValidationErrorDetail[] = error.issues
    .slice(0, MAX_PUBLIC_VALIDATION_DETAILS)
    .map((issue) => ({
      field: issue.path.length > 0 ? issue.path.map(String).join(".") : "body",
      issue: issue.code,
    }));

  return new AppError({
    code: "VALIDATION_ERROR",
    message,
    details,
    cause: error,
  });
}

export function toAppError(error: unknown): AppError {
  if (isAppError(error)) {
    return error;
  }

  return new AppError({
    code: "INTERNAL_ERROR",
    message: "Terjadi kesalahan internal pada server.",
    cause: error,
  });
}
