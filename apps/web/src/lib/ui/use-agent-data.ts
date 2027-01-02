"use client";

import type {
  ListConnectionsResponseDto,
  ProductCatalogItemDto,
  SummaryResponseDto,
} from "@carilaba/domain";
import { useEffect, useMemo, useState } from "react";

import { apiGet } from "@/lib/ui/api-client";
import { fetchCatalog, listingInfoOf, type ListingInfo } from "@/lib/ui/catalog";

export interface AgentData {
  readonly summary: SummaryResponseDto;
  readonly connections: ListConnectionsResponseDto["items"];
  readonly products: readonly ProductCatalogItemDto[];
}

/** Data toko di sekitar percakapan. Bila gagal dimuat, percakapannya sendiri tetap berjalan. */
export function useAgentData(resetEpoch: number | undefined) {
  const [data, setData] = useState<AgentData | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (resetEpoch === undefined) return;
    const controller = new AbortController();
    Promise.all([
      apiGet<SummaryResponseDto>("/api/summary", controller.signal),
      apiGet<ListConnectionsResponseDto>("/api/connections", controller.signal),
      fetchCatalog(controller.signal),
    ])
      .then(([summary, connections, products]) =>
        setData({ summary, connections: connections.items, products }),
      )
      .catch(() => undefined)
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [resetEpoch]);

  const listings: ReadonlyMap<string, ListingInfo> = useMemo(
    () => listingInfoOf(data?.products ?? []),
    [data],
  );
  return { data, listings, loading };
}
