import { StatusText } from "@/components/ui/primitives";
import { MarginBar, ProductImage, StoreMark, StoreName } from "@/components/ui/product-visuals";
import {
  displayName,
  formatIdr,
  formatPercentFromDecimalRate,
  formatProviderLabel,
  type StatusPresentation,
} from "@/lib/ui/format";

/** Satu harga dengan untungnya sebagai batang besar. Induknya perlu `@container`. */
export function MarginRow({
  name,
  provider,
  price,
  margin,
  estimated,
}: {
  readonly name: string;
  readonly provider: string;
  readonly price: string;
  readonly margin: string;
  readonly estimated: boolean;
}) {
  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 py-3 @xl:grid-cols-[minmax(0,1fr)_11.5rem_3.75rem] @xl:gap-x-5">
      <div className="flex min-w-0 items-center gap-3.5 @max-xl:col-span-2">
        <ProductImage name={name} size={48} />
        <div className="min-w-0">
          <p className="text-[15px] leading-5 font-semibold">{displayName(name)}</p>
          <p className="mt-1 flex items-center gap-1.5 text-[13px] leading-5 text-text-secondary tabular-nums">
            {provider && <StoreMark provider={provider} />}
            <span>
              {provider && <span className="sr-only">{formatProviderLabel(provider)}, </span>}
              {formatIdr(price)}
              {estimated && ", modal perkiraan"}
            </span>
          </p>
        </div>
      </div>
      <MarginBar margin={margin} className="h-3.5" />
      <p className="text-right text-xl leading-[26px] font-bold tabular-nums">
        {formatPercentFromDecimalRate(margin)}
      </p>
    </li>
  );
}

const CHANGE_COLUMNS =
  "@md:grid-cols-[3rem_minmax(0,1fr)_6rem_7.5rem] @2xl:gap-x-6 @2xl:grid-cols-[3rem_minmax(0,1fr)_7rem_10rem] @4xl:grid-cols-[3rem_minmax(0,1fr)_9rem_18rem]";

export interface PriceChangeItem {
  readonly listingId: string;
  readonly name: string;
  readonly provider: string;
  readonly store: string;
  readonly price: string;
  readonly margin: string;
  /** `null` bila harganya sudah mencapai target. */
  readonly newPrice: string | null;
  readonly newMargin: string | null;
  readonly estimated?: boolean;
  /** Hasil di toko, bila harganya sudah pernah dikirim. */
  readonly status?: StatusPresentation;
}

/** Harga baru dan untungnya, dengan nilai lama di bawahnya. Induknya perlu `@container`. */
export function PriceChangeList({
  items,
  priceLabel = "Harga baru",
}: {
  readonly items: readonly PriceChangeItem[];
  /** "Harga usulan" untuk usulan yang tidak pernah dijalankan. */
  readonly priceLabel?: string;
}) {
  return (
    <div>
      <div
        aria-hidden="true"
        className={`hidden gap-x-3.5 pb-1 text-[13px] leading-[18px] text-text-secondary @md:grid ${CHANGE_COLUMNS}`}
      >
        <span className="col-span-2">Produk</span>
        <span>{priceLabel}</span>
        <span>Untung</span>
      </div>
      <ul className="divide-y divide-hairline">
        {items.map((item) => (
          <li
            key={item.listingId}
            className={`relative grid grid-cols-[3rem_minmax(0,1fr)] gap-x-3.5 gap-y-2.5 py-3 @md:items-center ${CHANGE_COLUMNS}`}
          >
            <ProductImage name={item.name} size={48} />
            <div className="min-w-0">
              <p className="text-[15px] leading-5 font-semibold text-pretty">
                {displayName(item.name)}
              </p>
              <StoreName
                provider={item.provider}
                name={item.store}
                className="mt-1 text-[13px] leading-5 text-text-secondary"
              />
              {item.estimated && (
                <p className="text-[13px] leading-[18px] text-warn">Modalnya masih perkiraan</p>
              )}
              {item.status && <StatusText value={item.status} className="mt-1" />}
            </div>
            <div className="contents @max-md:col-span-2 @max-md:grid @max-md:grid-cols-2 @max-md:items-start @max-md:gap-x-4">
              <p className="tabular-nums">
                <span className="sr-only">{priceLabel} </span>
                <strong className="block text-base leading-[22px] font-bold">
                  {formatIdr(item.newPrice ?? item.price)}
                </strong>
                <span className="block text-[13px] leading-[18px] text-text-secondary">
                  {item.newPrice ? `dari ${formatIdr(item.price)}` : "tetap"}
                </span>
              </p>
              <div>
                <p className="mb-1.5 flex flex-wrap items-baseline gap-x-1.5 tabular-nums">
                  <span className="sr-only">Untung </span>
                  <strong className="text-base leading-[22px] font-bold">
                    {formatPercentFromDecimalRate(item.newMargin ?? item.margin)}
                  </strong>
                  {item.newMargin && (
                    <span className="text-[13px] leading-[18px] text-text-secondary">
                      dari {formatPercentFromDecimalRate(item.margin)}
                    </span>
                  )}
                </p>
                <MarginBar
                  margin={item.newMargin ?? item.margin}
                  {...(item.newMargin ? { from: item.margin } : {})}
                />
              </div>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
