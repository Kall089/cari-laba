import type { NestedListingDto, ProductCatalogItemDto } from "@carilaba/domain";

import { Button, cx, StatusText } from "@/components/ui/primitives";
import { MarginBar, ProductStage, StoreMark } from "@/components/ui/product-visuals";
import { hasUsableCost, readProfit } from "@/lib/ui/catalog";
import {
  displayName,
  formatIdr,
  formatPercentFromDecimalRate,
  formatProviderLabel,
  type StatusPresentation,
} from "@/lib/ui/format";

/** Kolomnya mengikuti lebar isi halaman, jadi ikut melebar saat sidebar dikecilkan. */
export const PRODUCT_GRID_CLASS =
  "grid gap-3 @xs:grid-cols-2 @2xl:grid-cols-3 @2xl:gap-5 @5xl:grid-cols-4 @7xl:grid-cols-5";

const SHOWN_PRICES = 2;

/** Hanya barang yang perlu dilihat yang diberi tanda; yang untungnya cukup dibiarkan tenang. */
function flagOf(product: ProductCatalogItemDto): StatusPresentation | null {
  if (!hasUsableCost(product)) return { tone: "warn", label: "Belum ada modal" };
  const levels = product.listings.map((listing) => readProfit(listing)?.level);
  if (levels.includes("loss")) return { tone: "danger", icon: "warning", label: "Rugi" };
  return levels.includes("below") ? { tone: "warn", label: "Untung tipis" } : null;
}

export function ProductCard({
  product,
  onOpen,
  onFillCost,
}: {
  readonly product: ProductCatalogItemDto;
  readonly onOpen: () => void;
  readonly onFillCost: () => void;
}) {
  const hasCost = hasUsableCost(product);
  const flag = flagOf(product);
  const name = displayName(product.name);
  const listings = product.listings.slice(0, SHOWN_PRICES);
  const hidden = product.listings.length - listings.length;

  return (
    <li className="group relative flex flex-col overflow-hidden rounded-card border border-hairline bg-surface-card transition-colors hover:border-border-control">
      <ProductStage name={product.name} className="h-36 @max-2xl:[--stage:6rem] @2xl:h-44">
        {flag && (
          <StatusText
            value={flag}
            className="absolute top-2.5 left-2.5 rounded-control bg-surface-card px-2 py-1 font-semibold! @2xl:top-3 @2xl:left-3"
          />
        )}
      </ProductStage>
      <div className="flex flex-1 flex-col p-3.5 @2xl:p-4">
        <h3 className="text-[15px] leading-5 font-semibold text-pretty">
          {/* Seluruh kartu bisa ditekan lewat ::after; tombol "Isi modal" tetap di atasnya. */}
          <button
            type="button"
            onClick={onOpen}
            className="text-left outline-none after:absolute after:inset-0 after:rounded-card focus-visible:after:outline-3 focus-visible:after:-outline-offset-3 focus-visible:after:outline-focus-ring"
          >
            {name}
          </button>
        </h3>

        {listings.length === 0 ? (
          <p className="mt-2 text-[13px] leading-[18px] text-text-secondary">Belum ada di toko</p>
        ) : (
          <ul className="mt-2 space-y-3">
            {listings.map((listing) => (
              <PriceLine
                key={listing.id}
                listing={listing}
                hasCost={hasCost}
                compact={listings.length > 1}
              />
            ))}
          </ul>
        )}
        {hidden > 0 && (
          <p className="mt-3 text-[13px] leading-[18px] text-text-secondary">
            {hidden}
            {product.hasMoreListings && "+"} harga lain
          </p>
        )}
        {product.cost?.completeness === "ESTIMATED" && (
          <p className="mt-3 text-[13px] leading-[18px] text-warn">Modalnya masih perkiraan</p>
        )}
        {!hasCost && (
          <div className="mt-auto pt-3.5">
            <Button
              aria-label={`Isi modal ${name}`}
              onClick={onFillCost}
              className="relative z-10 w-full"
            >
              Isi modal
            </Button>
          </div>
        )}
      </div>
    </li>
  );
}

/**
 * Harga di satu toko, lalu untungnya dalam rupiah, persen, dan batang. Barang dengan dua harga memakai
 * bentuk ringkas supaya kartunya tidak jauh lebih tinggi dari kartu di sebelahnya.
 */
function PriceLine({
  listing,
  hasCost,
  compact,
}: {
  readonly listing: NestedListingDto;
  readonly hasCost: boolean;
  readonly compact: boolean;
}) {
  const profit = readProfit(listing);
  const loss = profit?.level === "loss";
  return (
    <li className="tabular-nums">
      <p className="flex items-center gap-2 text-[17px] leading-6 font-bold tracking-[-0.01em]">
        <StoreMark provider={listing.provider} />
        <span className="sr-only">{formatProviderLabel(listing.provider)}</span>
        {listing.price === null ? (
          <span className="text-[13px] font-medium tracking-normal text-text-secondary">
            Belum ada harga
          </span>
        ) : (
          formatIdr(listing.price)
        )}
      </p>
      {profit ? (
        <div
          className={cx(
            "flex items-center justify-between gap-x-2.5 text-[13px] leading-[18px]",
            compact ? "mt-1" : "mt-1.5 flex-wrap gap-y-2",
          )}
        >
          <span className={cx(compact && "sr-only", loss ? "text-danger" : "text-text-secondary")}>
            {loss ? "Rugi" : "Untung"}
            <span className="@max-md:sr-only"> {formatIdr(profit.amount?.replace("-", ""))}</span>
          </span>
          <span className={cx("font-bold", compact && "order-last", loss && "text-danger")}>
            {formatPercentFromDecimalRate(profit.margin)}
          </span>
          <MarginBar
            margin={profit.margin}
            tick={false}
            className={cx("h-2!", compact && "w-auto! flex-1")}
          />
        </div>
      ) : (
        hasCost &&
        listing.price !== null && (
          <p className="mt-1.5 text-[13px] leading-[18px] text-text-secondary">
            Belum bisa dihitung
          </p>
        )
      )}
    </li>
  );
}

export function ProductCardSkeletons() {
  return (
    <div aria-busy="true">
      <span className="sr-only">Memuat daftar produk...</span>
      <div aria-hidden="true" className={PRODUCT_GRID_CLASS}>
        {Array.from({ length: 8 }, (_, index) => (
          <div
            key={index}
            className="animate-pulse overflow-hidden rounded-card border border-hairline bg-surface-card"
          >
            <div className="h-36 bg-stage @2xl:h-44" />
            <div className="space-y-3 p-4">
              <div className="h-4 w-4/5 rounded bg-hairline" />
              <div className="h-5 w-3/5 rounded bg-hairline" />
              <div className="h-2 rounded bg-hairline" />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
