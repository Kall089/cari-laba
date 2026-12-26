"use client";

import type {
  ListProductsResponseDto,
  ListProposalsResponseDto,
  NestedListingDto,
  ProductCatalogItemDto,
  SummaryResponseDto,
} from "@carilaba/domain";
import {
  AlertTriangle,
  ArrowRight,
  CheckSquare,
  Info,
  Package,
  RefreshCw,
  Sparkles,
} from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import { apiGet } from "@/lib/ui/api-client";
import {
  formatDateTimeId,
  formatExclusionReason,
  formatIdr,
  formatPercentFromDecimalRate,
  formatProviderLabel,
  getBadgeClasses,
  getFreshnessPresentation,
  getProposalStatusPresentation,
} from "@/lib/ui/format";

interface ListingPreviewRow {
  readonly product: ProductCatalogItemDto;
  readonly listing: NestedListingDto;
}

export default function BerandaPage() {
  const [summary, setSummary] = useState<SummaryResponseDto | null>(null);
  const [products, setProducts] = useState<ProductCatalogItemDto[]>([]);
  const [pendingProposals, setPendingProposals] = useState<ListProposalsResponseDto["items"]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const [summaryRes, productsRes, proposalsRes] = await Promise.all([
        apiGet<SummaryResponseDto>("/api/summary"),
        apiGet<ListProductsResponseDto>("/api/products?limit=25"),
        apiGet<ListProposalsResponseDto>("/api/proposals?status=PENDING&limit=5"),
      ]);
      setSummary(summaryRes);
      setProducts(productsRes.items);
      setPendingProposals(proposalsRes.items);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Gagal memuat ringkasan Beranda.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function init() {
      try {
        const [summaryRes, productsRes, proposalsRes] = await Promise.all([
          apiGet<SummaryResponseDto>("/api/summary"),
          apiGet<ListProductsResponseDto>("/api/products?limit=25"),
          apiGet<ListProposalsResponseDto>("/api/proposals?status=PENDING&limit=5"),
        ]);
        if (cancelled) return;
        setSummary(summaryRes);
        setProducts(productsRes.items);
        setPendingProposals(proposalsRes.items);
        setErrorMsg(null);
      } catch (err) {
        if (cancelled) return;
        setErrorMsg(err instanceof Error ? err.message : "Gagal memuat ringkasan Beranda.");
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
  }, []);

  const freshnessBadge = getFreshnessPresentation(summary?.freshness);

  // Flatten listings for prioritized attention preview using ONLY backend-computed fields
  const attentionListings: ListingPreviewRow[] = [];
  for (const product of products) {
    for (const listing of product.listings) {
      attentionListings.push({ product, listing });
    }
  }
  const previewRows = attentionListings.slice(0, 8);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-extrabold tracking-tight text-text-primary">Beranda</h1>
          <p className="mt-1 text-sm text-text-secondary">
            Pantau margin produk, proyeksi dampak, dan usulan perubahan harga yang menunggu
            keputusan Anda.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {summary && (
            <span
              className={`inline-flex items-center rounded-lg border px-2.5 py-1 text-xs font-semibold ${getBadgeClasses(
                freshnessBadge.tone,
              )}`}
            >
              {freshnessBadge.label} · per {formatDateTimeId(summary.asOf)}
            </span>
          )}
          <button
            type="button"
            onClick={() => void loadData()}
            disabled={loading}
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-border-control/60 bg-surface-card px-3.5 py-2 text-xs font-semibold text-text-primary hover:bg-surface-canvas disabled:opacity-50"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
            <span>Muat ulang</span>
          </button>
        </div>
      </div>

      {errorMsg && (
        <div
          role="alert"
          className="flex items-start gap-2.5 rounded-2xl border border-danger/40 bg-danger/10 p-4 text-sm text-danger"
        >
          <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" aria-hidden="true" />
          <div>
            <p className="font-semibold">Ringkasan belum dapat dimuat</p>
            <p className="mt-0.5 text-xs">{errorMsg}</p>
          </div>
        </div>
      )}

      {/* Primary Action Hero Card */}
      <section
        aria-labelledby="finding-hero-heading"
        className="rounded-[18px] border border-border-control/30 bg-surface-card p-6 shadow-sm"
      >
        <div className="flex flex-col justify-between gap-5 lg:flex-row lg:items-center">
          <div className="space-y-2">
            <span className="inline-flex items-center gap-1.5 rounded-lg bg-action-bg/20 px-2.5 py-1 text-xs font-bold text-text-primary">
              <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
              Temuan Operasional Utama
            </span>
            <h2 id="finding-hero-heading" className="text-xl font-extrabold text-text-primary">
              {loading
                ? "Menganalisis kondisi margin katalog..."
                : summary && summary.lowMarginListingCount > 0
                  ? `${summary.lowMarginListingCount} listing memiliki margin kontribusi tipis (≤ 10%)`
                  : "Belum ada listing dengan margin kritis saat ini"}
            </h2>
            <p className="max-w-2xl text-sm text-text-secondary">
              {summary
                ? `Terdapat ${summary.pendingProposalCount} usulan menunggu persetujuan dan ${summary.incompleteCostCount} produk dengan biaya modal belum lengkap. Anda dapat meninjau margin secara deterministik lewat Agent tanpa mengubah harga toko sebelum Anda setujui.`
                : "Seluruh angka dihitung oleh backend berdasarkan biaya produk dan tarif potongan toko."}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-3">
            <Link
              href="/agent?workflow=margin_review"
              className="inline-flex min-h-[48px] items-center justify-center gap-2 rounded-xl bg-action-bg px-5 py-3 text-sm font-bold text-on-action hover:brightness-95"
            >
              <span>Perbaiki produk margin tipis</span>
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </Link>
            {summary && summary.pendingProposalCount > 0 && (
              <Link
                href="/persetujuan"
                className="inline-flex min-h-[48px] items-center justify-center gap-2 rounded-xl border border-border-control bg-surface-card px-4 py-3 text-sm font-semibold text-text-primary hover:bg-surface-canvas"
              >
                <CheckSquare className="h-4 w-4" aria-hidden="true" />
                <span>Tinjau {summary.pendingProposalCount} Persetujuan</span>
              </Link>
            )}
            {summary && summary.incompleteCostCount > 0 && (
              <Link
                href="/produk?costCompleteness=INCOMPLETE"
                className="inline-flex min-h-[48px] items-center justify-center gap-2 rounded-xl border border-border-control bg-surface-card px-4 py-3 text-sm font-semibold text-text-primary hover:bg-surface-canvas"
              >
                <Package className="h-4 w-4" aria-hidden="true" />
                <span>Lengkapi {summary.incompleteCostCount} Biaya</span>
              </Link>
            )}
          </div>
        </div>
      </section>

      {/* Four Strictly Separated Business Metrics (ADR-010) */}
      <section aria-labelledby="metrics-heading" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="metrics-heading" className="text-base font-bold text-text-primary">
            Ringkasan Dampak Bulanan (Terpisah antara Proyeksi, Disetujui, dan Terbukti)
          </h2>
          <span className="text-xs text-text-secondary">Periode: Bulanan · Mata uang: IDR</span>
        </div>

        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <article className="rounded-[18px] border border-border-control/30 bg-surface-card p-5">
            <p className="text-xs font-semibold uppercase tracking-wide text-text-secondary">
              Potensi Awal
            </p>
            <p className="mt-2 text-2xl font-extrabold text-text-primary">
              {loading
                ? "..."
                : formatIdr(summary?.potensiAwal, { signed: true, fallback: "Belum ada proyeksi" })}
            </p>
            <p className="mt-1.5 text-xs text-text-secondary">
              Simulasi awal sebelum revisi harga (bukan realisasi laba).
            </p>
          </article>

          <article className="rounded-[18px] border border-border-control/30 bg-surface-card p-5">
            <p className="text-xs font-semibold uppercase tracking-wide text-text-secondary">
              Potensi Aktif
            </p>
            <p className="mt-2 text-2xl font-extrabold text-text-primary">
              {loading
                ? "..."
                : formatIdr(summary?.potensi, { signed: true, fallback: "Belum ada usulan aktif" })}
            </p>
            <p className="mt-1.5 text-xs text-text-secondary">
              Proyeksi usulan versi terbaru yang sedang aktif/diajukan.
            </p>
          </article>

          <article className="rounded-[18px] border border-border-control/30 bg-surface-card p-5">
            <p className="text-xs font-semibold uppercase tracking-wide text-text-secondary">
              Disetujui Pemilik
            </p>
            <p className="mt-2 text-2xl font-extrabold text-text-primary">
              {loading ? "..." : formatIdr(summary?.disetujui, { signed: true, fallback: "Rp0" })}
            </p>
            <p className="mt-1.5 text-xs text-text-secondary">
              Estimasi dari listing yang sudah Anda setujui untuk dieksekusi.
            </p>
          </article>

          <article className="rounded-[18px] border border-status-ok/40 bg-surface-card p-5">
            <p className="text-xs font-semibold uppercase tracking-wide text-status-ok">
              Terbukti (Read-Back)
            </p>
            <p className="mt-2 text-2xl font-extrabold text-status-ok">
              {loading ? "..." : formatIdr(summary?.terbukti, { signed: true, fallback: "Rp0" })}
            </p>
            <p className="mt-1.5 text-xs text-text-secondary">
              Dampak terestimasi dari listing yang harganya terbukti berubah di toko.
            </p>
          </article>
        </div>

        {/* Mandatory Sensitivity Simulation Disclaimer */}
        <div
          role="note"
          className="flex items-start gap-2.5 rounded-2xl border border-border-control/30 bg-surface-card p-4 text-xs text-text-secondary"
        >
          <Info className="mt-0.5 h-4 w-4 shrink-0 text-text-primary" aria-hidden="true" />
          <div className="space-y-1">
            <p className="font-semibold text-text-primary">Catatan Simulasi Sensitivitas</p>
            <p>
              {summary?.disclaimer ??
                "Angka dampak bulanan adalah simulasi sensitivitas berbasis margin kontribusi dan volume historis, bukan jaminan realisasi laba bersih."}
            </p>
            {summary && summary.excludedWithoutValidVolumeCount > 0 && (
              <p className="font-medium text-amber-950">
                {summary.excludedWithoutValidVolumeCount} item dikecualikan dari agregasi dampak
                bulanan karena data volume penjualan historis tidak tersedia atau tidak valid.
              </p>
            )}
          </div>
        </div>
      </section>

      {/* Pending Proposals & Catalog Margin Snapshot */}
      <div className="grid gap-6 lg:grid-cols-3">
        <section
          aria-labelledby="catalog-preview-heading"
          className="rounded-[18px] border border-border-control/30 bg-surface-card p-5 lg:col-span-2"
        >
          <div className="flex items-center justify-between gap-2">
            <h2 id="catalog-preview-heading" className="text-base font-bold text-text-primary">
              Kondisi Margin Listing Terbaru
            </h2>
            <Link
              href="/produk"
              className="text-xs font-semibold text-text-primary underline hover:no-underline"
            >
              Lihat semua produk
            </Link>
          </div>

          {loading ? (
            <p className="mt-4 text-sm text-text-secondary">Memuat daftar listing...</p>
          ) : previewRows.length === 0 ? (
            <p className="mt-4 text-sm text-text-secondary">
              Belum ada listing tersinkronisasi. Buka halaman Toko untuk melakukan sinkronisasi.
            </p>
          ) : (
            <div className="mt-4 overflow-x-auto">
              <table className="w-full min-w-[560px] text-left text-sm">
                <thead>
                  <tr className="border-b border-border-control/25 text-xs text-text-secondary">
                    <th scope="col" className="pb-2.5 pr-3 font-semibold">
                      Produk &amp; Toko
                    </th>
                    <th scope="col" className="pb-2.5 pr-3 font-semibold">
                      Harga Jual
                    </th>
                    <th scope="col" className="pb-2.5 pr-3 font-semibold">
                      Untung/Unit
                    </th>
                    <th scope="col" className="pb-2.5 pr-3 font-semibold">
                      Margin
                    </th>
                    <th scope="col" className="pb-2.5 font-semibold">
                      Harga Impas
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-control/15">
                  {previewRows.map(({ product, listing }) => {
                    const prof = listing.profitability;
                    const exclusionText = formatExclusionReason(prof?.exclusionReason);
                    return (
                      <tr key={listing.id}>
                        <td className="py-3 pr-3">
                          <div className="font-semibold text-text-primary">{product.name}</div>
                          <div className="text-xs text-text-secondary">
                            {formatProviderLabel(listing.provider)}
                            {listing.variantLabel ? ` · ${listing.variantLabel}` : ""}
                          </div>
                          {exclusionText && (
                            <p className="mt-1 text-xs text-danger">{exclusionText}</p>
                          )}
                        </td>
                        <td className="py-3 pr-3 font-medium text-text-primary">
                          {formatIdr(listing.price, { fallback: "Belum ada" })}
                        </td>
                        <td className="py-3 pr-3 text-text-primary">
                          {prof?.eligible
                            ? formatIdr(prof.contributionPerUnit, { signed: true })
                            : "—"}
                        </td>
                        <td className="py-3 pr-3 font-semibold text-text-primary">
                          {prof?.eligible
                            ? formatPercentFromDecimalRate(prof.margin)
                            : "Dikecualikan"}
                        </td>
                        <td className="py-3 text-text-secondary">
                          {prof?.eligible ? formatIdr(prof.breakEvenPrice) : "—"}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section
          aria-labelledby="pending-proposals-heading"
          className="rounded-[18px] border border-border-control/30 bg-surface-card p-5"
        >
          <div className="flex items-center justify-between gap-2">
            <h2 id="pending-proposals-heading" className="text-base font-bold text-text-primary">
              Menunggu Persetujuan
            </h2>
            <Link
              href="/persetujuan"
              className="text-xs font-semibold text-text-primary underline hover:no-underline"
            >
              Semua usulan
            </Link>
          </div>

          {loading ? (
            <p className="mt-4 text-sm text-text-secondary">Memuat daftar persetujuan...</p>
          ) : pendingProposals.length === 0 ? (
            <div className="mt-4 rounded-xl border border-border-control/20 bg-surface-canvas p-4 text-sm text-text-secondary">
              Belum ada usulan harga yang menunggu persetujuan. Jalankan analisis di halaman Agent
              untuk menyiapkan usulan baru.
            </div>
          ) : (
            <ul className="mt-4 space-y-3">
              {pendingProposals.map((proposal) => {
                const badge = getProposalStatusPresentation(proposal.aggregateStatus);
                return (
                  <li
                    key={proposal.id}
                    className="rounded-xl border border-border-control/25 bg-surface-canvas p-3.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold text-text-primary">
                        Usulan v{proposal.version} · {proposal.itemCount} listing
                      </span>
                      <span
                        className={`inline-flex rounded-md border px-2 py-0.5 text-[11px] font-semibold ${getBadgeClasses(
                          badge.tone,
                        )}`}
                      >
                        {badge.label}
                      </span>
                    </div>
                    <p className="mt-1.5 text-xs text-text-secondary">
                      Proyeksi bulanan:{" "}
                      <strong className="text-text-primary">
                        {formatIdr(proposal.summary.potentialMonthlyDelta, {
                          signed: true,
                          fallback: "Belum dihitung",
                        })}
                      </strong>
                    </p>
                    <Link
                      href={`/persetujuan?proposalId=${proposal.id}`}
                      className="mt-2.5 inline-flex items-center gap-1 text-xs font-bold text-text-primary underline hover:no-underline"
                    >
                      <span>Tinjau &amp; putuskan</span>
                      <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
