"use client";

import type {
  ConnectionDto,
  CostCompleteness,
  CostSource,
  ListConnectionsResponseDto,
  ListProductsResponseDto,
  PatchProductCostRequest,
  PatchProductCostResponseDto,
  ProductCatalogItemDto,
} from "@carilaba/domain";
import { AlertTriangle, CheckCircle2, Edit3, Filter, Loader2, Search, X } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useState, type FormEvent } from "react";

import { apiGet, apiPatch, generateClientUuid } from "@/lib/ui/api-client";
import {
  formatCostSourceLabel,
  formatDateTimeId,
  formatExclusionReason,
  formatIdr,
  formatPercentFromDecimalRate,
  formatProviderLabel,
  getBadgeClasses,
  getCostCompletenessPresentation,
  getFreshnessPresentation,
} from "@/lib/ui/format";

const COST_FIELDS = [
  { key: "cogs", label: "Harga Modal / HPP (Wajib)", required: true },
  { key: "packaging", label: "Biaya Kemasan", required: false },
  { key: "sellerDiscount", label: "Diskon Ditanggung Penjual", required: false },
  { key: "adsPerUnit", label: "Biaya Iklan per Unit", required: false },
  { key: "returnsPerUnit", label: "Cadangan Retur per Unit", required: false },
  { key: "otherFixedPerUnit", label: "Biaya Tetap Lain per Unit", required: false },
] as const;

type CostFieldKey = (typeof COST_FIELDS)[number]["key"];

const COST_SOURCE_OPTIONS: { value: CostSource; label: string }[] = [
  { value: "OWNER_INPUT", label: "Input Pemilik" },
  { value: "ESTIMATE", label: "Perkiraan" },
  { value: "PROVIDER_DATA", label: "Data Toko" },
  { value: "CONNECTION_CONFIG", label: "Pengaturan Toko" },
  { value: "TRANSACTION_DATA", label: "Data Penjualan" },
];

interface CostEditorState {
  readonly product: ProductCatalogItemDto;
  readonly values: Record<CostFieldKey, string>;
  readonly sources: Record<CostFieldKey, CostSource>;
  readonly estimateNotes: Record<CostFieldKey, string>;
  readonly note: string;
}

function ProdukPageContent() {
  const searchParams = useSearchParams();
  const initialCompleteness = (searchParams.get("costCompleteness") ?? "") as CostCompleteness | "";

  const [products, setProducts] = useState<ProductCatalogItemDto[]>([]);
  const [connections, setConnections] = useState<ConnectionDto[]>([]);
  const [query, setQuery] = useState("");
  const [categoryFilter, setCategoryFilter] = useState("");
  const [completenessFilter, setCompletenessFilter] = useState<CostCompleteness | "">(
    initialCompleteness,
  );
  const [connectionFilter, setConnectionFilter] = useState("");
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [editor, setEditor] = useState<CostEditorState | null>(null);
  const [savingCost, setSavingCost] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveNotice, setSaveNotice] = useState<string | null>(null);

  const loadCatalog = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const params = new URLSearchParams();
      params.set("limit", "50");
      if (query.trim()) params.set("q", query.trim());
      if (categoryFilter.trim()) params.set("category", categoryFilter.trim());
      if (completenessFilter) params.set("costCompleteness", completenessFilter);
      if (connectionFilter) params.set("connectionId", connectionFilter);

      const [productsRes, connectionsRes] = await Promise.all([
        apiGet<ListProductsResponseDto>(`/api/products?${params.toString()}`),
        apiGet<ListConnectionsResponseDto>("/api/connections"),
      ]);
      setProducts(productsRes.items);
      setConnections(connectionsRes.items);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Gagal memuat katalog produk.");
    } finally {
      setLoading(false);
    }
  }, [query, categoryFilter, completenessFilter, connectionFilter]);

  useEffect(() => {
    let cancelled = false;
    async function init() {
      try {
        const params = new URLSearchParams();
        params.set("limit", "50");
        if (query.trim()) params.set("q", query.trim());
        if (categoryFilter.trim()) params.set("category", categoryFilter.trim());
        if (completenessFilter) params.set("costCompleteness", completenessFilter);
        if (connectionFilter) params.set("connectionId", connectionFilter);

        const [productsRes, connectionsRes] = await Promise.all([
          apiGet<ListProductsResponseDto>(`/api/products?${params.toString()}`),
          apiGet<ListConnectionsResponseDto>("/api/connections"),
        ]);
        if (cancelled) return;
        setProducts(productsRes.items);
        setConnections(connectionsRes.items);
        setErrorMsg(null);
      } catch (err) {
        if (cancelled) return;
        setErrorMsg(err instanceof Error ? err.message : "Gagal memuat katalog produk.");
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }
    void init();
    return () => {
      cancelled = true;
    };
  }, [query, categoryFilter, completenessFilter, connectionFilter]);

  function openCostEditor(product: ProductCatalogItemDto) {
    const cost = product.cost;
    const rawSource = (cost?.source ?? {}) as Record<string, unknown>;
    const rawAssumptions = (cost?.assumptions ?? {}) as Record<string, unknown>;

    const resolveSource = (field: CostFieldKey): CostSource => {
      const candidate = rawSource[field];
      if (
        candidate === "OWNER_INPUT" ||
        candidate === "ESTIMATE" ||
        candidate === "PROVIDER_DATA" ||
        candidate === "CONNECTION_CONFIG" ||
        candidate === "TRANSACTION_DATA"
      ) {
        return candidate;
      }
      return "OWNER_INPUT";
    };

    const resolveEstimateNote = (field: CostFieldKey): string => {
      const candidate = rawAssumptions[field];
      return typeof candidate === "string" ? candidate : "";
    };

    setSaveError(null);
    setEditor({
      product,
      values: {
        cogs: cost?.cogs ?? "",
        packaging: cost?.packaging ?? "",
        sellerDiscount: cost?.sellerDiscount ?? "",
        adsPerUnit: cost?.adsPerUnit ?? "",
        returnsPerUnit: cost?.returnsPerUnit ?? "",
        otherFixedPerUnit: cost?.otherFixedPerUnit ?? "",
      },
      sources: {
        cogs: resolveSource("cogs"),
        packaging: resolveSource("packaging"),
        sellerDiscount: resolveSource("sellerDiscount"),
        adsPerUnit: resolveSource("adsPerUnit"),
        returnsPerUnit: resolveSource("returnsPerUnit"),
        otherFixedPerUnit: resolveSource("otherFixedPerUnit"),
      },
      estimateNotes: {
        cogs: resolveEstimateNote("cogs"),
        packaging: resolveEstimateNote("packaging"),
        sellerDiscount: resolveEstimateNote("sellerDiscount"),
        adsPerUnit: resolveEstimateNote("adsPerUnit"),
        returnsPerUnit: resolveEstimateNote("returnsPerUnit"),
        otherFixedPerUnit: resolveEstimateNote("otherFixedPerUnit"),
      },
      note: typeof rawAssumptions.note === "string" ? rawAssumptions.note : "",
    });
  }

  async function handleSaveCost(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!editor) return;

    setSavingCost(true);
    setSaveError(null);

    const normalizeNullableIdr = (raw: string): string | null => {
      const trimmed = raw.trim();
      return trimmed === "" ? null : trimmed;
    };

    const assumptions: Record<string, string> = {};
    if (editor.note.trim()) {
      assumptions.note = editor.note.trim();
    }
    for (const field of COST_FIELDS) {
      if (editor.values[field.key].trim() !== "" && editor.sources[field.key] === "ESTIMATE") {
        const basis = editor.estimateNotes[field.key].trim() || editor.note.trim();
        if (!basis) {
          setSavingCost(false);
          setSaveError(
            `Komponen "${field.label}" bertipe Perkiraan (ESTIMATE) wajib menyertakan dasar perkiraan/asumsi.`,
          );
          return;
        }
        assumptions[field.key] = basis;
      }
    }

    const payload: PatchProductCostRequest = {
      expectedVersion: editor.product.cost?.version ?? 0,
      cost: {
        cogs: normalizeNullableIdr(editor.values.cogs),
        packaging: normalizeNullableIdr(editor.values.packaging),
        sellerDiscount: normalizeNullableIdr(editor.values.sellerDiscount),
        adsPerUnit: normalizeNullableIdr(editor.values.adsPerUnit),
        returnsPerUnit: normalizeNullableIdr(editor.values.returnsPerUnit),
        otherFixedPerUnit: normalizeNullableIdr(editor.values.otherFixedPerUnit),
        currencyCode: "IDR",
      },
      source: {
        ...(editor.values.cogs.trim() !== "" ? { cogs: editor.sources.cogs } : {}),
        ...(editor.values.packaging.trim() !== "" ? { packaging: editor.sources.packaging } : {}),
        ...(editor.values.sellerDiscount.trim() !== ""
          ? { sellerDiscount: editor.sources.sellerDiscount }
          : {}),
        ...(editor.values.adsPerUnit.trim() !== ""
          ? { adsPerUnit: editor.sources.adsPerUnit }
          : {}),
        ...(editor.values.returnsPerUnit.trim() !== ""
          ? { returnsPerUnit: editor.sources.returnsPerUnit }
          : {}),
        ...(editor.values.otherFixedPerUnit.trim() !== ""
          ? { otherFixedPerUnit: editor.sources.otherFixedPerUnit }
          : {}),
      },
      assumptions,
    };

    try {
      const res = await apiPatch<PatchProductCostResponseDto>(
        `/api/products/${editor.product.id}/cost`,
        payload,
        { idempotencyKey: generateClientUuid() },
      );
      const invMsg =
        res.invalidated.proposalCount > 0 || res.invalidated.recommendationCount > 0
          ? ` (${res.invalidated.recommendationCount} rekomendasi & ${res.invalidated.proposalCount} usulan lama ditandai tidak berlaku lagi).`
          : "";
      setSaveNotice(
        `Biaya "${editor.product.name}" disimpan sebagai versi v${res.cost.version} (${
          getCostCompletenessPresentation(res.cost.completeness).label
        })${invMsg}`,
      );
      setEditor(null);
      await loadCatalog();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : "Gagal menyimpan perubahan biaya produk.");
    } finally {
      setSavingCost(false);
    }
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-extrabold tracking-tight text-text-primary">
          Produk &amp; Biaya
        </h1>
        <p className="mt-1 text-sm text-text-secondary">
          Kelola 6 komponen biaya tetap per unit untuk setiap produk master dan pantau margin
          masing-masing listing toko. Data biaya kosong (null) tidak pernah dianggap Rp0.
        </p>
      </div>

      {/* Filters */}
      <section
        aria-label="Filter produk"
        className="rounded-[18px] border border-border-control/30 bg-surface-card p-4"
      >
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <label
              htmlFor="prod-search"
              className="block text-xs font-semibold text-text-secondary"
            >
              Cari produk / SKU
            </label>
            <div className="relative mt-1">
              <Search
                className="pointer-events-none absolute left-3 top-3 h-4 w-4 text-text-secondary"
                aria-hidden="true"
              />
              <input
                id="prod-search"
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Nama produk atau SKU..."
                className="min-h-[44px] w-full rounded-xl border border-border-control bg-surface-card pl-9 pr-3 text-sm text-text-primary"
              />
            </div>
          </div>

          <div>
            <label
              htmlFor="prod-completeness"
              className="block text-xs font-semibold text-text-secondary"
            >
              Kelengkapan Biaya
            </label>
            <select
              id="prod-completeness"
              value={completenessFilter}
              onChange={(e) => setCompletenessFilter(e.target.value as CostCompleteness | "")}
              className="mt-1 min-h-[44px] w-full rounded-xl border border-border-control bg-surface-card px-3 text-sm text-text-primary"
            >
              <option value="">Semua status biaya</option>
              <option value="COMPLETE">Biaya lengkap (COMPLETE)</option>
              <option value="ESTIMATED">Biaya perkiraan (ESTIMATED)</option>
              <option value="INCOMPLETE">Biaya belum lengkap (INCOMPLETE)</option>
            </select>
          </div>

          <div>
            <label
              htmlFor="prod-connection"
              className="block text-xs font-semibold text-text-secondary"
            >
              Toko / Koneksi
            </label>
            <select
              id="prod-connection"
              value={connectionFilter}
              onChange={(e) => setConnectionFilter(e.target.value)}
              className="mt-1 min-h-[44px] w-full rounded-xl border border-border-control bg-surface-card px-3 text-sm text-text-primary"
            >
              <option value="">Semua toko</option>
              {connections.map((conn) => (
                <option key={conn.id} value={conn.id}>
                  {conn.displayName} ({formatProviderLabel(conn.provider)})
                </option>
              ))}
            </select>
          </div>

          <div>
            <label
              htmlFor="prod-category"
              className="block text-xs font-semibold text-text-secondary"
            >
              Kategori
            </label>
            <div className="relative mt-1">
              <Filter
                className="pointer-events-none absolute left-3 top-3 h-4 w-4 text-text-secondary"
                aria-hidden="true"
              />
              <input
                id="prod-category"
                type="text"
                value={categoryFilter}
                onChange={(e) => setCategoryFilter(e.target.value)}
                placeholder="Contoh: Kuliner, Fashion..."
                className="min-h-[44px] w-full rounded-xl border border-border-control bg-surface-card pl-9 pr-3 text-sm text-text-primary"
              />
            </div>
          </div>
        </div>
      </section>

      {saveNotice && (
        <div
          role="status"
          className="flex items-center justify-between gap-3 rounded-2xl border border-status-ok/40 bg-status-ok/10 p-4 text-sm text-status-ok"
        >
          <div className="flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{saveNotice}</span>
          </div>
          <button
            type="button"
            onClick={() => setSaveNotice(null)}
            className="text-xs font-bold underline"
          >
            Tutup
          </button>
        </div>
      )}

      {errorMsg && (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-2xl border border-danger/40 bg-danger/10 p-4 text-sm text-danger"
        >
          <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
          <span>{errorMsg}</span>
        </div>
      )}

      {loading ? (
        <p className="text-sm text-text-secondary">Memuat katalog produk...</p>
      ) : products.length === 0 ? (
        <div className="rounded-[18px] border border-border-control/30 bg-surface-card p-8 text-center text-sm text-text-secondary">
          Tidak ada produk yang cocok dengan filter saat ini.
        </div>
      ) : (
        <div className="space-y-4">
          {products.map((product) => {
            const costBadge = getCostCompletenessPresentation(product.cost?.completeness);
            const rawSources = (product.cost?.source ?? {}) as Record<string, unknown>;
            return (
              <article
                key={product.id}
                className="rounded-[18px] border border-border-control/30 bg-surface-card p-5 shadow-sm"
              >
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-lg font-bold text-text-primary">{product.name}</h2>
                      <span
                        className={`inline-flex rounded-lg border px-2.5 py-0.5 text-xs font-semibold ${getBadgeClasses(
                          costBadge.tone,
                        )}`}
                      >
                        {costBadge.label}
                      </span>
                      {product.cost && (
                        <span className="rounded-lg border border-border-control/30 bg-surface-canvas px-2 py-0.5 text-xs font-medium text-text-secondary">
                          Versi biaya v{product.cost.version}
                        </span>
                      )}
                    </div>
                    <p className="mt-1 text-xs text-text-secondary">
                      SKU: {product.sku ?? "Belum ada"} · Kategori: {product.category ?? "Umum"} ·
                      Satuan: {product.unit}
                    </p>
                  </div>

                  <button
                    type="button"
                    onClick={() => openCostEditor(product)}
                    className="inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-border-control bg-surface-card px-4 py-2 text-xs font-bold text-text-primary hover:bg-surface-canvas"
                  >
                    <Edit3 className="h-4 w-4" aria-hidden="true" />
                    <span>{product.cost ? "Ubah Biaya (Versi Baru)" : "Lengkapi Biaya"}</span>
                  </button>
                </div>

                {/* 6 Canonical Cost Components + Provenance */}
                <dl className="mt-4 grid grid-cols-2 gap-2.5 rounded-xl border border-border-control/20 bg-surface-canvas p-3.5 text-xs sm:grid-cols-3 lg:grid-cols-6">
                  {COST_FIELDS.map((field) => {
                    const value = product.cost?.[field.key] ?? null;
                    const src = rawSources[field.key];
                    return (
                      <div key={field.key}>
                        <dt className="text-text-secondary">
                          {field.label.replace(" (Wajib)", "")}
                        </dt>
                        <dd className="mt-0.5 font-bold text-text-primary">
                          {value === null ? (
                            <span className="text-danger">Belum diisi</span>
                          ) : (
                            formatIdr(value)
                          )}
                        </dd>
                        <dd className="text-[11px] text-text-secondary">
                          {value === null ? "Null (bukan Rp0)" : formatCostSourceLabel(src)}
                        </dd>
                      </div>
                    );
                  })}
                </dl>

                {/* Nested Listings */}
                <div className="mt-4">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xs font-bold uppercase tracking-wide text-text-secondary">
                      Listing Toko ({product.listings.length})
                    </h3>
                    {product.hasMoreListings && (
                      <span className="text-xs font-medium text-amber-950">
                        Menampilkan 10 listing pertama pada produk ini.
                      </span>
                    )}
                  </div>

                  {product.listings.length === 0 ? (
                    <p className="mt-2 text-xs text-text-secondary">
                      Belum ada listing toko terhubung ke produk ini.
                    </p>
                  ) : (
                    <div className="mt-2 overflow-x-auto">
                      <table className="w-full min-w-[640px] text-left text-xs">
                        <thead>
                          <tr className="border-b border-border-control/25 text-text-secondary">
                            <th scope="col" className="pb-2 pr-3 font-semibold">
                              Toko &amp; Varian
                            </th>
                            <th scope="col" className="pb-2 pr-3 font-semibold">
                              Harga Jual
                            </th>
                            <th scope="col" className="pb-2 pr-3 font-semibold">
                              Potongan Toko
                            </th>
                            <th scope="col" className="pb-2 pr-3 font-semibold">
                              Untung / Unit
                            </th>
                            <th scope="col" className="pb-2 pr-3 font-semibold">
                              Margin
                            </th>
                            <th scope="col" className="pb-2 pr-3 font-semibold">
                              Harga Impas
                            </th>
                            <th scope="col" className="pb-2 font-semibold">
                              Status Data
                            </th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-border-control/15">
                          {product.listings.map((listing) => {
                            const prof = listing.profitability;
                            const fresh = getFreshnessPresentation(listing.freshness);
                            const exclusion = formatExclusionReason(prof?.exclusionReason);
                            return (
                              <tr key={listing.id}>
                                <td className="py-2.5 pr-3">
                                  <div className="font-semibold text-text-primary">
                                    {formatProviderLabel(listing.provider)}
                                  </div>
                                  <div className="text-text-secondary">
                                    {listing.variantLabel ?? listing.externalListingId}
                                  </div>
                                  {exclusion && (
                                    <div className="mt-1 text-[11px] font-medium text-danger">
                                      {exclusion}
                                    </div>
                                  )}
                                  {listing.requiresReconciliation && (
                                    <div className="mt-1 text-[11px] font-bold text-danger">
                                      Karantina UNVERIFIED — perlu rekonsiliasi
                                    </div>
                                  )}
                                </td>
                                <td className="py-2.5 pr-3 font-semibold text-text-primary">
                                  {formatIdr(listing.price, { fallback: "Belum ada" })}
                                </td>
                                <td className="py-2.5 pr-3 text-text-secondary">
                                  {formatPercentFromDecimalRate(prof?.effectiveFeeRate, "—")}
                                </td>
                                <td className="py-2.5 pr-3 font-semibold text-text-primary">
                                  {prof?.eligible
                                    ? formatIdr(prof.contributionPerUnit, { signed: true })
                                    : "—"}
                                </td>
                                <td className="py-2.5 pr-3 font-bold text-text-primary">
                                  {prof?.eligible
                                    ? formatPercentFromDecimalRate(prof.margin)
                                    : "Dikecualikan"}
                                </td>
                                <td className="py-2.5 pr-3 text-text-secondary">
                                  {prof?.eligible ? formatIdr(prof.breakEvenPrice) : "—"}
                                </td>
                                <td className="py-2.5">
                                  <span
                                    className={`inline-flex rounded-md border px-2 py-0.5 text-[11px] font-semibold ${getBadgeClasses(
                                      fresh.tone,
                                    )}`}
                                  >
                                    {fresh.label}
                                  </span>
                                  <div className="mt-0.5 text-[11px] text-text-secondary">
                                    {formatDateTimeId(listing.observedAt, "Belum disinkronkan")}
                                  </div>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Accessible 6-Component Cost Editor Modal */}
      {editor && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="cost-editor-title"
        >
          <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-[18px] border border-border-control/40 bg-surface-card p-6 shadow-xl">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 id="cost-editor-title" className="text-lg font-bold text-text-primary">
                  Atur 6 Komponen Biaya — {editor.product.name}
                </h2>
                <p className="mt-0.5 text-xs text-text-secondary">
                  Versi saat ini: v{editor.product.cost?.version ?? 0}. Perubahan akan menyimpan
                  versi biaya baru (immutable). Kosongkan input bila biaya belum diketahui (null),
                  isi &quot;0&quot; hanya jika biayanya benar-benar Rp0.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setEditor(null)}
                disabled={savingCost}
                className="inline-flex h-10 w-10 items-center justify-center rounded-lg border border-border-control/40 text-text-secondary hover:bg-surface-canvas"
                aria-label="Tutup editor biaya"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <form onSubmit={(e) => void handleSaveCost(e)} className="mt-5 space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                {COST_FIELDS.map((field) => (
                  <div
                    key={field.key}
                    className="rounded-xl border border-border-control/25 bg-surface-canvas p-3"
                  >
                    <label
                      htmlFor={`cost-${field.key}`}
                      className="block text-xs font-bold text-text-primary"
                    >
                      {field.label}
                    </label>
                    <input
                      id={`cost-${field.key}`}
                      type="text"
                      inputMode="numeric"
                      value={editor.values[field.key]}
                      onChange={(e) =>
                        setEditor((prev) =>
                          prev
                            ? {
                                ...prev,
                                values: { ...prev.values, [field.key]: e.target.value },
                              }
                            : prev,
                        )
                      }
                      placeholder="Kosong = belum diisi (null)"
                      className="mt-1.5 min-h-[44px] w-full rounded-xl border border-border-control bg-surface-card px-3 text-sm text-text-primary"
                    />
                    <label
                      htmlFor={`cost-source-${field.key}`}
                      className="mt-2 block text-[11px] font-medium text-text-secondary"
                    >
                      Sumber data
                    </label>
                    <select
                      id={`cost-source-${field.key}`}
                      value={editor.sources[field.key]}
                      onChange={(e) =>
                        setEditor((prev) =>
                          prev
                            ? {
                                ...prev,
                                sources: {
                                  ...prev.sources,
                                  [field.key]: e.target.value as CostSource,
                                },
                              }
                            : prev,
                        )
                      }
                      className="mt-1 min-h-[38px] w-full rounded-lg border border-border-control/70 bg-surface-card px-2.5 text-xs text-text-primary"
                    >
                      {COST_SOURCE_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                    {editor.sources[field.key] === "ESTIMATE" && (
                      <div className="mt-2">
                        <label
                          htmlFor={`cost-estimate-${field.key}`}
                          className="block text-[11px] font-semibold text-amber-950"
                        >
                          Dasar perkiraan (wajib)
                        </label>
                        <input
                          id={`cost-estimate-${field.key}`}
                          type="text"
                          value={editor.estimateNotes[field.key]}
                          onChange={(e) =>
                            setEditor((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    estimateNotes: {
                                      ...prev.estimateNotes,
                                      [field.key]: e.target.value,
                                    },
                                  }
                                : prev,
                            )
                          }
                          placeholder="Contoh: Rata-rata belanja 3 bulan terakhir"
                          className="mt-1 min-h-[38px] w-full rounded-lg border border-amber-700/50 bg-surface-card px-2.5 text-xs text-text-primary"
                        />
                      </div>
                    )}
                  </div>
                ))}
              </div>

              <div>
                <label
                  htmlFor="cost-assumptions-note"
                  className="block text-xs font-bold text-text-primary"
                >
                  Catatan Asumsi Biaya (Opsional)
                </label>
                <input
                  id="cost-assumptions-note"
                  type="text"
                  value={editor.note}
                  onChange={(e) =>
                    setEditor((prev) => (prev ? { ...prev, note: e.target.value } : prev))
                  }
                  placeholder="Contoh: HPP berdasarkan nota supplier bulan ini"
                  className="mt-1 min-h-[44px] w-full rounded-xl border border-border-control bg-surface-card px-3 text-sm text-text-primary"
                />
              </div>

              <p className="rounded-xl border border-border-control/25 bg-surface-canvas p-3 text-xs text-text-secondary">
                <strong>Catatan penting:</strong> Jangan masukkan persen potongan marketplace di
                sini. Potongan marketplace dikelola terpisah pada halaman <strong>Toko</strong> agar
                tidak terhitung ganda.
              </p>

              {saveError && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-xl border border-danger/40 bg-danger/10 p-3 text-xs text-danger"
                >
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{saveError}</span>
                </div>
              )}

              <div className="flex items-center justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setEditor(null)}
                  disabled={savingCost}
                  className="min-h-[44px] rounded-xl border border-border-control px-4 py-2 text-sm font-semibold text-text-primary hover:bg-surface-canvas"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  disabled={savingCost}
                  className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-action-bg px-5 py-2 text-sm font-bold text-on-action hover:brightness-95 disabled:opacity-50"
                >
                  {savingCost && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
                  <span>Simpan Versi Biaya Baru</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

export default function ProdukPage() {
  return (
    <Suspense
      fallback={<p className="text-sm text-text-secondary">Memuat halaman Produk &amp; Biaya...</p>}
    >
      <ProdukPageContent />
    </Suspense>
  );
}
