import {
  AppError,
  parsePositiveIdrString,
  type ListingProviderConstraintContext,
  type ListingProviderConstraintPort,
  type ProviderPriceConstraints,
} from "@carilaba/domain";

import type { MarketplaceAdapter } from "../contracts/adapter";
import { isIntegrationError, mapIntegrationErrorToAppError } from "../contracts/errors";

function parseProviderPositiveBound(raw: string, fieldName: string): bigint {
  try {
    return parsePositiveIdrString(raw, fieldName);
  } catch (error) {
    throw new AppError({
      code: "CAPABILITY_UNAVAILABLE",
      message: "Konfigurasi batasan harga dari provider tidak valid.",
      details: [{ field: fieldName, issue: "invalid_provider_price_constraint" }],
      cause: error,
    });
  }
}

/**
 * Narrow, strictly read-only CORE-06 adapter exposing provider price constraints
 * (`minPrice`, `maxPrice`, `priceStep`, `currencyCode`) via `MarketplaceAdapter.getPrice()`.
 *
 * Guarantees:
 * - ZERO external price writes (never invokes `updatePrice`).
 * - Never fabricates synthetic limits when the provider adapter fails or is unavailable.
 */
export class SimulatorPriceConstraintAdapter implements ListingProviderConstraintPort {
  private readonly adapter: MarketplaceAdapter;

  constructor(adapter: MarketplaceAdapter) {
    this.adapter = adapter;
  }

  public async getListingPriceConstraints(
    context: ListingProviderConstraintContext,
    input: {
      readonly externalListingId: string;
      readonly externalVariantId: string | null;
    },
  ): Promise<ProviderPriceConstraints> {
    try {
      const observed = await this.adapter.getPrice(
        {
          workspaceId: context.workspaceId,
          provider: context.provider,
          resetEpoch: context.resetEpoch,
          correlationId: context.correlationId,
        },
        {
          externalListingId: input.externalListingId,
          externalVariantId: input.externalVariantId,
        },
      );

      const minPrice = parseProviderPositiveBound(observed.minPrice, "provider.minPrice");
      const maxPrice = parseProviderPositiveBound(observed.maxPrice, "provider.maxPrice");
      const priceStep = parseProviderPositiveBound(observed.priceStep, "provider.priceStep");

      if (minPrice > maxPrice) {
        throw new AppError({
          code: "CAPABILITY_UNAVAILABLE",
          message:
            "Konfigurasi batas harga provider tidak valid (batas minimum melebihi batas maksimum).",
          details: [{ field: "providerConstraints", issue: "inverted_provider_price_bounds" }],
        });
      }

      return Object.freeze({
        minPrice,
        maxPrice,
        priceStep,
        currencyCode: observed.currencyCode,
        observedAt: observed.observedAt,
        source: "PROVIDER_ADAPTER",
        providerRequestId: observed.providerRequestId,
      });
    } catch (error) {
      if (isIntegrationError(error)) {
        throw mapIntegrationErrorToAppError(error);
      }
      throw error;
    }
  }
}
