export const WIRE_PROVIDERS = ["sim-a", "sim-b"] as const;
export type WireProvider = (typeof WIRE_PROVIDERS)[number];

export const SIMULATOR_FAULT_MODES = [
  "NORMAL",
  "FAIL_BEFORE_WRITE",
  "FAIL_ONCE",
  "TIMEOUT_AFTER_WRITE",
  "RATE_LIMITED",
] as const;
export type SimulatorFaultMode = (typeof SIMULATOR_FAULT_MODES)[number];

export const SIMULATOR_LISTING_STATUSES = ["ACTIVE", "INACTIVE"] as const;
export type SimulatorListingStatus = (typeof SIMULATOR_LISTING_STATUSES)[number];

export type SimulatorErrorCode =
  | "VALIDATION_ERROR"
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "STALE_PRICE"
  | "RESET_EPOCH_MISMATCH"
  | "IDEMPOTENCY_CONFLICT"
  | "PRICE_OUT_OF_RANGE"
  | "CAPABILITY_UNAVAILABLE"
  | "RATE_LIMITED"
  | "PROVIDER_UNAVAILABLE"
  | "INTERNAL_ERROR";

export const SIMULATOR_ERROR_STATUS: Readonly<Record<SimulatorErrorCode, number>> = {
  VALIDATION_ERROR: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  STALE_PRICE: 409,
  RESET_EPOCH_MISMATCH: 409,
  IDEMPOTENCY_CONFLICT: 409,
  PRICE_OUT_OF_RANGE: 422,
  CAPABILITY_UNAVAILABLE: 422,
  RATE_LIMITED: 429,
  PROVIDER_UNAVAILABLE: 503,
  INTERNAL_ERROR: 500,
};

export interface SimulatorErrorOptions {
  readonly code: SimulatorErrorCode;
  readonly message: string;
  readonly statusCode?: number;
  readonly retryAfterSeconds?: number;
  readonly effectApplied?: boolean;
  readonly observedPrice?: string | null;
  readonly currentResetEpoch?: number;
  readonly providerRequestId?: string;
}

export class SimulatorHttpError extends Error {
  public readonly code: SimulatorErrorCode;
  public readonly statusCode: number;
  public readonly retryAfterSeconds?: number;
  public readonly effectApplied?: boolean;
  public readonly observedPrice?: string | null;
  public readonly currentResetEpoch?: number;
  public readonly providerRequestId?: string;

  constructor(options: SimulatorErrorOptions) {
    super(options.message);
    this.name = "SimulatorHttpError";
    this.code = options.code;
    this.statusCode = options.statusCode ?? SIMULATOR_ERROR_STATUS[options.code];
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.effectApplied = options.effectApplied;
    this.observedPrice = options.observedPrice;
    this.currentResetEpoch = options.currentResetEpoch;
    this.providerRequestId = options.providerRequestId;
  }
}

export interface SimulatorListingRecord {
  readonly externalListingId: string;
  readonly externalVariantId: string | null;
  readonly variantLabel: string | null;
  readonly sku: string | null;
  readonly title: string;
  readonly category: string;
  readonly price: string | null;
  readonly currency: "IDR";
  readonly stock: string | null;
  readonly minPrice: string;
  readonly maxPrice: string;
  readonly priceStep: string;
  readonly status: SimulatorListingStatus;
  readonly version: number;
  readonly updatedAt: string;
}

export interface SimulatorWorkspaceStateRecord {
  readonly workspaceId: string;
  readonly provider: WireProvider;
  readonly resetEpoch: number;
  readonly faultMode: SimulatorFaultMode;
  readonly failListingId: string | null;
  readonly failOnceConsumed: boolean;
  readonly fixtureVersion: string;
  readonly updatedAt: string;
}

export interface ListListingsResult {
  readonly items: readonly SimulatorListingRecord[];
  readonly nextCursor: string | null;
  readonly resetEpoch: number;
  readonly observedAt: string;
  readonly providerRequestId: string;
}

export interface GetPriceResult {
  readonly externalListingId: string;
  readonly externalVariantId: string | null;
  readonly price: string | null;
  readonly currency: "IDR";
  readonly minPrice: string;
  readonly maxPrice: string;
  readonly priceStep: string;
  readonly status: SimulatorListingStatus;
  readonly resetEpoch: number;
  readonly observedAt: string;
  readonly providerRequestId: string;
}

export interface UpdatePriceInput {
  readonly workspaceId: string;
  readonly provider: WireProvider;
  readonly externalListingId: string;
  readonly externalVariantId: string | null;
  readonly expectedPrice: string;
  readonly targetPrice: string;
  readonly currency: "IDR";
  readonly resetEpoch: number;
  readonly idempotencyKey: string;
  readonly operationId?: string;
  readonly correlationId: string;
}

export interface UpdatePriceResponseBody {
  readonly accepted: true;
  readonly externalListingId: string;
  readonly externalVariantId: string | null;
  readonly appliedPrice: string;
  readonly currency: "IDR";
  readonly resetEpoch: number;
  readonly providerRequestId: string;
  readonly processedAt: string;
}

export interface UpdatePriceStoreResult {
  readonly response: UpdatePriceResponseBody;
  readonly replayed: boolean;
  readonly simulateTimeoutAfterCommit: boolean;
}

export interface SetFaultModeInput {
  readonly workspaceId: string;
  readonly provider: WireProvider;
  readonly mode: SimulatorFaultMode;
  readonly targetExternalListingId: string | null;
  readonly resetEpoch: number;
  readonly idempotencyKey: string | null;
  readonly correlationId: string;
}

export interface SetFaultModeResponseBody {
  readonly workspaceId: string;
  readonly provider: WireProvider;
  readonly faultMode: SimulatorFaultMode;
  readonly targetExternalListingId: string | null;
  readonly resetEpoch: number;
  readonly providerRequestId: string;
  readonly updatedAt: string;
}

export interface ResetWorkspaceInput {
  readonly workspaceId: string;
  readonly provider: WireProvider;
  readonly resetId: string;
  readonly expectedEpoch: number;
  readonly newEpoch: number;
  readonly idempotencyKey: string;
  readonly correlationId: string;
}

export interface ResetWorkspaceResponseBody {
  readonly resetId: string;
  readonly workspaceId: string;
  readonly provider: WireProvider;
  readonly resetEpoch: number;
  readonly faultMode: "NORMAL";
  readonly listingCount: number;
  readonly fixtureVersion: string;
  readonly fixtureDigest: string;
  readonly providerRequestId: string;
  readonly resetAt: string;
}
