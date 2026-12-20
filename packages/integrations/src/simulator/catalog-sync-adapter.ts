import type {
  CatalogSyncConnectionContext,
  CatalogSyncSnapshotResult,
  MarketplaceCatalogSyncPort,
  SyncedMarketplaceListingItem,
} from "@carilaba/domain";

import type { MarketplaceAdapter } from "../contracts/adapter";
import { mapIntegrationErrorToAppError } from "../contracts/errors";

/**
 * Concrete implementation of CORE-03's `MarketplaceCatalogSyncPort` (DG-3.3).
 * Fetches a bounded, read-only catalog snapshot from Simulator A/B via `MarketplaceAdapter`
 * and normalizes all integration errors onto the 27-code `AppError` registry (ADR-006).
 */
export class SimulatorCatalogSyncAdapter implements MarketplaceCatalogSyncPort {
  private readonly adapter: MarketplaceAdapter;

  constructor(adapter: MarketplaceAdapter) {
    this.adapter = adapter;
  }

  public async fetchCatalogSnapshot(
    context: CatalogSyncConnectionContext,
    options: { readonly limit: number },
  ): Promise<CatalogSyncSnapshotResult> {
    const maxItems = Math.max(1, Math.min(Math.trunc(options.limit), 200));
    const collected: SyncedMarketplaceListingItem[] = [];
    let cursor: string | null = null;
    let latestObservedAt = new Date();
    let pageGuard = 0;

    try {
      while (collected.length < maxItems) {
        pageGuard += 1;
        if (pageGuard > 10) {
          break;
        }

        const remaining = maxItems - collected.length;
        const page = await this.adapter.listProducts(
          {
            workspaceId: context.workspaceId,
            provider: context.provider,
            resetEpoch: context.resetEpoch ?? 0,
            correlationId: context.correlationId,
          },
          {
            cursor,
            limit: remaining,
          },
        );

        latestObservedAt = page.observedAt;
        for (const item of page.items) {
          collected.push({
            externalListingId: item.externalListingId,
            externalVariantId: item.externalVariantId,
            variantLabel: item.variantLabel,
            providerSku: item.providerSku,
            title: item.title,
            price: item.price === null ? null : BigInt(item.price),
            currencyCode: item.currencyCode,
            stockSnapshot: item.stockSnapshot,
            status: item.status,
            observedAt: item.observedAt,
          });
          if (collected.length >= maxItems) {
            break;
          }
        }

        cursor = page.nextCursor;
        if (cursor === null) {
          break;
        }
      }
    } catch (error) {
      throw mapIntegrationErrorToAppError(error);
    }

    return {
      items: collected,
      observedAt: latestObservedAt,
    };
  }
}
