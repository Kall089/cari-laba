"use client";

import type { NestedListingDto, ProductCatalogItemDto } from "@carilaba/domain";
import Link from "next/link";
import { useState, type ReactNode } from "react";

import { COST_FIELDS } from "@/components/products/cost-fields";
import {
  Button,
  buttonClass,
  cx,
  Notice,
  Segmented,
  Select,
  Sheet,
  StatusText,
} from "@/components/ui/primitives";
import { ProductStage, StoreName } from "@/components/ui/product-visuals";
import { hasUsableCost, readProfit, type ListingProfit } from "@/lib/ui/catalog";
import {
  displayName,
  formatDayId,
  formatDayTimeId,
  formatExclusionReason,
  formatIdr,
  formatPercentFromDecimalRate,
  formatProviderLabel,
  formatRatePercent,
  formatStockSnapshot,
  lowerFirst,
  PROFIT_FILL,
  TARGET_MARGIN_RATE,
  type ProfitLevel,
  type StatusPresentation,
} from "@/lib/ui/format";

const target = formatRatePercent(TARGET_MARGIN_RATE);

const storeLabel = (listing: NestedListingDto) =>
  [displayName(formatProviderLabel(listing.provider)), listing.variantLabel]
    .filter(Boolean)
    .join(", ");

const subtitleOf = ({ sku, category, unit }: ProductCatalogItemDto) =>
  [sku, category].filter(Boolean).join(", ") || `Dijual per ${unit}`;

/** Satu barang: untungnya dulu, lalu harganya habis ke mana saja. */
export function ProductDetail({
  product,
  onClose,
  onEditCost,
}: {
  readonly product: ProductCatalogItemDto;
  readonly onClose: () => void;
  readonly onEditCost: () => void;
}) {
  const [listingId, setListingId] = useState(product.listings[0]?.id);
  const listing = product.listings.find((entry) => entry.id === listingId) ?? product.listings[0];
  const profit = readProfit(listing);
  const exclusion = formatExclusionReason(listing?.profitability?.exclusionReason);
  const hasCost = hasUsableCost(product);
  const underTarget = product.listings.some((entry) => {
    const level = readProfit(entry)?.level;
    return level !== undefined && level !== "reached";
  });

  return (
    <Sheet
      cover={<ProductStage name={product.name} className="h-40 [--stage:8.5rem] sm:h-50" />}
      title={displayName(product.name)}
      description={subtitleOf(product)}
      closeLabel="Tutup rincian produk"
      onClose={onClose}
      footer={
        <>
          <Button variant={hasCost ? "secondary" : "primary"} onClick={onEditCost}>
            {hasCost ? "Ubah modal" : "Isi modal"}
          </Button>
          {hasCost && underTarget && (
            <Link
              href={`/agent?${new URLSearchParams({
                workflow: "margin_review",
                productId: product.id,
                productName: displayName(product.name),
              })}`}
              className={buttonClass("primary")}
            >
              Minta usulan harga
            </Link>
          )}
        </>
      }
    >
      {product.listings.length === 2 && listing ? (
        <Segmented
          label="Toko"
          options={product.listings.map((entry) => ({
            value: entry.id,
            label: storeLabel(entry),
          }))}
          value={listing.id}
          onChange={setListingId}
        />
      ) : (
        product.listings.length > 2 && (
          <Select
            label={product.hasMoreListings ? "Toko (10 harga pertama)" : "Toko"}
            value={listing?.id}
            onChange={(event) => setListingId(event.target.value)}
          >
            {product.listings.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {storeLabel(entry)}
              </option>
            ))}
          </Select>
        )
      )}
      {product.listings.length === 0 && (
        <Notice tone="neutral" title="Belum dijual di toko mana pun">
          Ambil data terbaru di halaman Toko supaya harganya muncul di sini.
        </Notice>
      )}
      {listing?.requiresReconciliation && (
        <Notice tone="warn" title="Harga belum bisa dipastikan">
          Cek langsung di toko sebelum mengubahnya lagi.
        </Notice>
      )}
      {profit ? (
        <ProfitSummary profit={profit} />
      ) : (
        exclusion && <Notice tone="warn">{exclusion}</Notice>
      )}
      <Receipt product={product} listing={listing} profit={profit} />
      <Facts product={product} listing={listing} breakEven={profit?.breakEven ?? null} />
    </Sheet>
  );
}

function verdict({ level, margin }: ListingProfit): StatusPresentation {
  const percent = formatPercentFromDecimalRate(margin);
  if (level === "loss") return { tone: "danger", label: `${percent}, harganya di bawah modal` };
  return level === "reached"
    ? { tone: "ok", label: `Sudah sampai target ${target}` }
    : { tone: "warn", label: `Belum sampai target ${target}` };
}

function ProfitSummary({ profit }: { readonly profit: ListingProfit }) {
  const loss = profit.level === "loss";
  return (
    <section aria-labelledby="profit-amount" className="flex items-center justify-between gap-5">
      <div className="min-w-0">
        <h3 id="profit-amount" className="text-sm leading-5 text-text-secondary">
          {loss ? "Rugi tiap barang terjual" : "Untung tiap barang terjual"}
        </h3>
        <p
          className={cx(
            "mt-0.5 text-[32px] leading-10 font-extrabold tracking-[-0.035em] tabular-nums",
            loss && "text-danger",
          )}
        >
          {formatIdr(profit.amount?.replace("-", ""), { fallback: "Belum ada" })}
        </p>
        <StatusText value={verdict(profit)} className="mt-1 text-sm!" />
      </div>
      {!loss && <PriceDonut profit={profit} />}
    </section>
  );
}

const DONUT_STROKE: Record<Exclude<ProfitLevel, "loss">, string> = {
  below: "stroke-chart-thin",
  reached: "stroke-chart-good",
};

/**
 * Satu harga yang terbagi jadi modal, potongan toko, dan untung. Panjang untung dan potongan memakai
 * persen dari backend dan sisanya modal, jadi tidak ada rupiah yang dihitung di sini.
 */
function PriceDonut({ profit }: { readonly profit: ListingProfit }) {
  if (profit.level === "loss") return null;
  const gain = Number(profit.margin) * 100;
  const fee = Number(profit.feeRate ?? 0) * 100;
  const parts = [
    { key: "gain", length: gain, start: 0, stroke: DONUT_STROKE[profit.level] },
    { key: "fee", length: fee, start: gain, stroke: "stroke-chart-fee" },
    { key: "cost", length: 100 - gain - fee, start: gain + fee, stroke: "stroke-chart-cost" },
  ];
  return (
    <div className="relative h-32 w-32 shrink-0">
      <svg viewBox="0 0 128 128" aria-hidden="true" className="h-full w-full -rotate-90">
        {parts.map(
          ({ key, length, start, stroke }) =>
            length > 0 && (
              <circle
                key={key}
                cx="64"
                cy="64"
                r="54"
                pathLength="100"
                strokeWidth="18"
                strokeDasharray={`${Math.max(length - 0.8, 0.6)} 100`}
                strokeDashoffset={-start}
                className={cx("fill-none", stroke)}
              />
            ),
        )}
      </svg>
      <p className="absolute inset-0 flex flex-col items-center justify-center">
        <span className="text-xl leading-6 font-extrabold tracking-[-0.02em] tabular-nums">
          {formatPercentFromDecimalRate(profit.margin)}
        </span>
        <span className="text-[13px] leading-[18px] text-text-secondary">untung</span>
      </p>
    </div>
  );
}

const namesOf = (fields: readonly { readonly label: string }[]) =>
  fields.map(({ label }) => lowerFirst(label)).join(", ");

function Receipt({
  product: { cost },
  listing,
  profit,
}: {
  readonly product: ProductCatalogItemDto;
  readonly listing: NestedListingDto | undefined;
  readonly profit: ListingProfit | null;
}) {
  const sources = (cost?.source ?? {}) as Record<string, unknown>;
  const filled = COST_FIELDS.filter(({ key }) => cost?.[key] && cost[key] !== "0");
  const zero = COST_FIELDS.filter(({ key }) => cost?.[key] === "0");
  const empty = COST_FIELDS.filter(({ key }) => key !== "cogs" && !cost?.[key]);
  const notes = [
    zero.length > 0 && `Diisi Rp0: ${namesOf(zero)}.`,
    filled.length > 0 &&
      empty.length > 0 &&
      `Belum diisi dan belum ikut dihitung: ${namesOf(empty)}.`,
  ].filter(Boolean);
  return (
    <section aria-label="Harga dan modal">
      <dl className="divide-y divide-hairline border-y border-hairline text-[15px] leading-5">
        {listing && (
          <ReceiptRow
            strong
            label={
              <StoreName provider={listing.provider} name={`Harga di ${storeLabel(listing)}`} />
            }
          >
            {formatIdr(listing.price, { fallback: "Belum ada" })}
          </ReceiptRow>
        )}
        {!cost?.cogs && (
          <ReceiptRow swatch="bg-chart-cost" label="Harga modal">
            <span className="font-medium text-warn">Belum diisi</span>
          </ReceiptRow>
        )}
        {filled.map((field) => (
          <ReceiptRow
            key={field.key}
            swatch="bg-chart-cost"
            label={
              <>
                {field.label}
                {sources[field.key] === "ESTIMATE" && (
                  <span className="text-[13px] text-warn"> perkiraan</span>
                )}
              </>
            }
          >
            {formatIdr(cost?.[field.key])}
          </ReceiptRow>
        ))}
        {profit?.feeRate && (
          <ReceiptRow swatch="bg-chart-fee" label="Potongan toko">
            {formatRatePercent(profit.feeRate)} dari harga
          </ReceiptRow>
        )}
        {profit && (
          <ReceiptRow
            strong
            swatch={PROFIT_FILL[profit.level]}
            label={profit.level === "loss" ? "Rugi" : "Untung"}
          >
            {formatIdr(profit.amount?.replace("-", ""), { fallback: "Belum ada" })}
          </ReceiptRow>
        )}
      </dl>
      {notes.length > 0 && (
        <p className="mt-2.5 text-[13px] leading-[18px] text-text-secondary">{notes.join(" ")}</p>
      )}
    </section>
  );
}

function ReceiptRow({
  label,
  swatch,
  strong = false,
  children,
}: {
  readonly label: ReactNode;
  /** Warna bagiannya di lingkaran atas. */
  readonly swatch?: string;
  readonly strong?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <div className={cx("flex items-center justify-between gap-5 py-3", strong && "font-bold")}>
      <dt className="flex min-w-0 items-center gap-2.5">
        {swatch && (
          <span aria-hidden="true" className={cx("mx-1 h-3 w-3 shrink-0 rounded-[4px]", swatch)} />
        )}
        <span className="min-w-0">{label}</span>
      </dt>
      <dd className="shrink-0 text-right tabular-nums">{children}</dd>
    </div>
  );
}

function Facts({
  product: { cost },
  listing,
  breakEven,
}: {
  readonly product: ProductCatalogItemDto;
  readonly listing: NestedListingDto | undefined;
  readonly breakEven: string | null;
}) {
  const facts = [
    breakEven && {
      label: "Harga impas",
      value: formatIdr(breakEven),
      note: "di bawah ini Anda rugi",
    },
    listing && {
      label: "Stok di toko",
      value: formatStockSnapshot(listing.stockSnapshot) ?? "Belum ada",
      note: `dibaca ${lowerFirst(formatDayTimeId(listing.observedAt, "belum pernah"))}`,
    },
    cost &&
      cost.completeness !== "INCOMPLETE" && {
        label: "Modal diisi",
        value: formatDayId(cost.createdAt),
        note: `versi ${cost.version}`,
      },
  ].filter((fact) => Boolean(fact)) as { label: string; value: string; note: string }[];
  if (facts.length === 0) return null;
  return (
    <dl className="space-y-2.5">
      {facts.map(({ label, value, note }) => (
        <div key={label} className="flex items-baseline justify-between gap-5 text-sm leading-5">
          <dt className="text-text-secondary">{label}</dt>
          <dd className="text-right">
            <span className="font-semibold tabular-nums">{value}</span>
            <span className="text-text-secondary">, {note}</span>
          </dd>
        </div>
      ))}
    </dl>
  );
}
