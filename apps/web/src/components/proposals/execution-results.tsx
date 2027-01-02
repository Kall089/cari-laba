import type {
  ProposalDetailExecutionDto,
  ProposalDetailItemDto,
  ProposalDetailResponseDto,
} from "@carilaba/domain";
import { Check, CircleHelp, Loader2, Minus, X, type LucideIcon } from "lucide-react";
import Link from "next/link";

import { UntouchedItems } from "@/components/proposals/review-items";
import { buttonClass, Card, CardTitle, cx, Notice, StatusText } from "@/components/ui/primitives";
import { PriceChange, ProductImage, StoreName } from "@/components/ui/product-visuals";
import {
  displayName,
  formatIdr,
  formatTimeId,
  getExecutionStatusPresentation,
  relativeBarPercent,
} from "@/lib/ui/format";

type StepState = "done" | "read" | "current" | "todo" | "failed" | "uncertain";

const STEP: Record<StepState, { readonly icon: LucideIcon; readonly dot: string; text: string }> = {
  done: { icon: Check, dot: "bg-status-ok-bg text-status-ok", text: "selesai" },
  // Terbaca, tetapi harganya bukan harga yang disetujui.
  read: { icon: Check, dot: "bg-surface-subtle text-text-secondary", text: "terbaca" },
  current: { icon: Loader2, dot: "bg-info-bg text-info [&>svg]:animate-spin", text: "berjalan" },
  todo: {
    icon: Minus,
    dot: "border border-hairline bg-surface-card text-text-secondary",
    text: "belum",
  },
  failed: { icon: X, dot: "bg-danger-bg text-danger", text: "gagal" },
  uncertain: { icon: CircleHelp, dot: "bg-warn-bg text-warn", text: "belum pasti" },
};

/** Langkah hanya ditandai selesai bila ada bukti di DTO (`verifiedAt`, `observedPrice`, status). */
function buildSteps(ex: ProposalDetailExecutionDto, approvedAt: string | undefined) {
  const written: { state: StepState; note: string } =
    ex.status === "VERIFIED"
      ? { state: "done", note: ex.startedAt ? formatTimeId(ex.startedAt) : "Selesai" }
      : ex.status === "EXECUTING"
        ? { state: "current", note: "Diproses" }
        : ex.status === "QUEUED"
          ? { state: "todo", note: "Menunggu" }
          : ex.status === "UNKNOWN" || ex.status === "UNVERIFIED"
            ? { state: "uncertain", note: "Belum pasti" }
            : ex.status === "FAILED"
              ? { state: "failed", note: "Gagal" }
              : { state: "failed", note: "Tidak ditulis" };
  const readBack: { state: StepState; note: string } =
    ex.status === "UNKNOWN"
      ? { state: "current", note: "Dibaca ulang" }
      : ex.status === "UNVERIFIED"
        ? { state: "uncertain", note: "Belum pasti" }
        : ex.observedPrice
          ? {
              state: ex.status === "VERIFIED" ? "done" : "read",
              note: formatIdr(ex.observedPrice),
            }
          : { state: "todo", note: "Belum" };
  return [
    {
      label: "Disetujui",
      state: "done" as StepState,
      note: approvedAt ? formatTimeId(approvedAt) : "Selesai",
    },
    { label: "Ditulis ke toko", ...written },
    { label: "Dibaca ulang", ...readBack },
  ];
}

/** Tiga langkah sebagai tiga kolom tabel: ikon, lalu waktu atau harga yang terbaca. */
function StepCells({
  execution,
  approvedAt,
}: {
  readonly execution: ProposalDetailExecutionDto;
  readonly approvedAt: string | undefined;
}) {
  return buildSteps(execution, approvedAt).map((step) => {
    const { icon: Icon, dot, text } = STEP[step.state];
    return (
      <p key={step.label} className="text-center @max-2xl:hidden">
        <span className="sr-only">
          {step.label} {text}:{" "}
        </span>
        <span
          aria-hidden="true"
          className={cx("inline-flex h-7 w-7 items-center justify-center rounded-full", dot)}
        >
          <Icon className="h-4 w-4" />
        </span>
        <span
          className={cx(
            "mt-1 block text-[13px] leading-[18px] tabular-nums",
            step.state === "done" || step.state === "current"
              ? "font-medium"
              : step.state === "failed"
                ? "font-medium text-danger"
                : "text-text-secondary",
          )}
        >
          {step.note}
        </span>
      </p>
    );
  });
}

function ExecutionNotice({ ex }: { readonly ex: ProposalDetailExecutionDto }) {
  const current = formatIdr(ex.observedPrice ?? ex.expectedPrice);
  if (ex.status === "FAILED") {
    return (
      <Notice
        tone="danger"
        title={ex.canRetry ? undefined : `Sudah dicoba ${ex.attempts} kali`}
        className="mt-4"
      >
        {ex.canRetry
          ? `Toko menolak perubahan ini, jadi harganya tetap ${current}.`
          : `Harga tetap ${current} dan tidak bisa dicoba lagi. Anda bisa minta usulan baru.`}
      </Notice>
    );
  }
  if (ex.status === "UNKNOWN") {
    return (
      <Notice tone="warn" title="Toko belum menjawab" className="mt-4">
        CariLaba membaca ulang harganya sampai 60 detik. Perubahannya tidak dikirim dua kali.
      </Notice>
    );
  }
  if (ex.status === "UNVERIFIED" || ex.requiresReconciliation) {
    return (
      <Notice
        tone="warn"
        role="alert"
        title="Harga belum bisa dipastikan"
        className="mt-4"
        action={
          <Link href="/toko" className={buttonClass("secondary")}>
            Buka Toko
          </Link>
        }
      >
        Cek harga produk ini di toko Anda. Sampai jelas, usulan baru untuknya ditahan.
      </Notice>
    );
  }
  if (ex.status === "STALE") {
    return (
      <Notice tone="warn" title="Harga di toko sudah berbeda" className="mt-4">
        {ex.observedPrice && ex.observedPrice !== ex.expectedPrice
          ? `Sekarang ${formatIdr(ex.observedPrice)}, bukan ${formatIdr(ex.expectedPrice)}. `
          : ""}
        Perubahannya dihentikan. Ambil data toko terbaru, lalu minta usulan baru.
      </Notice>
    );
  }
  if (ex.status === "EXPIRED") {
    return (
      <Notice tone="neutral" title="Lewat batas waktu" className="mt-4">
        Perubahannya tidak dikirim, jadi harga toko tetap.
      </Notice>
    );
  }
  return null;
}

const RESULT_COLUMNS =
  "grid-cols-[3rem_minmax(0,1fr)] @2xl:grid-cols-[3rem_minmax(0,1fr)_6rem_4.5rem_6.25rem_5.5rem]";

export function ExecutionResults({ detail }: { readonly detail: ProposalDetailResponseDto }) {
  const itemOf = (listingId: string) => detail.items.find((item) => item.listingId === listingId);
  const untouched = detail.items.filter(
    (item) => !detail.executions.some((ex) => ex.listingId === item.listingId),
  );
  const verified = detail.executions
    .filter((ex) => ex.status === "VERIFIED")
    .flatMap((ex) => itemOf(ex.listingId) ?? []);

  return (
    <div className="min-w-0 space-y-6 xl:space-y-7">
      <Card aria-labelledby="results-heading" className="@container">
        <CardTitle id="results-heading">Hasil per harga</CardTitle>
        <p className="mt-1 text-sm leading-5 text-text-secondary">
          {verified.length === detail.executions.length
            ? "Harga di toko cocok dengan yang Anda setujui."
            : "Tiap harga ditulis ke toko, lalu dibaca ulang."}
        </p>
        <div
          aria-hidden="true"
          className={cx(
            "mt-4 hidden gap-x-3.5 border-b border-hairline pb-2.5 text-[13px] leading-[18px] text-text-secondary @2xl:grid",
            RESULT_COLUMNS,
          )}
        >
          <span className="col-span-2">Produk</span>
          <span>Harga baru</span>
          <span className="text-center">Disetujui</span>
          <span className="text-center">Ditulis ke toko</span>
          <span className="text-center">Dibaca ulang</span>
        </div>
        <ul aria-live="polite" className="divide-y divide-hairline @max-2xl:mt-2">
          {detail.executions.map((ex) => {
            const item = itemOf(ex.listingId);
            return (
              <li key={ex.id} className="py-4 last:pb-0">
                <div className={cx("grid items-center gap-x-3.5 gap-y-1.5", RESULT_COLUMNS)}>
                  <ProductImage
                    name={item?.product.name ?? "Produk"}
                    size={48}
                    className="@max-2xl:row-span-3 @max-2xl:self-start"
                  />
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
                  <PriceChange
                    from={ex.expectedPrice}
                    to={ex.targetPrice}
                    className="@max-2xl:col-start-2"
                  />
                  <StatusText
                    value={getExecutionStatusPresentation(ex.status)}
                    className="col-start-2 @2xl:hidden"
                  />
                  <StepCells execution={ex} approvedAt={detail.approval?.approvedAt} />
                </div>
                <ExecutionNotice ex={ex} />
              </li>
            );
          })}
        </ul>
      </Card>

      {verified.length > 0 && <ProfitGain items={verified} />}
      {untouched.length > 0 && <UntouchedItems items={untouched} />}
    </div>
  );
}

/** Untung tiap barang sebelum dan sesudah, dua batang per barang, dari angka backend. */
function ProfitGain({ items }: { readonly items: readonly ProposalDetailItemDto[] }) {
  const max = Math.max(...items.map((item) => Number(item.targetContribution)), 0);
  const allUp = items.every(
    (item) => Number(item.targetContribution) > Number(item.currentContribution),
  );
  return (
    <Card aria-labelledby="gain-heading" className="@container">
      <CardTitle id="gain-heading">Untung per barang{allUp && " naik"}</CardTitle>
      <ul className="mt-5 space-y-6">
        {items.map((item) => (
          <li
            key={item.id}
            className="grid items-center gap-x-6 gap-y-3 @xl:grid-cols-[17rem_minmax(0,1fr)]"
          >
            <div className="flex min-w-0 items-center gap-3.5">
              <ProductImage name={item.product.name} size={48} />
              <div className="min-w-0">
                <p className="text-[15px] leading-5 font-semibold">
                  {displayName(item.product.name)}
                </p>
                <StoreName
                  provider={item.connection.provider}
                  name={item.connection.displayName}
                  className="mt-1 text-[13px] leading-5 text-text-secondary"
                />
              </div>
            </div>
            <ul className="space-y-2 text-sm leading-5">
              {[
                { label: "Sebelum", value: item.currentContribution, bar: "bg-chart-cost" },
                { label: "Sekarang", value: item.targetContribution, bar: "bg-chart-good" },
              ].map((row, index) => (
                <li key={row.label} className="flex items-center gap-3">
                  {/* 9.5rem disisakan untuk tulisan di ujung batang yang paling panjang. */}
                  <span
                    aria-hidden="true"
                    className={cx("h-5 min-w-1 shrink-0 rounded-[4px]", row.bar)}
                    style={{
                      width: `calc((100% - 9.5rem) * ${relativeBarPercent(row.value, max) / 100})`,
                    }}
                  />
                  <span className={cx(index === 0 && "text-text-secondary")}>
                    {row.label}{" "}
                    <span className={cx("tabular-nums", index === 1 && "font-bold")}>
                      {formatIdr(row.value)}
                    </span>
                  </span>
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
    </Card>
  );
}
