import type {
  CurrencyCode,
  ListingStatus,
  ProviderCapability,
  ProviderCode,
  SimulatorFailMode,
} from "@carilaba/domain";

import type { NormalizedIntegrationError } from "./errors";

export interface IntegrationCallContext {
  readonly workspaceId: string;
  readonly provider: ProviderCode;
  readonly resetEpoch: number;
  readonly correlationId: string;
}

export interface NormalizedMarketplaceProduct {
  readonly externalListingId: string;
  readonly externalVariantId: string | null;
  readonly variantLabel: string | null;
  readonly providerSku: string | null;
  readonly title: string;
  readonly category: string;
  readonly price: string | null;
  readonly currencyCode: CurrencyCode;
  readonly stockSnapshot: string | null;
  readonly minPrice: string;
  readonly maxPrice: string;
  readonly priceStep: string;
  readonly status: ListingStatus;
  readonly observedAt: Date;
}

export interface ListMarketplaceProductsResult {
  readonly items: readonly NormalizedMarketplaceProduct[];
  readonly nextCursor: string | null;
  readonly resetEpoch: number;
  readonly observedAt: Date;
  readonly providerRequestId: string;
}

export interface ObservedPrice {
  readonly externalListingId: string;
  readonly externalVariantId: string | null;
  readonly price: string | null;
  readonly currencyCode: CurrencyCode;
  readonly minPrice: string;
  readonly maxPrice: string;
  readonly priceStep: string;
  readonly status: ListingStatus;
  readonly resetEpoch: number;
  readonly observedAt: Date;
  readonly providerRequestId: string;
}

export interface UpdatePriceRequest {
  readonly externalListingId: string;
  readonly externalVariantId?: string | null;
  readonly expectedPrice: string;
  readonly targetPrice: string;
  readonly currencyCode?: CurrencyCode;
  readonly idempotencyKey: string;
  readonly operationId?: string;
}

/**
 * Canonical price write result contract (INTEGRATION_CONTRACTS.md §9.4).
 * - ACCEPTED: provider acknowledged the write, NOT proof of verification (read-back required).
 * - REJECTED: confirmed failure where evidence proves no external write side effect occurred.
 * - UNKNOWN: ambiguous outcome (e.g., timeout after send); requires read-back/reconciliation, never blind retry.
 */
export type PriceWriteResult =
  | {
      readonly outcome: "ACCEPTED";
      readonly providerRequestId: string;
      readonly acceptedAt: string;
      readonly appliedPrice: string;
      readonly replayed: boolean;
    }
  | {
      readonly outcome: "REJECTED";
      readonly providerRequestId?: string;
      readonly error: NormalizedIntegrationError;
    }
  | {
      readonly outcome: "UNKNOWN";
      readonly providerRequestId?: string;
      readonly error: NormalizedIntegrationError;
    };

export interface MarketplaceAdapter {
  getCapabilities(provider: ProviderCode): readonly ProviderCapability[];

  listProducts(
    context: IntegrationCallContext,
    options?: { readonly cursor?: string | null; readonly limit?: number },
  ): Promise<ListMarketplaceProductsResult>;

  getPrice(
    context: IntegrationCallContext,
    input: { readonly externalListingId: string; readonly externalVariantId?: string | null },
  ): Promise<ObservedPrice>;

  updatePrice(
    context: IntegrationCallContext,
    input: UpdatePriceRequest,
  ): Promise<PriceWriteResult>;
}

export interface SetSimulatorFaultInput {
  readonly mode: SimulatorFailMode;
  readonly targetExternalListingId?: string | null;
  readonly idempotencyKey?: string;
}

export interface SetSimulatorFaultResult {
  readonly workspaceId: string;
  readonly provider: ProviderCode;
  readonly faultMode: SimulatorFailMode;
  readonly targetExternalListingId: string | null;
  readonly resetEpoch: number;
  readonly providerRequestId: string;
  readonly updatedAt: string;
}

export interface ResetSimulatorWorkspaceInput {
  readonly resetId: string;
  readonly expectedEpoch: number;
  readonly newEpoch: number;
}

export interface ResetSimulatorWorkspaceResult {
  readonly resetId: string;
  readonly workspaceId: string;
  readonly provider: ProviderCode;
  readonly resetEpoch: number;
  readonly faultMode: "NORMAL";
  readonly listingCount: number;
  readonly fixtureVersion: string;
  readonly fixtureDigest: string;
  readonly providerRequestId: string;
  readonly resetAt: string;
}

export interface ResetReadBackVerificationResult {
  readonly verified: boolean;
  readonly observedListingCount: number;
  readonly computedDigest: string;
  readonly expectedDigest: string;
  readonly observedResetEpoch: number;
  readonly observedAt: Date;
  readonly items: readonly NormalizedMarketplaceProduct[];
}

export interface SimulatorControlAdapter {
  setFaultMode(
    context: IntegrationCallContext,
    input: SetSimulatorFaultInput,
  ): Promise<SetSimulatorFaultResult>;

  resetWorkspace(
    context: IntegrationCallContext,
    input: ResetSimulatorWorkspaceInput,
  ): Promise<ResetSimulatorWorkspaceResult>;

  verifyResetReadBack(
    context: IntegrationCallContext,
    expected: {
      readonly resetEpoch: number;
      readonly expectedDigest: string;
      readonly expectedListingCount: number;
      readonly fixtureVersion: string;
    },
  ): Promise<ResetReadBackVerificationResult>;
}
