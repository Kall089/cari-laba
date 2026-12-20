import {
  SimulatorHttpError,
  type SimulatorListingRecord,
  type SimulatorWorkspaceStateRecord,
} from "../types.ts";

export interface PriceBoundsValidationInput {
  readonly targetPrice: string;
  readonly expectedPrice: string;
  readonly listing: SimulatorListingRecord;
  readonly providerRequestId: string;
}

const POSITIVE_INTEGER_PATTERN = /^[1-9]\d*$/;

export function parsePositiveIdrBigInt(raw: string, fieldName: string): bigint {
  if (!POSITIVE_INTEGER_PATTERN.test(raw)) {
    throw new SimulatorHttpError({
      code: "VALIDATION_ERROR",
      message: `Field ${fieldName} harus berupa bilangan bulat Rupiah positif dalam bentuk string.`,
    });
  }
  return BigInt(raw);
}

/**
 * Validates expectedPrice precondition, non-null current price, active listing status,
 * and provider-specific min/max/step price bounds (SIM-04, SIM-16, SIM-23).
 */
export function validatePriceMutationPreconditions(input: PriceBoundsValidationInput): bigint {
  const { listing, expectedPrice, targetPrice, providerRequestId } = input;

  if (listing.status !== "ACTIVE") {
    throw new SimulatorHttpError({
      code: "CAPABILITY_UNAVAILABLE",
      message: "Listing tidak aktif dan tidak dapat diperbarui harganya.",
      effectApplied: false,
      providerRequestId,
    });
  }

  const targetBigInt = parsePositiveIdrBigInt(targetPrice, "targetPrice");
  parsePositiveIdrBigInt(expectedPrice, "expectedPrice");

  const minBigInt = BigInt(listing.minPrice);
  const maxBigInt = BigInt(listing.maxPrice);
  const stepBigInt = BigInt(listing.priceStep);

  if (targetBigInt < minBigInt || targetBigInt > maxBigInt || targetBigInt % stepBigInt !== 0n) {
    throw new SimulatorHttpError({
      code: "PRICE_OUT_OF_RANGE",
      message: "Harga target melanggar batas min/max atau kelipatan harga provider.",
      effectApplied: false,
      observedPrice: listing.price,
      providerRequestId,
    });
  }

  if (listing.price === null || listing.price !== expectedPrice) {
    throw new SimulatorHttpError({
      code: "STALE_PRICE",
      message: "Harga aktual listing berbeda dari expectedPrice.",
      effectApplied: false,
      observedPrice: listing.price,
      providerRequestId,
    });
  }

  return targetBigInt;
}

export type FaultDecision =
  | { readonly action: "PROCEED"; readonly simulateTimeoutAfterCommit: false }
  | { readonly action: "PROCEED"; readonly simulateTimeoutAfterCommit: true }
  | {
      readonly action: "REJECT_BEFORE_WRITE";
      readonly consumeFailOnce: boolean;
      readonly error: SimulatorHttpError;
    };

/**
 * Deterministic 5-mode fault evaluation for price mutations (ADR-005, SIM-09..SIM-15).
 * Scoped strictly to (workspaceId, provider) state.
 */
export function evaluateWriteFault(input: {
  readonly state: SimulatorWorkspaceStateRecord;
  readonly externalListingId: string;
  readonly providerRequestId: string;
  readonly rateLimitRetryAfterSeconds: number;
}): FaultDecision {
  const { state, externalListingId, providerRequestId, rateLimitRetryAfterSeconds } = input;

  const targetMatches = state.failListingId === null || state.failListingId === externalListingId;

  if (!targetMatches) {
    return { action: "PROCEED", simulateTimeoutAfterCommit: false };
  }

  switch (state.faultMode) {
    case "NORMAL":
      return { action: "PROCEED", simulateTimeoutAfterCommit: false };

    case "FAIL_BEFORE_WRITE":
      return {
        action: "REJECT_BEFORE_WRITE",
        consumeFailOnce: false,
        error: new SimulatorHttpError({
          code: "PROVIDER_UNAVAILABLE",
          message: "Simulator menolak permintaan sebelum mutasi (FAIL_BEFORE_WRITE).",
          effectApplied: false,
          providerRequestId,
        }),
      };

    case "FAIL_ONCE":
      if (state.failOnceConsumed) {
        return { action: "PROCEED", simulateTimeoutAfterCommit: false };
      }
      return {
        action: "REJECT_BEFORE_WRITE",
        consumeFailOnce: true,
        error: new SimulatorHttpError({
          code: "PROVIDER_UNAVAILABLE",
          message: "Simulator mengalami kegagalan sementara satu kali (FAIL_ONCE).",
          effectApplied: false,
          providerRequestId,
        }),
      };

    case "RATE_LIMITED":
      return {
        action: "REJECT_BEFORE_WRITE",
        consumeFailOnce: false,
        error: new SimulatorHttpError({
          code: "RATE_LIMITED",
          message: "Permintaan ditolak sementara oleh batas laju simulator (429).",
          retryAfterSeconds: rateLimitRetryAfterSeconds,
          effectApplied: false,
          providerRequestId,
        }),
      };

    case "TIMEOUT_AFTER_WRITE":
      return {
        action: "PROCEED",
        simulateTimeoutAfterCommit: true,
      };
  }
}
