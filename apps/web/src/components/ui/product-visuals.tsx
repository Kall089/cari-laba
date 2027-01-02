import Image from "next/image";
import type { ReactNode } from "react";

import { cx } from "@/components/ui/primitives";
import {
  displayName,
  formatIdr,
  formatPercentFromDecimalRate,
  formatRatePercent,
  marginBarPercent,
  PROFIT_FILL,
  profitLevel,
  storeLetter,
  TARGET_MARGIN_RATE,
} from "@/lib/ui/format";

/** Ilustrasi jenis barang. Bukan foto produk: API katalog belum punya gambar. */
const ILLUSTRATIONS: readonly (readonly [RegExp, string])[] = [
  [/kopi/i, "kopi"],
  [/hoodie|sweater|jaket/i, "hoodie"],
  [/kemeja/i, "kemeja"],
  [/kaos|t-?shirt/i, "kaos"],
  [/tote|tas\b/i, "totebag"],
  [/sambal|saus/i, "sambal"],
  [/madu/i, "madu"],
  [/serum/i, "serum"],
  [/masker/i, "masker"],
  [/syal|selendang/i, "syal"],
];

/** Barang yang jenisnya tidak dikenali dari namanya digambar sebagai kardus polos. */
const illustrationOf = (name: string) =>
  ILLUSTRATIONS.find(([pattern]) => pattern.test(name))?.[1] ?? "barang";

export function ProductImage({
  name,
  size = 48,
  className,
}: {
  readonly name: string;
  readonly size?: number;
  readonly className?: string;
}) {
  return (
    <Image
      src={`/products/${illustrationOf(name)}.svg`}
      alt=""
      width={size}
      height={size}
      loading="eager"
      style={{ borderRadius: size * 0.21 }}
      className={cx("shrink-0 bg-picture", className)}
    />
  );
}

/** Gambar besar di atas lantai berbayang, seperti foto katalog. Dipakai di kartu dan lembar rincian. */
export function ProductStage({
  name,
  className,
  children,
}: {
  readonly name: string;
  readonly className?: string;
  readonly children?: ReactNode;
}) {
  return (
    <div
      className={cx(
        "relative flex items-center justify-center bg-stage [--stage:7.25rem]",
        className,
      )}
    >
      <span
        aria-hidden="true"
        className="absolute top-1/2 h-2 w-[calc(var(--stage)*0.62)] translate-y-[calc(var(--stage)*0.3)] rounded-[50%] bg-black/15 blur-[3px]"
      />
      <ProductImage
        name={name}
        size={144}
        className="relative h-(--stage)! w-(--stage)! bg-transparent! transition-transform duration-200 group-hover:-translate-y-1"
      />
      {children}
    </div>
  );
}

/** Satu barang tampil utuh; lebih dari satu tampil bertumpuk, seperti foto grup di aplikasi chat. */
export function ProductGroup({
  names,
  size = 52,
}: {
  readonly names: readonly string[];
  readonly size?: number;
}) {
  const [first = "", second] = names;
  if (!second) return <ProductImage name={first} size={size} />;
  const small = Math.round(size * 0.7);
  return (
    <span className="relative block shrink-0" style={{ width: size, height: size }}>
      <ProductImage name={first} size={small} className="absolute top-0 left-0" />
      <ProductImage
        name={second}
        size={small}
        className="absolute right-0 bottom-0 ring-2 ring-surface-card"
      />
    </span>
  );
}

const STORE_MARK_SIZE = {
  sm: "h-5 w-5 rounded text-[11px]",
  md: "h-10 w-10 rounded-[10px] text-base",
  lg: "h-12 w-12 rounded-xl text-xl",
};

export function StoreMark({
  provider,
  size = "sm",
}: {
  readonly provider: string;
  readonly size?: keyof typeof STORE_MARK_SIZE;
}) {
  const letter = storeLetter(provider);
  return (
    <span
      aria-hidden="true"
      className={cx(
        "inline-flex shrink-0 items-center justify-center font-bold",
        STORE_MARK_SIZE[size],
        letter === "B" ? "bg-action-bg text-on-action" : "bg-text-primary text-surface-card",
      )}
    >
      {letter}
    </span>
  );
}

/** Penanda huruf dan nama toko, dipakai di mana pun toko disebut. */
export function StoreName({
  provider,
  name,
  className,
}: {
  readonly provider: string;
  readonly name: string;
  readonly className?: string;
}) {
  return (
    <span className={cx("flex items-center gap-1.5", className)}>
      <StoreMark provider={provider} />
      <span className="min-w-0">{displayName(name)}</span>
    </span>
  );
}

/** Harga baru yang menonjol dengan harga lamanya; bentuknya sama di semua daftar perubahan harga. */
export function PriceChange({
  from,
  to,
  className,
}: {
  readonly from: string;
  readonly to: string;
  readonly className?: string;
}) {
  return (
    <span className={cx("block tabular-nums", className)}>
      <span className="sr-only">Harga baru </span>
      <strong className="text-base leading-[22px] font-bold">{formatIdr(to)}</strong>{" "}
      <span className="text-[13px] leading-[18px] whitespace-nowrap text-text-secondary @2xl:block">
        dari {formatIdr(from)}
      </span>
    </span>
  );
}

/**
 * Batang untung, warnanya sama dengan kelompok untung di Beranda. Garis tegak = target 15%.
 * Dengan `from`, bagian abu adalah untung sebelumnya dan sisanya adalah tambahannya.
 */
export function MarginBar({
  margin,
  from,
  tick = true,
  className,
}: {
  readonly margin: string;
  readonly from?: string;
  /** Garis tegak di target. Matikan di tempat yang tidak punya keterangannya. */
  readonly tick?: boolean;
  readonly className?: string;
}) {
  const target = marginBarPercent(TARGET_MARGIN_RATE);
  const value = marginBarPercent(margin);
  return (
    <span
      role="img"
      aria-label={
        from === undefined
          ? `Untung ${formatPercentFromDecimalRate(margin)}, target ${formatRatePercent(TARGET_MARGIN_RATE)}`
          : `Untung berubah dari ${formatPercentFromDecimalRate(from)} jadi ${formatPercentFromDecimalRate(margin)}`
      }
      className={cx("relative block h-3 w-full rounded-[4px] bg-chart-track", className)}
    >
      <span
        className={cx("absolute inset-y-0 left-0 rounded-[4px]", PROFIT_FILL[profitLevel(margin)])}
        style={{ width: `${value}%` }}
      />
      {from !== undefined && (
        <span
          className="absolute inset-y-0 left-0 rounded-l-[4px] border-r-2 border-surface-card bg-chart-cost"
          style={{ width: `${Math.min(marginBarPercent(from), value)}%` }}
        />
      )}
      {tick && (
        <span
          className="absolute -inset-y-1 w-0.5 rounded-full bg-text-primary"
          style={{ left: `${target}%` }}
        />
      )}
    </span>
  );
}

export function TargetLegend({ className }: { readonly className?: string }) {
  return (
    <span className={cx("flex items-center gap-2 text-[13px] text-text-secondary", className)}>
      <span aria-hidden="true" className="h-3 w-0.5 bg-text-primary" />
      Garis tegak = target untung {formatRatePercent(TARGET_MARGIN_RATE)}
    </span>
  );
}
