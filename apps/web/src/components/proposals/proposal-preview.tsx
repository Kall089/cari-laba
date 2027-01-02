"use client";

import type { ProposalDetailResponseDto } from "@carilaba/domain";
import Link from "next/link";
import { useEffect, useState } from "react";

import { AgentTurn, type AgentEvidence } from "@/components/agent/agent-turn";
import { PriceChangeList } from "@/components/products/price-row";
import { buttonClass, SkeletonRows, StatusText } from "@/components/ui/primitives";
import { apiGet } from "@/lib/ui/api-client";
import { formatIdr, formatTimeId, getProposalStatusPresentation } from "@/lib/ui/format";

/**
 * Pratinjau usulan di percakapan Agent. Event `proposal_ref` hanya membawa ID, jadi harga dan
 * margin dibaca dari detail usulan backend. Persetujuan tetap di halaman Persetujuan.
 */
export function ProposalPreview({
  proposalId,
  itemCount,
  expiresAt,
  at,
  evidence,
}: {
  readonly proposalId: string;
  readonly itemCount: number;
  readonly expiresAt: string;
  readonly at: string;
  readonly evidence: AgentEvidence | null;
}) {
  const [detail, setDetail] = useState<ProposalDetailResponseDto | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    apiGet<ProposalDetailResponseDto>(`/api/proposals/${proposalId}`, controller.signal)
      .then(setDetail)
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [proposalId]);

  const pending = !detail || detail.summary.aggregateStatus === "PENDING";
  const extra = detail?.summary.potentialMonthlyDelta;

  return (
    <AgentTurn
      at={at}
      evidence={evidence}
      title={`${itemCount} harga baru siap ditinjau`}
      detail={
        pending
          ? `Berlaku sampai pukul ${formatTimeId(expiresAt)}.`
          : "Usulan ini sudah tidak menunggu keputusan."
      }
      aside={
        !pending &&
        detail && (
          <StatusText
            value={getProposalStatusPresentation(detail.summary.aggregateStatus)}
            className="mt-0.5 shrink-0"
          />
        )
      }
      footer={
        <>
          <div className="min-w-0 flex-1">
            <p className="text-[15px] leading-[22px] font-semibold">
              {extra
                ? `Perkiraan tambahan ${formatIdr(extra)} per bulan`
                : "Harga barunya sudah dihitung"}
            </p>
            <p className="text-[13px] leading-[18px] text-text-secondary">
              {extra ? "Bila penjualan tetap. " : ""}
              {pending ? "Belum ada harga yang berubah." : "Lihat hasilnya di halaman usulan."}
            </p>
          </div>
          <Link
            href={`/persetujuan?proposalId=${proposalId}`}
            className={buttonClass(
              pending ? "primary" : "secondary",
              "min-h-12 px-5 text-[15px] max-sm:w-full",
            )}
          >
            {pending ? "Tinjau dan putuskan" : "Buka usulan"}
          </Link>
        </>
      }
    >
      <div className="mt-3">
        {detail ? (
          <PriceChangeList
            items={detail.items.map((item) => ({
              listingId: item.id,
              name: item.product.name,
              provider: item.connection.provider,
              store: item.connection.displayName,
              price: item.expectedPrice,
              margin: item.currentMargin,
              newPrice: item.targetPrice,
              newMargin: item.targetMargin,
            }))}
          />
        ) : failed ? (
          <p className="pb-2 text-sm leading-5 text-text-secondary">
            Rinciannya belum bisa dimuat di sini. Buka usulannya untuk melihat harga.
          </p>
        ) : (
          <div className="pb-2">
            <SkeletonRows rows={3} label="Memuat rincian usulan..." className="h-16" />
          </div>
        )}
      </div>
    </AgentTurn>
  );
}
