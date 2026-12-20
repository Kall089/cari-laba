export type ErrorCode =
  | "VALIDATION_ERROR"
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "VERSION_CONFLICT"
  | "LISTING_BUSY"
  | "STALE_PRICE"
  | "RESET_BUSY"
  | "RESET_EPOCH_MISMATCH"
  | "EXPIRED"
  | "PRICE_BOUND"
  | "COST_INCOMPLETE"
  | "COST_INVALID"
  | "RETRY_NOT_ALLOWED"
  | "CAPABILITY_UNAVAILABLE"
  | "RATE_LIMITED"
  | "BUDGET_LIMIT"
  | "INTERNAL_ERROR"
  | "MODEL_UNAVAILABLE"
  | "RESET_FAILED";

export const ERROR_STATUS_MAP: Readonly<Record<ErrorCode, number>> = {
  VALIDATION_ERROR: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  VERSION_CONFLICT: 409,
  LISTING_BUSY: 409,
  STALE_PRICE: 409,
  RESET_BUSY: 409,
  RESET_EPOCH_MISMATCH: 409,
  EXPIRED: 410,
  PRICE_BOUND: 422,
  COST_INCOMPLETE: 422,
  COST_INVALID: 422,
  RETRY_NOT_ALLOWED: 422,
  CAPABILITY_UNAVAILABLE: 422,
  RATE_LIMITED: 429,
  BUDGET_LIMIT: 429,
  INTERNAL_ERROR: 500,
  MODEL_UNAVAILABLE: 503,
  RESET_FAILED: 503,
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
  readonly retryAfter?: number;
  readonly details?: readonly ValidationErrorDetail[];
  readonly cause?: unknown;
}

export class AppError extends Error {
  public readonly code: ErrorCode;
  public readonly statusCode: number;
  public readonly retryAfter?: number;
  public readonly details?: readonly ValidationErrorDetail[];

  constructor(options: AppErrorOptions) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "AppError";
    this.code = options.code;
    this.statusCode = options.statusCode ?? ERROR_STATUS_MAP[options.code];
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
      body.details = this.details.map((d) => ({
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
