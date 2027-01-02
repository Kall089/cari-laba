import type { ProposalDetailItemDto } from "@carilaba/domain";

import { Card, Checkbox, cx, Notice } from "@/components/ui/primitives";
import { MarginBar, PriceChange, ProductImage, StoreName } from "@/components/ui/product-visuals";
import {
  displayName,
  formatIdr,
  formatPercentFromDecimalRate,
  formatStaleReason,
} from "@/lib/ui/format";

/** Kolom tabel tinjauan; tanpa kotak centang bila usulannya tidak bisa diputuskan lagi. */
const REVIEW_COLUMNS = {
  selectable:
    "grid-cols-[1.5rem_3rem_minmax(0,1fr)] @2xl:grid-cols-[1.5rem_3rem_minmax(0,1fr)_6rem_8rem_6.75rem]",
  readOnly: "grid-cols-[3rem_minmax(0,1fr)] @2xl:grid-cols-[3rem_minmax(0,1fr)_6rem_8rem_6.75rem]",
};

/** Tabel harga yang diusulkan. Induknya perlu `@container`. */
export function ReviewTable({
  items,
  selectable,
  disabled,
  selectedIds,
  onToggle,
  onRisk,
}: {
  readonly items: readonly ProposalDetailItemDto[];
  readonly selectable: boolean;
  readonly disabled: boolean;
  readonly selectedIds: readonly string[];
  readonly onToggle: (listingId: string) => void;
  readonly onRisk: (item: ProposalDetailItemDto) => void;
}) {
  const columns = selectable ? REVIEW_COLUMNS.selectable : REVIEW_COLUMNS.readOnly;
  return (
    <div className="mt-4">
      <div
        aria-hidden="true"
        className={cx(
          "hidden gap-x-4 border-b border-hairline pb-2.5 text-[13px] leading-[18px] text-text-secondary @2xl:grid",
          columns,
        )}
      >
        <span className={selectable ? "col-span-3" : "col-span-2"}>Produk</span>
        <span>Harga baru</span>
        <span>Untung</span>
        <span className="text-right">Tambahan/bulan</span>
      </div>
      <ul className="divide-y divide-hairline">
        {items.map((item) => (
          <ReviewRow
            key={item.id}
            item={item}
            columns={columns}
            selectable={selectable}
            disabled={disabled}
            checked={selectedIds.includes(item.listingId)}
            onToggle={() => onToggle(item.listingId)}
            onRisk={() => onRisk(item)}
          />
        ))}
      </ul>
    </div>
  );
}

/**
 * Yang dicentang diberi warna supaya pilihan pemilik terbaca sekilas; kotak centangnya sendiri
 * tetap penanda utamanya.
 */
function ReviewRow({
  item,
  columns,
  selectable,
  disabled,
  checked,
  onToggle,
  onRisk,
}: {
  readonly item: ProposalDetailItemDto;
  readonly columns: string;
  readonly selectable: boolean;
  readonly disabled: boolean;
  readonly checked: boolean;
  readonly onToggle: () => void;
  readonly onRisk: () => void;
}) {
  const name = displayName(item.product.name);
  const store = displayName(item.connection.displayName);
  const blocked = selectable && (!item.canApprove || item.stale);
  const reasons = [...new Set(item.staleReasons.map(formatStaleReason))];
  const Head = selectable ? "label" : "div";
  const indent = selectable ? "@max-2xl:col-start-3" : "@max-2xl:col-start-2";

  return (
    <li className="py-1">
      <div
        className={cx(
          "-mx-3 grid items-center gap-x-4 gap-y-2.5 rounded-control px-3 py-3 transition-colors",
          columns,
          checked && "bg-action-tint",
        )}
      >
        {/* `contents`: seluruh baris bisa ditekan untuk mencentang, kecuali tombol "Cek risiko". */}
        <Head
          className={cx("contents", selectable && !disabled && !blocked && "[&>*]:cursor-pointer")}
        >
          {selectable && (
            <Checkbox
              checked={checked}
              disabled={disabled || blocked}
              onChange={onToggle}
              aria-label={`Setujui ${name} di ${store}`}
            />
          )}
          <ProductImage name={item.product.name} size={48} />
          <span className="min-w-0">
            <span className="block text-[15px] leading-5 font-semibold">{name}</span>
            <StoreName
              provider={item.connection.provider}
              name={item.connection.displayName}
              className="mt-1 text-[13px] leading-5 text-text-secondary"
            />
            {item.costCompleteness === "ESTIMATED" && (
              <span className="mt-0.5 block text-[13px] leading-[18px] text-warn">
                Modalnya masih perkiraan
              </span>
            )}
          </span>
          <PriceChange from={item.expectedPrice} to={item.targetPrice} className={indent} />
          <span className={cx("block", indent)}>
            <span className="mb-2 block text-[13px] leading-[18px] text-text-secondary tabular-nums">
              <span className="@2xl:sr-only">Untung </span>
              {formatPercentFromDecimalRate(item.currentMargin)} jadi{" "}
              <strong className="font-semibold text-text-primary">
                {formatPercentFromDecimalRate(item.targetMargin)}
              </strong>
            </span>
            <MarginBar from={item.currentMargin} margin={item.targetMargin} />
          </span>
        </Head>
        <div
          className={cx(
            "flex items-center justify-between gap-x-4 @2xl:flex-col @2xl:items-end",
            indent,
          )}
        >
          <p className="text-[13px] leading-[18px] text-text-secondary @2xl:text-right">
            {item.monthlyDelta === null ? (
              "Belum ada data penjualan"
            ) : (
              <>
                <strong
                  className={cx(
                    "text-sm leading-5 font-semibold tabular-nums",
                    item.monthlyDelta.startsWith("-") ? "text-danger" : "text-status-ok",
                  )}
                >
                  {formatIdr(item.monthlyDelta, { signed: true })}
                </strong>{" "}
                <span className="@2xl:sr-only">per bulan</span>
              </>
            )}
          </p>
          <button
            type="button"
            onClick={onRisk}
            aria-label={`Cek risiko ${name}, ${store}`}
            className="-my-2 inline-flex min-h-11 shrink-0 items-center rounded-control text-[13px] font-semibold underline underline-offset-4 hover:no-underline"
          >
            Cek risiko
          </button>
        </div>
      </div>

      {blocked && (
        <Notice tone="danger" role="alert" title="Harga ini tidak bisa disetujui" className="mb-3">
          {reasons.length > 0
            ? reasons.join(" ")
            : "Ambil data toko terbaru, lalu minta usulan baru."}
        </Notice>
      )}
    </li>
  );
}

/** Harga yang ikut diusulkan tetapi tidak dicentang: ditampilkan supaya jelas tidak berubah. */
export function UntouchedItems({ items }: { readonly items: readonly ProposalDetailItemDto[] }) {
  return (
    <Card aria-labelledby="untouched-heading">
      <h2 id="untouched-heading" className="text-[15px] leading-5 font-semibold">
        Tidak Anda centang, jadi harganya tetap
      </h2>
      <ul className="mt-3 divide-y divide-hairline">
        {items.map((item) => (
          <li key={item.id} className="flex items-center gap-3.5 py-3 last:pb-0">
            <ProductImage name={item.product.name} size={48} />
            <div className="min-w-0 flex-1">
              <p className="text-[15px] leading-5 font-semibold">
                {displayName(item.product.name)}
              </p>
              <StoreName
                provider={item.connection.provider}
                name={item.connection.displayName}
                className="mt-1 text-[13px] leading-5 text-text-secondary"
              />
            </div>
            <p className="text-right tabular-nums">
              <span className="block text-base leading-[22px] font-bold">
                {formatIdr(item.expectedPrice)}
              </span>
              <span className="text-[13px] leading-[18px] text-text-secondary">
                untung {formatPercentFromDecimalRate(item.currentMargin)}
              </span>
            </p>
          </li>
        ))}
      </ul>
    </Card>
  );
}
