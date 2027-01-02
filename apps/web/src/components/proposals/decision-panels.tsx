import type {
  ProposalDetailExecutionDto,
  ProposalDetailItemDto,
  ProposalDetailResponseDto,
  SummaryResponseDto,
} from "@carilaba/domain";
import { Check, Loader2 } from "lucide-react";
import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";

import { Button, buttonClass, cx } from "@/components/ui/primitives";
import { ProductImage, StoreMark, StoreName } from "@/components/ui/product-visuals";
import { apiGet } from "@/lib/ui/api-client";
import { displayName, formatIdr } from "@/lib/ui/format";

const PANEL_TITLE_CLASS = "text-xl leading-[26px] font-bold tracking-[-0.015em]";

/**
 * Keputusan pemilik. Di layar lebar panel ini ada di samping daftar; di bawah itu menjadi bilah
 * yang menempel di bawah layar supaya tombolnya selalu terjangkau.
 */
export function DecisionPanel({
  detail,
  chosen,
  canDecide,
  busy,
  hiddenOnSmall,
  onReject,
  onRevise,
  onApprove,
}: {
  readonly detail: ProposalDetailResponseDto;
  readonly chosen: readonly ProposalDetailItemDto[];
  readonly canDecide: boolean;
  readonly busy: boolean;
  /** Saat hitung mundur penolakan tampil, bilah bawah memberi tempat untuk pesannya. */
  readonly hiddenOnSmall: boolean;
  readonly onReject: () => void;
  readonly onRevise: () => void;
  readonly onApprove: () => void;
}) {
  const { items, summary } = detail;
  const total = summary.potentialMonthlyDelta;
  return (
    <section
      aria-labelledby="decision-heading"
      data-decision-bar={hiddenOnSmall ? undefined : ""}
      className={cx(
        "z-20 bg-action-soft max-xl:order-last",
        "max-md:sticky max-md:bottom-0 max-md:border-t max-md:border-hairline max-md:bg-surface-card max-md:-mx-4 max-md:px-4 max-md:pt-3 max-md:pb-[calc(0.75rem+env(safe-area-inset-bottom))]",
        "md:rounded-card md:max-xl:sticky md:max-xl:bottom-4 md:max-xl:flex md:max-xl:items-center md:max-xl:justify-between md:max-xl:gap-6 md:max-xl:p-5 md:max-xl:shadow-[0_8px_24px_-8px_rgb(17_19_21/0.35)] xl:p-6",
        hiddenOnSmall && "max-xl:hidden",
      )}
    >
      <div className="max-md:sr-only">
        <h2 id="decision-heading" className={PANEL_TITLE_CLASS}>
          Keputusan Anda
        </h2>
        <p aria-live="polite" className="mt-0.5 text-sm leading-5 text-text-secondary">
          {chosen.length} dari {items.length} harga dicentang
        </p>
      </div>

      <div className="max-xl:hidden">
        {chosen.length === 0 ? (
          <p className="mt-4 text-sm leading-5">
            Centang harga di sebelah kiri. Boleh menyetujui sebagian saja.
          </p>
        ) : (
          <ul className="mt-4 space-y-3 text-sm leading-5">
            {chosen.map((item) => (
              <li key={item.id} className="flex justify-between gap-4">
                <span className="flex min-w-0 items-start gap-2 text-text-secondary">
                  <StoreMark provider={item.connection.provider} />
                  {displayName(item.product.name)}
                </span>
                <span className="font-semibold tabular-nums">{formatIdr(item.targetPrice)}</span>
              </li>
            ))}
          </ul>
        )}
        <div className="mt-5 border-t border-text-primary/15 pt-4">
          <p className="text-[28px] leading-9 font-extrabold tracking-[-0.025em] tabular-nums">
            {formatIdr(total, { fallback: "Belum ada" })}
          </p>
          <p className="text-[13px] leading-[18px] text-text-secondary">
            {total === null
              ? "Data penjualan produknya belum ada."
              : "tambahan per bulan kalau semua disetujui dan penjualan tetap"}
          </p>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2.5 md:max-xl:flex xl:mt-5">
        <Button disabled={!canDecide} onClick={onReject}>
          Tolak
        </Button>
        <Button disabled={!canDecide} onClick={onRevise}>
          Ubah harga
        </Button>
        <Button
          variant="primary"
          disabled={!canDecide || chosen.length === 0}
          onClick={onApprove}
          className="min-h-13 max-md:col-span-2 md:max-xl:min-h-11 xl:col-span-2"
        >
          {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
          {chosen.length === 0 ? "Centang harga dulu" : `Setujui ${chosen.length} harga`}
        </Button>
      </div>
    </section>
  );
}

function SidePanel({
  title,
  detail,
  urgent = false,
  children,
}: {
  readonly title: string;
  readonly detail: string;
  /** Latar coral muda hanya untuk panel yang menunggu keputusan pemilik. */
  readonly urgent?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <section
      aria-label={title}
      className={cx(
        "rounded-card p-5 max-xl:order-first sm:p-6",
        urgent ? "bg-action-soft" : "border border-hairline bg-surface-card",
      )}
    >
      <h2 className={PANEL_TITLE_CLASS}>{title}</h2>
      <p className="mt-1 text-sm leading-5 text-text-secondary">{detail}</p>
      {children}
    </section>
  );
}

const FINAL_STATUSES = ["VERIFIED", "FAILED", "STALE", "EXPIRED", "UNVERIFIED"];

/** Harga sedang ditulis dan dibaca ulang. Halaman boleh ditutup karena prosesnya di server. */
export function ProgressPanel({
  executions,
}: {
  readonly executions: readonly ProposalDetailExecutionDto[];
}) {
  const finished = executions.filter((ex) => FINAL_STATUSES.includes(ex.status)).length;
  return (
    <SidePanel
      title={`${finished} dari ${executions.length} harga selesai`}
      detail="Halaman ini berubah sendiri saat ada kabar baru."
    >
      <div aria-hidden="true" className="mt-5 flex gap-1.5">
        {executions.map((ex) => (
          <span
            key={ex.id}
            className={cx(
              "h-3 flex-1 rounded-[4px]",
              ex.status === "VERIFIED"
                ? "bg-chart-good"
                : ["FAILED", "STALE", "EXPIRED"].includes(ex.status)
                  ? "bg-chart-loss"
                  : ["UNKNOWN", "UNVERIFIED"].includes(ex.status)
                    ? "bg-chart-unsure"
                    : ex.status === "EXECUTING"
                      ? "animate-pulse bg-action-bg"
                      : "bg-chart-track",
            )}
          />
        ))}
      </div>
      <p className="mt-5 text-sm leading-5 text-text-secondary">
        Boleh tutup halaman ini. Prosesnya tetap jalan dan hasilnya tersimpan di Riwayat.
      </p>
      <Link href="/beranda" className={buttonClass("secondary", "mt-4 w-full")}>
        Kembali ke Beranda
      </Link>
    </SidePanel>
  );
}

/** Percobaan yang gagal pasti dan masih boleh diulang, satu keputusan per harga. */
export function RetryPanel({
  executions,
  items,
  busy,
  onRetry,
  onAbandon,
}: {
  readonly executions: readonly ProposalDetailExecutionDto[];
  readonly items: readonly ProposalDetailItemDto[];
  readonly busy: boolean;
  readonly onRetry: (execution: ProposalDetailExecutionDto) => void;
  readonly onAbandon: (execution: ProposalDetailExecutionDto) => void;
}) {
  return (
    <SidePanel
      title={`${executions.length} harga perlu Anda putuskan`}
      detail="Coba lagi, atau biarkan harganya seperti sekarang."
      urgent
    >
      <ul className="mt-5 space-y-6">
        {executions.map((ex) => {
          const item = items.find((entry) => entry.listingId === ex.listingId);
          return (
            <li key={ex.id} className="border-t border-text-primary/15 pt-5">
              <div className="flex items-center gap-3.5">
                <ProductImage name={item?.product.name ?? "Produk"} size={44} />
                <div className="min-w-0">
                  <p className="text-[15px] leading-5 font-semibold">
                    {item ? displayName(item.product.name) : "Produk"}
                  </p>
                  {item && (
                    <StoreName
                      provider={item.connection.provider}
                      name={item.connection.displayName}
                      className="mt-1 text-[13px] leading-5 text-text-secondary"
                    />
                  )}
                </div>
              </div>
              <dl className="mt-4 space-y-2 text-sm leading-5">
                <div className="flex justify-between gap-4">
                  <dt className="text-text-secondary">Harga di toko sekarang</dt>
                  <dd className="font-semibold tabular-nums">
                    {formatIdr(ex.observedPrice ?? ex.expectedPrice)}
                  </dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt className="text-text-secondary">Harga yang Anda setujui</dt>
                  <dd className="font-semibold tabular-nums">{formatIdr(ex.targetPrice)}</dd>
                </div>
              </dl>
              <p className="mt-3 text-[13px] leading-[18px] text-text-secondary">
                Percobaan {ex.attempts} dari {ex.maxAttempts} gagal.
              </p>
              <div className="mt-4 grid gap-2.5 md:max-xl:grid-cols-2">
                <Button disabled={busy} onClick={() => onAbandon(ex)}>
                  Akhiri percobaan
                </Button>
                <Button
                  variant="primary"
                  disabled={busy}
                  onClick={() => onRetry(ex)}
                  className="min-h-13 md:max-xl:min-h-11"
                >
                  {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
                  Coba lagi
                </Button>
              </div>
            </li>
          );
        })}
      </ul>
    </SidePanel>
  );
}

/**
 * Semua harga sudah cocok: angka yang terbukti, lalu satu tugas berikutnya. Jumlah produk tanpa
 * modal dibaca terpisah; bila gagal dimuat, ajakannya kembali ke Agent.
 */
function DonePanel({ detail }: { readonly detail: ProposalDetailResponseDto }) {
  const [incomplete, setIncomplete] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    apiGet<SummaryResponseDto>("/api/summary", controller.signal)
      .then((summary) => setIncomplete(summary.incompleteCostCount))
      .catch(() => undefined);
    return () => controller.abort();
  }, []);
  const verified = detail.summary.verifiedMonthlyDelta;

  return (
    <section
      aria-labelledby="done-heading"
      className="rounded-card border border-hairline bg-surface-card p-5 max-xl:order-first sm:p-6"
    >
      <div className="flex items-center gap-4">
        <span
          aria-hidden="true"
          className="inline-flex h-14 w-14 shrink-0 items-center justify-center rounded-full bg-status-ok-bg text-status-ok"
        >
          <Check className="h-7 w-7" />
        </span>
        <div className="min-w-0">
          <h2
            id="done-heading"
            className="text-[28px] leading-9 font-extrabold tracking-[-0.03em] tabular-nums"
          >
            {verified === null ? "Sudah cocok" : formatIdr(verified)}
          </h2>
          <p className="text-sm leading-5 text-text-secondary">
            {verified === null
              ? "Semua harga sudah dibaca ulang dari toko."
              : "perkiraan tambahan per bulan"}
          </p>
        </div>
      </div>
      <Link
        href={`/riwayat?proposalId=${detail.proposal.id}`}
        className={buttonClass("secondary", "mt-5 w-full")}
      >
        Lihat bukti di Riwayat
      </Link>
      <div className="mt-5 border-t border-hairline pt-5">
        <p className="text-base leading-[22px] font-semibold">
          {incomplete > 0
            ? `Berikutnya: isi modal ${incomplete} produk`
            : "Berikutnya: cek harga lain"}
        </p>
        <p className="mt-0.5 text-sm leading-5 text-text-secondary">
          {incomplete > 0
            ? "Tanpa modal, untungnya belum bisa dihitung."
            : "Agent bisa mencari harga yang untungnya masih tipis."}
        </p>
        <Link
          href={incomplete > 0 ? "/produk?costCompleteness=INCOMPLETE" : "/agent"}
          className={buttonClass("primary", "mt-4 min-h-13 w-full")}
        >
          {incomplete > 0 ? "Isi modal" : "Minta usulan baru"}
        </Link>
      </div>
    </section>
  );
}

/** Tidak ada lagi yang perlu diputuskan di usulan ini. */
export function ClosedPanel({
  detail,
  allVerified,
}: {
  readonly detail: ProposalDetailResponseDto;
  readonly allVerified: boolean;
}) {
  if (allVerified) return <DonePanel detail={detail} />;

  const replaced = detail.proposal.status === "SUPERSEDED";
  const uncertain = detail.executions.some((ex) => ex.status === "UNVERIFIED");
  const text = uncertain
    ? {
        title: "Cek dulu harga di toko Anda",
        detail: "CariLaba belum bisa memastikan hasilnya. Buktinya tersimpan di Riwayat.",
      }
    : detail.executions.length > 0
      ? { title: "Usulan ini sudah selesai", detail: "Buktinya tersimpan di Riwayat." }
      : replaced
        ? {
            title: "Lanjutkan di versi baru",
            detail: "Versi ini tidak bisa disetujui lagi. Harga toko tidak berubah.",
          }
        : {
            title: "Harga toko tidak berubah",
            detail: "Anda bisa minta usulan baru kapan saja.",
          };
  return (
    <SidePanel title={text.title} detail={text.detail}>
      <div className="mt-5 grid gap-2.5 md:max-xl:grid-cols-2">
        <Link
          href={`/riwayat?proposalId=${detail.proposal.id}`}
          className={buttonClass("secondary")}
        >
          Lihat bukti di Riwayat
        </Link>
        {uncertain ? null : replaced ? (
          <Link href="/persetujuan" className={buttonClass("primary")}>
            Buka daftar usulan
          </Link>
        ) : (
          <Link href="/agent" className={buttonClass("primary")}>
            Minta usulan baru
          </Link>
        )}
      </div>
    </SidePanel>
  );
}
