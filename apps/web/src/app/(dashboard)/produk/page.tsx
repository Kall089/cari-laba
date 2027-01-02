"use client";

import type {
  ConnectionDto,
  ListConnectionsResponseDto,
  ProductCatalogItemDto,
  SummaryResponseDto,
} from "@carilaba/domain";
import { CircleCheck, Package, Search, SlidersHorizontal, X } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";

import { CostEditor } from "@/components/products/cost-editor";
import {
  PRODUCT_GRID_CLASS,
  ProductCard,
  ProductCardSkeletons,
} from "@/components/products/product-card";
import { ProductDetail } from "@/components/products/product-detail";
import { Banner, FilterTabs } from "@/components/ui/blocks";
import {
  Button,
  buttonClass,
  Card,
  cx,
  Dialog,
  DialogBody,
  DialogFooter,
  EmptyState,
  FIELD_CLASS,
  LoadError,
  PageHeader,
  Pagination,
  Select,
  SkeletonRows,
  Toast,
  type ToastMessage,
} from "@/components/ui/primitives";
import { apiGet } from "@/lib/ui/api-client";
import { fetchCatalogPart, hasUsableCost, readProfit, type CatalogPart } from "@/lib/ui/catalog";
import {
  displayName,
  formatCount,
  formatRatePercent,
  TARGET_MARGIN_RATE,
  type ProfitLevel,
} from "@/lib/ui/format";
import { useRefreshOnReturn } from "@/lib/ui/use-refresh-on-return";

const PAGE_SIZE = 12;
/** Jumlah di tiap kelompok dihitung dari sampai 1.000 produk, 100 per permintaan. */
const CATALOG_PAGES = 10;
const target = formatRatePercent(TARGET_MARGIN_RATE);

const hasLevel = (product: ProductCatalogItemDto, level: ProfitLevel) =>
  product.listings.some((listing) => readProfit(listing)?.level === level);

type Group = "ALL" | "THIN" | "LOSS" | "NO_COST" | "ESTIMATED";

const GROUPS: readonly {
  readonly value: Group;
  readonly label: string;
  /** Hanya tampil bila ada isinya. */
  readonly rare?: boolean;
  readonly has: (product: ProductCatalogItemDto) => boolean;
}[] = [
  { value: "ALL", label: "Semua", has: () => true },
  { value: "THIN", label: "Untung tipis", has: (product) => hasLevel(product, "below") },
  { value: "LOSS", label: "Rugi", rare: true, has: (product) => hasLevel(product, "loss") },
  { value: "NO_COST", label: "Belum ada modal", has: (product) => !hasUsableCost(product) },
  {
    value: "ESTIMATED",
    label: "Modal perkiraan",
    rare: true,
    has: ({ cost }) => cost?.completeness === "ESTIMATED",
  },
];

const GROUP_OF_COST: Readonly<Record<string, Group>> = {
  INCOMPLETE: "NO_COST",
  ESTIMATED: "ESTIMATED",
};

/** Hanya untuk urutan; marginnya sudah dihitung backend. */
const lowestMargin = (product: ProductCatalogItemDto) =>
  Math.min(...product.listings.map((listing) => Number(readProfit(listing)?.margin ?? Infinity)));

const byName = (a: ProductCatalogItemDto, b: ProductCatalogItemDto) =>
  displayName(a.name).localeCompare(displayName(b.name), "id", { numeric: true });

function ProdukPageContent() {
  const searchParams = useSearchParams();

  const [query, setQuery] = useState(searchParams.get("q") ?? "");
  const [category, setCategory] = useState("");
  const [connectionId, setConnectionId] = useState("");
  const [group, setGroup] = useState<Group>(
    GROUP_OF_COST[searchParams.get("costCompleteness") ?? ""] ?? "ALL",
  );
  const [position, setPosition] = useState({ key: "", page: 1 });

  const [result, setResult] = useState<CatalogPart | null>(null);
  /** Katalog tanpa saringan, untuk pilihan kategori dan tombol di spanduk. */
  const [whole, setWhole] = useState<readonly ProductCatalogItemDto[]>([]);
  const [connections, setConnections] = useState<readonly ConnectionDto[]>([]);
  const [incompleteCount, setIncompleteCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const [openId, setOpenId] = useState(searchParams.get("productId"));
  const [editing, setEditing] = useState<ProductCatalogItemDto | null>(null);
  const [filterOpen, setFilterOpen] = useState(false);
  const listRef = useRef<HTMLElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const term = query.trim();
  const load = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      const filters = {
        ...(term && { q: term }),
        ...(category && { category }),
        ...(connectionId && { connectionId }),
      };
      try {
        const [catalog, summary] = await Promise.all([
          fetchCatalogPart(signal, CATALOG_PAGES, filters),
          apiGet<SummaryResponseDto>("/api/summary", signal),
        ]);
        setResult(catalog);
        if (Object.keys(filters).length === 0) setWhole(catalog.items);
        setIncompleteCount(summary.incompleteCostCount);
        setErrorMsg(null);
      } catch (err) {
        if (signal?.aborted) return;
        setErrorMsg(err instanceof Error ? err.message : "Periksa internet Anda.");
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [term, category, connectionId],
  );

  // Jeda singkat agar pencarian tidak memanggil API di setiap ketukan.
  useEffect(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => void load(controller.signal), 200);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [load]);

  useRefreshOnReturn(() => void load());

  // Hanya untuk saringan; bila gagal, daftar produk tetap bisa dipakai.
  useEffect(() => {
    const controller = new AbortController();
    apiGet<ListConnectionsResponseDto>("/api/connections", controller.signal)
      .then((res) => setConnections(res.items))
      .catch(() => undefined);
    return () => controller.abort();
  }, []);

  const loaded = result?.items ?? [];
  const matching = loaded
    .filter(GROUPS.find(({ value }) => value === group)?.has ?? (() => true))
    .sort(
      group === "THIN" || group === "LOSS"
        ? (a, b) => lowestMargin(a) - lowestMargin(b) || byName(a, b)
        : byName,
    );
  const tabs = GROUPS.map(({ value, label, rare, has }) => ({
    value,
    label,
    rare,
    count: loaded.filter(has).length,
  })).filter(({ value, rare, count }) => !rare || count > 0 || value === group);

  const pageKey = JSON.stringify([term, category, connectionId, group]);
  const pageCount = Math.max(1, Math.ceil(matching.length / PAGE_SIZE));
  const page = Math.min(position.key === pageKey ? position.page : 1, pageCount);
  const items = matching.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  const open = loaded.find((item) => item.id === openId);
  /** Bila tinggal satu, tombol di spanduk langsung membuka isiannya. */
  const onlyMissing =
    incompleteCount === 1 ? whole.find((item) => !hasUsableCost(item)) : undefined;
  // API belum punya daftar kategori, jadi dikumpulkan dari produk yang ada.
  const categories = [
    ...new Set([...whole, ...loaded].flatMap((item) => item.category ?? [])),
  ].sort((a, b) => a.localeCompare(b, "id"));
  const connection = connections.find((entry) => entry.id === connectionId);
  const activeFilters = [
    connection && {
      label: displayName(connection.displayName),
      clear: () => setConnectionId(""),
    },
    category && { label: category, clear: () => setCategory("") },
  ].filter((entry) => Boolean(entry)) as { label: string; clear: () => void }[];
  const narrowed = Boolean(term) || activeFilters.length > 0;
  /** Tanpa satu pun produk, tidak ada yang bisa dicari atau disaring. */
  const searchable = narrowed || (result ? loaded.length > 0 : !errorMsg);

  function showAll() {
    setQuery("");
    setCategory("");
    setConnectionId("");
    setGroup("ALL");
  }

  function goTo(next: number) {
    setPosition({ key: pageKey, page: next });
    listRef.current?.scrollIntoView({ block: "start" });
  }

  return (
    <div className="space-y-4 md:space-y-6">
      <PageHeader title="Produk" description="Modal, harga, dan untung tiap barang." />

      {errorMsg && <LoadError message={errorMsg} onRetry={() => void load()} />}

      {incompleteCount > 0 && group !== "NO_COST" && (
        <Banner
          id="incomplete-heading"
          title={`${incompleteCount} produk belum ada modal`}
          detail="Untungnya baru bisa dihitung setelah harga modal diisi."
        >
          <Button
            variant="primary"
            onClick={() => {
              if (onlyMissing) return setEditing(onlyMissing);
              showAll();
              setGroup("NO_COST");
            }}
          >
            Isi modal
          </Button>
        </Banner>
      )}

      <section ref={listRef} aria-label="Daftar produk" className="@container scroll-mt-4">
        {searchable && (
          <div className="mb-4 flex flex-wrap items-center gap-3 @2xl:mb-5">
            {result && (
              <div className="min-w-0 @max-4xl:order-last @max-4xl:w-full @4xl:mr-auto">
                <FilterTabs
                  label="Kelompok produk"
                  options={tabs}
                  value={group}
                  onChange={setGroup}
                />
              </div>
            )}
            <div className="relative min-w-0 flex-1 @4xl:max-w-72">
              <label htmlFor="prod-search" className="sr-only">
                Cari nama atau SKU
              </label>
              <Search
                className="pointer-events-none absolute top-1/2 left-3.5 h-4 w-4 -translate-y-1/2 text-text-secondary"
                aria-hidden="true"
              />
              <input
                ref={searchRef}
                id="prod-search"
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Cari nama atau SKU"
                className={cx(
                  FIELD_CLASS,
                  "pl-10 [&::-webkit-search-cancel-button]:hidden",
                  query && "pr-11",
                )}
              />
              {query && (
                <button
                  type="button"
                  aria-label="Hapus pencarian"
                  onClick={() => {
                    setQuery("");
                    searchRef.current?.focus();
                  }}
                  className="absolute inset-y-0 right-0 inline-flex w-11 items-center justify-center rounded-control text-text-secondary hover:text-text-primary"
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                </button>
              )}
            </div>
            <Button variant="quiet" aria-haspopup="dialog" onClick={() => setFilterOpen(true)}>
              <SlidersHorizontal className="h-4 w-4" aria-hidden="true" />
              Saring
            </Button>
            {activeFilters.length > 0 && (
              <ul aria-label="Saringan aktif" className="order-last flex w-full flex-wrap gap-2">
                {activeFilters.map(({ label, clear }) => (
                  <li key={label}>
                    <button
                      type="button"
                      onClick={clear}
                      aria-label={`Hapus saringan ${label}`}
                      className="inline-flex min-h-11 items-center gap-2 rounded-control bg-action-soft px-3.5 text-[13px] font-semibold transition hover:brightness-95"
                    >
                      {label}
                      <X className="h-4 w-4" aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {!result ? (
          loading && <ProductCardSkeletons />
        ) : items.length === 0 ? (
          <Card>
            {narrowed ? (
              <EmptyState
                icon={Search}
                title={term ? `"${term}" tidak ketemu` : "Tidak ada yang cocok"}
                action={<Button onClick={showAll}>Lihat semua produk</Button>}
              >
                {term ? "Coba nama lain atau kode SKU." : "Belum ada produk dengan saringan ini."}
              </EmptyState>
            ) : group === "ALL" ? (
              <EmptyState
                icon={Package}
                title="Belum ada produk"
                action={
                  <Link href="/toko" className={buttonClass("primary")}>
                    Buka Toko
                  </Link>
                }
              >
                Ambil data dari toko dulu untuk mengisi daftar ini.
              </EmptyState>
            ) : (
              <EmptyState
                icon={CircleCheck}
                title={
                  group === "NO_COST"
                    ? "Semua produk sudah ada modalnya"
                    : "Tidak ada yang untungnya tipis"
                }
                action={<Button onClick={showAll}>Lihat semua produk</Button>}
              >
                {group === "NO_COST"
                  ? "Tidak ada lagi yang perlu diisi."
                  : `Semua harga yang bisa dihitung sudah sampai target ${target}.`}
              </EmptyState>
            )}
          </Card>
        ) : (
          <div className={cx("transition-opacity", loading && "opacity-60")}>
            <ul className={PRODUCT_GRID_CLASS}>
              {items.map((product) => (
                <ProductCard
                  key={product.id}
                  product={product}
                  onOpen={() => setOpenId(product.id)}
                  onFillCost={() => setEditing(product)}
                />
              ))}
            </ul>
            {result.hasMore && page === pageCount && (
              <p className="mt-5 text-sm leading-5 text-text-secondary">
                Baru {formatCount(loaded.length)} produk pertama yang ditampilkan. Cari nama atau
                SKU untuk menemukan yang lain.
              </p>
            )}
            <div className="mt-5">
              <Pagination
                bare
                label="Halaman daftar produk"
                page={page}
                pageCount={pageCount}
                hasNext={page < pageCount}
                onPrevious={() => goTo(page - 1)}
                onNext={() => goTo(page + 1)}
              />
            </div>
          </div>
        )}
      </section>

      <Toast message={toast} onClose={() => setToast(null)} />

      {filterOpen && (
        <Dialog
          title="Saring produk"
          closeLabel="Tutup saringan"
          size="sm"
          onClose={() => setFilterOpen(false)}
        >
          <DialogBody>
            <Select
              label="Toko"
              value={connectionId}
              onChange={(event) => setConnectionId(event.target.value)}
            >
              <option value="">Semua toko</option>
              {connections.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {displayName(entry.displayName)}
                </option>
              ))}
            </Select>
            <Select
              label="Kategori"
              value={category}
              onChange={(event) => setCategory(event.target.value)}
            >
              <option value="">Semua kategori</option>
              {categories.map((entry) => (
                <option key={entry} value={entry}>
                  {entry}
                </option>
              ))}
            </Select>
          </DialogBody>
          <DialogFooter>
            <Button
              disabled={activeFilters.length === 0}
              onClick={() => activeFilters.forEach(({ clear }) => clear())}
            >
              Hapus saringan
            </Button>
            <Button variant="primary" onClick={() => setFilterOpen(false)}>
              Lihat produk
            </Button>
          </DialogFooter>
        </Dialog>
      )}
      {open && (
        <ProductDetail
          key={open.id}
          product={open}
          onClose={() => setOpenId(null)}
          onEditCost={() => {
            setEditing(open);
            setOpenId(null);
          }}
        />
      )}
      {editing && (
        <CostEditor
          product={editing}
          onClose={() => setEditing(null)}
          onSaved={(message) => {
            setEditing(null);
            setToast(message);
            window.dispatchEvent(new Event("carilaba:proposals-changed"));
            void load();
          }}
        />
      )}
    </div>
  );
}

export default function ProdukPage() {
  return (
    <Suspense
      fallback={<SkeletonRows rows={5} label="Memuat halaman Produk..." className="h-20" />}
    >
      <ProdukPageContent />
    </Suspense>
  );
}
