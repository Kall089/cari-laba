import type {
  ListProductsResponseDto,
  NestedListingDto,
  ProductCatalogItemDto,
} from "@carilaba/domain";

import { useEffect, useState } from "react";

import { apiGet } from "@/lib/ui/api-client";
import { profitLevel, type ProfitLevel } from "@/lib/ui/format";

const MAX_PAGES = 3;

/**
 * Katalog untuk kebutuhan tampilan (nama barang di Riwayat, pilihan kategori di Produk).
 * Dibatasi 300 produk supaya halaman tidak menunggu katalog besar.
 */
export async function fetchCatalog(
  signal?: AbortSignal,
): Promise<readonly ProductCatalogItemDto[]> {
  return (await fetchCatalogPart(signal)).items;
}

export interface CatalogPart {
  readonly items: readonly ProductCatalogItemDto[];
  readonly hasMore: boolean;
}

/** Sama seperti `fetchCatalog`, dengan keterangan apakah katalognya masih berlanjut. */
export async function fetchCatalogPart(
  signal?: AbortSignal,
  maxPages = MAX_PAGES,
  filters: Readonly<Record<string, string>> = {},
): Promise<CatalogPart> {
  const items: ProductCatalogItemDto[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < maxPages; page += 1) {
    const params = new URLSearchParams({ ...filters, limit: "100" });
    if (cursor) params.set("cursor", cursor);
    const res: ListProductsResponseDto = await apiGet(`/api/products?${params}`, signal);
    items.push(...res.items);
    cursor = res.nextCursor;
    if (!cursor) break;
  }
  return { items, hasMore: cursor !== null };
}

/** Modal yang kosong bukan nol: untung barangnya belum bisa dihitung. */
export const hasUsableCost = (product: ProductCatalogItemDto) =>
  Boolean(product.cost && product.cost.completeness !== "INCOMPLETE");

export interface ListingProfit {
  readonly level: ProfitLevel;
  readonly margin: string;
  readonly amount: string | null;
  readonly feeRate: string | null;
  readonly breakEven: string | null;
}

/** Untung satu harga seperti yang dihitung backend; `null` bila belum bisa dihitung. */
export function readProfit(listing: NestedListingDto | undefined): ListingProfit | null {
  const profit = listing?.profitability;
  if (!profit?.eligible || !profit.margin) return null;
  return {
    level: profitLevel(profit.margin),
    margin: profit.margin,
    amount: profit.contributionPerUnit,
    feeRate: profit.effectiveFeeRate,
    breakEven: profit.breakEvenPrice,
  };
}

export interface RankedListing {
  readonly product: ProductCatalogItemDto;
  readonly listing: NestedListingDto;
  readonly margin: string;
}

/** Mengurutkan margin yang sudah dihitung backend, dari yang paling tipis. Hanya untuk urutan. */
export function rankListings(products: readonly ProductCatalogItemDto[]): readonly RankedListing[] {
  return products
    .flatMap((product) =>
      product.listings.flatMap((listing) => {
        const margin = listing.profitability?.eligible ? listing.profitability.margin : null;
        return margin ? [{ product, listing, margin }] : [];
      }),
    )
    .sort((a, b) => Number(a.margin) - Number(b.margin));
}

export interface ListingInfo {
  readonly name: string;
  readonly provider: string;
}

export function listingInfoOf(
  products: readonly ProductCatalogItemDto[],
): ReadonlyMap<string, ListingInfo> {
  return new Map(
    products.flatMap((product) =>
      product.listings.map(
        (listing) => [listing.id, { name: product.name, provider: listing.provider }] as const,
      ),
    ),
  );
}

/** Banyak data hanya membawa ID harga. Nama barangnya dicari di katalog, sekali, bila dibutuhkan. */
export function useListingInfo(needed: boolean): ReadonlyMap<string, ListingInfo> {
  const [catalog, setCatalog] = useState<readonly ProductCatalogItemDto[]>([]);
  useEffect(() => {
    if (!needed) return;
    const controller = new AbortController();
    fetchCatalog(controller.signal)
      .then(setCatalog)
      .catch(() => undefined);
    return () => controller.abort();
  }, [needed]);
  return listingInfoOf(catalog);
}
