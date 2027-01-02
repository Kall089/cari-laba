import type { AgentResponseBlock } from "@carilaba/domain";
import { useState, type ReactNode } from "react";

import { AgentTurn, type AgentEvidence } from "@/components/agent/agent-turn";
import { AgentResponseRenderer } from "@/components/agent/blocks/agent-response-renderer";
import { MarginRow, PriceChangeList } from "@/components/products/price-row";
import { Button } from "@/components/ui/primitives";
import { TargetLegend } from "@/components/ui/product-visuals";
import type { PriceResult } from "@/lib/ui/agent-result";
import type { ListingInfo } from "@/lib/ui/catalog";
import { formatProviderLabel } from "@/lib/ui/format";

const SHOWN_AT_FIRST = 5;

/**
 * Jawaban Agent.
 * - Alur tetap (FIXED) menampilkan daftar barang/harga (`PriceResult`).
 * - Mode AGENT mendukung komposisi blok dinamis (`blocks`: KPI, grafik, tabel, ranking,
 *   temuan, rekomendasi, peringatan) berdampingan dengan penjelasan natural.
 * - Percakapan lama tanpa `blocks` tetap tampil utuh sebagai teks (backward compatible).
 */
export function AgentAnswer({
  title,
  body,
  at,
  result,
  blocks,
  listings,
  evidence,
  actions,
}: {
  readonly title: string;
  readonly body: string;
  readonly at: string;
  readonly result: PriceResult | null;
  readonly blocks?: readonly AgentResponseBlock[];
  readonly listings: ReadonlyMap<string, ListingInfo>;
  readonly evidence: AgentEvidence | null;
  readonly actions?: ReactNode;
}) {
  const [showAll, setShowAll] = useState(false);
  const rows = (result?.rows ?? []).map((row) => {
    const info = listings.get(row.listingId);
    const provider = info?.provider ?? "";
    return {
      ...row,
      name: row.productName ?? info?.name ?? "Memuat nama barang...",
      provider,
      store: row.storeName ?? formatProviderLabel(provider),
    };
  });
  const shown = showAll ? rows : rows.slice(0, SHOWN_AT_FIRST);
  const notes = result?.notes ?? [];

  return (
    <AgentTurn
      title={result?.title ?? title}
      detail={result?.text ?? body}
      at={at}
      evidence={evidence}
      actions={actions}
    >
      {(shown.length > 0 || notes.length > 0) && (
        <div className="mt-2">
          {shown.some((row) => row.newPrice !== null) ? (
            <PriceChangeList items={shown} />
          ) : (
            <ul className="divide-y divide-hairline">
              {shown.map((row) => (
                <MarginRow
                  key={row.listingId}
                  name={row.name}
                  provider={row.provider}
                  price={row.price}
                  margin={row.margin}
                  estimated={row.estimated}
                />
              ))}
            </ul>
          )}
          {rows.length > shown.length && (
            <Button onClick={() => setShowAll(true)} className="mb-3 w-full">
              Lihat {rows.length} harga
            </Button>
          )}
          {shown.length > 0 && <TargetLegend className="border-t border-hairline pt-3" />}
          {notes.length > 0 && (
            <p className="mt-1.5 text-[13px] leading-[18px] text-text-secondary">
              {notes.join(" ")}
            </p>
          )}
        </div>
      )}
      {result === null && blocks && blocks.length > 0 && <AgentResponseRenderer blocks={blocks} />}
    </AgentTurn>
  );
}
