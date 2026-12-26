"use client";

import type {
  AbandonExecutionResponseDto,
  ApproveProposalResponseDto,
  ListProposalsResponseDto,
  ProposalCardDto,
  ProposalDetailExecutionDto,
  ProposalDetailResponseDto,
  ProposalStatus,
  RejectProposalResponseDto,
  RetryExecutionResponseDto,
  ReviseProposalRequest,
  ReviseProposalResponseDto,
} from "@carilaba/domain";
import {
  AlertTriangle,
  ArrowRight,
  Ban,
  CheckCircle2,
  Edit3,
  History,
  Loader2,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  X,
} from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState, type FormEvent } from "react";

import { apiGet, apiPost, generateClientUuid } from "@/lib/ui/api-client";
import {
  formatDateTimeId,
  formatIdr,
  formatPercentFromDecimalRate,
  formatProviderLabel,
  formatStaleReason,
  formatTimeRemaining,
  getBadgeClasses,
  getCostCompletenessPresentation,
  getExecutionStatusPresentation,
  getProposalStatusPresentation,
} from "@/lib/ui/format";

const STATUS_TABS: { readonly value: ProposalStatus | ""; readonly label: string }[] = [
  { value: "", label: "Semua" },
  { value: "PENDING", label: "Menunggu" },
  { value: "APPROVED", label: "Disetujui" },
  { value: "REJECTED", label: "Ditolak" },
  { value: "EXPIRED", label: "Kedaluwarsa" },
  { value: "SUPERSEDED", label: "Direvisi" },
];

function PersetujuanPageContent() {
  const searchParams = useSearchParams();
  const initialProposalId = searchParams.get("proposalId");

  const [statusFilter, setStatusFilter] = useState<ProposalStatus | "">("");
  const [proposals, setProposals] = useState<ProposalCardDto[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(initialProposalId);
  const [detail, setDetail] = useState<ProposalDetailResponseDto | null>(null);
  const [selectedListingIds, setSelectedListingIds] = useState<string[]>([]);

  const [loadingList, setLoadingList] = useState(true);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [mutating, setMutating] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [reviseOpen, setReviseOpen] = useState(false);
  const [reviseDrafts, setReviseDrafts] = useState<Record<string, string>>({});
  const [reviseError, setReviseError] = useState<string | null>(null);

  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const loadList = useCallback(async () => {
    setLoadingList(true);
    setErrorMsg(null);
    try {
      const qs = statusFilter ? `?status=${statusFilter}&limit=30` : "?limit=30";
      const res = await apiGet<ListProposalsResponseDto>(`/api/proposals${qs}`);
      setProposals(res.items);
      setSelectedId((prev) => {
        if (prev && res.items.some((p) => p.id === prev)) {
          return prev;
        }
        return initialProposalId ?? res.items[0]?.id ?? null;
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Gagal memuat daftar persetujuan.");
    } finally {
      setLoadingList(false);
    }
  }, [statusFilter, initialProposalId]);

  const loadDetail = useCallback(async (proposalId: string, preserveSelection = false) => {
    setLoadingDetail(true);
    try {
      const res = await apiGet<ProposalDetailResponseDto>(`/api/proposals/${proposalId}`);
      setDetail(res);
      if (!preserveSelection) {
        // Explicit per-listing selection: default to empty so owner actively chooses items (no implicit Approve All)
        setSelectedListingIds([]);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Gagal memuat detail proposal.");
    } finally {
      setLoadingDetail(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function initList() {
      try {
        const qs = statusFilter ? `?status=${statusFilter}&limit=30` : "?limit=30";
        const res = await apiGet<ListProposalsResponseDto>(`/api/proposals${qs}`);
        if (cancelled) return;
        setProposals(res.items);
        setSelectedId((prev) => {
          if (prev && res.items.some((p) => p.id === prev)) {
            return prev;
          }
          return initialProposalId ?? res.items[0]?.id ?? null;
        });
        setErrorMsg(null);
      } catch (err) {
        if (cancelled) return;
        setErrorMsg(err instanceof Error ? err.message : "Gagal memuat daftar persetujuan.");
      } finally {
        if (!cancelled) {
          setLoadingList(false);
        }
      }
    }
    void initList();
    return () => {
      cancelled = true;
    };
  }, [statusFilter, initialProposalId]);

  useEffect(() => {
    if (!selectedId) {
      return;
    }
    let cancelled = false;
    const id = selectedId;
    async function initDetail() {
      try {
        const res = await apiGet<ProposalDetailResponseDto>(`/api/proposals/${id}`);
        if (cancelled) return;
        setDetail(res);
        setSelectedListingIds([]);
      } catch (err) {
        if (cancelled) return;
        setErrorMsg(err instanceof Error ? err.message : "Gagal memuat detail proposal.");
      } finally {
        if (!cancelled) {
          setLoadingDetail(false);
        }
      }
    }
    void initDetail();
    return () => {
      cancelled = true;
    };
  }, [selectedId]);

  // Live poll while any execution is still active or awaiting reconciliation
  useEffect(() => {
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
    if (!detail) return;

    const hasInFlight = detail.executions.some(
      (ex) => ex.status === "QUEUED" || ex.status === "EXECUTING" || ex.status === "UNKNOWN",
    );
    if (!hasInFlight) return;

    pollRef.current = setInterval(() => {
      void loadDetail(detail.proposal.id, true);
    }, 2500);

    return () => {
      if (pollRef.current) {
        clearInterval(pollRef.current);
        pollRef.current = null;
      }
    };
  }, [detail, loadDetail]);

  function toggleListingSelection(listingId: string) {
    setSelectedListingIds((prev) =>
      prev.includes(listingId) ? prev.filter((id) => id !== listingId) : [...prev, listingId],
    );
  }

  async function handleApprove() {
    if (!detail || selectedListingIds.length === 0) {
      setErrorMsg("Pilih minimal 1 listing secara eksplisit sebelum menyetujui.");
      return;
    }
    setMutating(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await apiPost<ApproveProposalResponseDto>(
        `/api/proposals/${detail.proposal.id}/approve`,
        {
          version: detail.proposal.version,
          selectedListingIds,
        },
        { idempotencyKey: generateClientUuid() },
      );
      setNotice(
        `Usulan v${res.version} disetujui untuk ${res.selectedListingIds.length} listing. Eksekusi asinkron sedang dijalankan dan diverifikasi lewat read-back.`,
      );
      await Promise.all([loadList(), loadDetail(detail.proposal.id, true)]);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Persetujuan gagal diproses.");
    } finally {
      setMutating(false);
    }
  }

  async function handleReject() {
    if (!detail) return;
    setMutating(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await apiPost<RejectProposalResponseDto>(
        `/api/proposals/${detail.proposal.id}/reject`,
        { version: detail.proposal.version },
        { idempotencyKey: generateClientUuid() },
      );
      setNotice(
        `Usulan v${res.version} ditolak. Tidak ada perubahan yang dikirim ke toko dan reservasi listing telah dilepas.`,
      );
      await Promise.all([loadList(), loadDetail(detail.proposal.id, true)]);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Penolakan usulan gagal diproses.");
    } finally {
      setMutating(false);
    }
  }

  function openReviseModal() {
    if (!detail) return;
    const drafts: Record<string, string> = {};
    for (const item of detail.items) {
      drafts[item.listingId] = item.targetPrice;
    }
    setReviseDrafts(drafts);
    setReviseError(null);
    setReviseOpen(true);
  }

  async function handleReviseSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!detail) return;

    const changes: ReviseProposalRequest["changes"] = detail.items.map((item) => ({
      listingId: item.listingId,
      price: (reviseDrafts[item.listingId] ?? item.targetPrice).trim(),
    }));

    setMutating(true);
    setReviseError(null);
    try {
      const res = await apiPost<ReviseProposalResponseDto>(
        `/api/proposals/${detail.proposal.id}/revise`,
        {
          version: detail.proposal.version,
          changes,
        } satisfies ReviseProposalRequest,
        { idempotencyKey: generateClientUuid() },
      );
      setReviseOpen(false);
      setNotice(
        `Revisi atomik berhasil dibuat sebagai versi v${res.version}. Versi lama telah digantikan (SUPERSEDED) tanpa mengubah harga toko.`,
      );
      setSelectedId(res.newProposalId);
      await Promise.all([loadList(), loadDetail(res.newProposalId, false)]);
    } catch (err) {
      setReviseError(
        err instanceof Error
          ? err.message
          : "Revisi ditolak karena salah satu harga melanggar batas.",
      );
    } finally {
      setMutating(false);
    }
  }

  async function handleRetryExecution(execution: ProposalDetailExecutionDto) {
    if (!detail || !execution.canRetry) return;
    setMutating(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      await apiPost<RetryExecutionResponseDto>(
        `/api/executions/${execution.id}/retry`,
        { expectedAttempts: execution.attempts },
        { idempotencyKey: generateClientUuid() },
      );
      setNotice("Percobaan ulang eksekusi telah dimasukkan kembali ke antrean worker.");
      await loadDetail(detail.proposal.id, true);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Gagal mengulang eksekusi.");
    } finally {
      setMutating(false);
    }
  }

  async function handleAbandonExecution(execution: ProposalDetailExecutionDto) {
    if (!detail) return;
    setMutating(true);
    setErrorMsg(null);
    setNotice(null);
    try {
      await apiPost<AbandonExecutionResponseDto>(
        `/api/executions/${execution.id}/abandon`,
        { expectedAttempts: execution.attempts },
        { idempotencyKey: generateClientUuid() },
      );
      setNotice(
        "Retry untuk eksekusi gagal telah dihentikan dan reservasi listing dilepas tanpa mengubah harga toko.",
      );
      await loadDetail(detail.proposal.id, true);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Gagal menghentikan retry eksekusi.");
    } finally {
      setMutating(false);
    }
  }

  const isPending = detail?.proposal.status === "PENDING";

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-extrabold tracking-tight text-text-primary">
            Persetujuan &amp; Status Eksekusi
          </h1>
          <p className="mt-1 text-sm text-text-secondary">
            Tinjau daftar listing, perubahan harga, asumsi, dan risiko sebelum menyetujui. Pilih
            secara eksplisit listing mana yang ingin diubah — tidak ada perubahan otomatis.
          </p>
        </div>

        <button
          type="button"
          onClick={() => {
            void loadList();
            if (selectedId) void loadDetail(selectedId, true);
          }}
          className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-border-control/60 bg-surface-card px-3.5 py-2 text-xs font-semibold text-text-primary hover:bg-surface-canvas"
        >
          <RefreshCw className="h-4 w-4" aria-hidden="true" />
          <span>Muat ulang</span>
        </button>
      </div>

      {/* Status Filter Tabs */}
      <div
        className="flex flex-wrap items-center gap-2"
        role="tablist"
        aria-label="Filter status usulan"
      >
        {STATUS_TABS.map((tab) => {
          const active = statusFilter === tab.value;
          return (
            <button
              key={tab.value || "ALL"}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setStatusFilter(tab.value)}
              className={`min-h-[40px] rounded-xl border px-3.5 py-1.5 text-xs font-bold transition-colors ${
                active
                  ? "border-action-bg bg-action-bg text-on-action"
                  : "border-border-control/40 bg-surface-card text-text-secondary hover:text-text-primary"
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {notice && (
        <div
          role="status"
          className="flex items-center justify-between gap-3 rounded-2xl border border-status-ok/40 bg-status-ok/10 p-4 text-sm text-status-ok"
        >
          <div className="flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{notice}</span>
          </div>
          <button
            type="button"
            onClick={() => setNotice(null)}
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

      <div className="grid gap-6 lg:grid-cols-12">
        {/* Left List */}
        <section aria-label="Daftar usulan perubahan harga" className="space-y-2.5 lg:col-span-4">
          {loadingList ? (
            <p className="text-sm text-text-secondary">Memuat daftar usulan...</p>
          ) : proposals.length === 0 ? (
            <div className="rounded-[18px] border border-border-control/30 bg-surface-card p-5 text-sm text-text-secondary">
              Belum ada usulan harga untuk filter ini. Jalankan analisis di{" "}
              <Link href="/agent" className="font-bold text-text-primary underline">
                halaman Agent
              </Link>{" "}
              untuk menyiapkan usulan baru.
            </div>
          ) : (
            proposals.map((card) => {
              const badge = getProposalStatusPresentation(card.aggregateStatus);
              const isSelected = selectedId === card.id;
              return (
                <button
                  key={card.id}
                  type="button"
                  onClick={() => setSelectedId(card.id)}
                  className={`w-full rounded-[18px] border p-4 text-left transition ${
                    isSelected
                      ? "border-text-primary bg-surface-card ring-2 ring-text-primary/15"
                      : "border-border-control/30 bg-surface-card hover:border-border-control"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-extrabold text-text-primary">
                      Usulan v{card.version} · {card.itemCount} listing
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
                    Proyeksi:{" "}
                    <strong className="text-text-primary">
                      {formatIdr(card.summary.potentialMonthlyDelta, {
                        signed: true,
                        fallback: "Belum dihitung",
                      })}
                    </strong>
                  </p>
                  <p className="mt-1 text-[11px] text-text-secondary">
                    Dibuat: {formatDateTimeId(card.createdAt)} · Sumber: {card.source}
                  </p>
                </button>
              );
            })
          )}
        </section>

        {/* Right Detail */}
        <section
          aria-label="Detail usulan dan eksekusi"
          className="rounded-[18px] border border-border-control/30 bg-surface-card p-6 shadow-sm lg:col-span-8"
        >
          {loadingDetail && !detail ? (
            <p className="text-sm text-text-secondary">Memuat detail usulan...</p>
          ) : !detail ? (
            <p className="text-sm text-text-secondary">
              Pilih salah satu usulan di sebelah kiri untuk meninjau rincian harga, asumsi, dan
              status eksekusinya.
            </p>
          ) : (
            <div className="space-y-6">
              {/* Header */}
              <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border-control/20 pb-4">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="text-lg font-extrabold text-text-primary">
                      Usulan Harga v{detail.proposal.version}
                    </h2>
                    <span
                      className={`inline-flex rounded-lg border px-2.5 py-0.5 text-xs font-bold ${getBadgeClasses(
                        getProposalStatusPresentation(detail.summary.aggregateStatus).tone,
                      )}`}
                    >
                      {getProposalStatusPresentation(detail.summary.aggregateStatus).label}
                    </span>
                    <span className="rounded-lg border border-border-control/30 bg-surface-canvas px-2 py-0.5 text-xs text-text-secondary">
                      Epoch #{detail.proposal.resetEpoch}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-text-secondary">
                    Dibuat: {formatDateTimeId(detail.proposal.createdAt)} · Berlaku hingga:{" "}
                    <strong>{formatTimeRemaining(detail.proposal.expiresAt)}</strong> (
                    {formatDateTimeId(detail.proposal.expiresAt)})
                  </p>
                </div>

                <Link
                  href={`/riwayat?proposalId=${detail.proposal.id}`}
                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-border-control/60 px-3 py-1.5 text-xs font-semibold text-text-primary hover:bg-surface-canvas"
                >
                  <History className="h-4 w-4" aria-hidden="true" />
                  <span>Jejak Audit</span>
                </Link>
              </div>

              {/* Impact Summary */}
              <dl className="grid gap-3 sm:grid-cols-3">
                <div className="rounded-xl border border-border-control/20 bg-surface-canvas p-3">
                  <dt className="text-[11px] font-semibold text-text-secondary">Potensi Usulan</dt>
                  <dd className="mt-1 text-base font-extrabold text-text-primary">
                    {formatIdr(detail.summary.potentialMonthlyDelta, {
                      signed: true,
                      fallback: "Tidak tersedia",
                    })}
                  </dd>
                </div>
                <div className="rounded-xl border border-border-control/20 bg-surface-canvas p-3">
                  <dt className="text-[11px] font-semibold text-text-secondary">Disetujui</dt>
                  <dd className="mt-1 text-base font-extrabold text-text-primary">
                    {formatIdr(detail.summary.approvedMonthlyDelta, {
                      signed: true,
                      fallback: "Rp0",
                    })}
                  </dd>
                </div>
                <div className="rounded-xl border border-status-ok/35 bg-status-ok/5 p-3">
                  <dt className="text-[11px] font-semibold text-status-ok">Terbukti (Read-Back)</dt>
                  <dd className="mt-1 text-base font-extrabold text-status-ok">
                    {formatIdr(detail.summary.verifiedMonthlyDelta, {
                      signed: true,
                      fallback: "Rp0",
                    })}
                  </dd>
                </div>
              </dl>

              <p className="rounded-xl border border-border-control/20 bg-surface-canvas p-3 text-xs text-text-secondary">
                <strong>Simulasi sensitivitas:</strong> {detail.summary.disclaimer}
              </p>

              {/* Explicit Per-Listing Selection */}
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-bold text-text-primary">
                    Daftar Listing dalam Usulan ({detail.items.length})
                  </h3>
                  {isPending && (
                    <span className="text-xs font-semibold text-text-secondary">
                      Dipilih untuk disetujui: {selectedListingIds.length} dari{" "}
                      {detail.items.length}
                    </span>
                  )}
                </div>

                {isPending && (
                  <p className="rounded-xl border border-sky-700/25 bg-sky-50 p-3 text-xs text-sky-950">
                    <strong>Yang tidak berubah:</strong> Listing yang tidak Anda centang, stok
                    produk, deskripsi, dan produk lain di toko Anda tidak akan disentuh. Centang
                    satu per satu listing yang ingin Anda setujui.
                  </p>
                )}

                <ul className="space-y-3">
                  {detail.items.map((item) => {
                    const checked = selectedListingIds.includes(item.listingId);
                    const costBadge = getCostCompletenessPresentation(item.costCompleteness);
                    return (
                      <li
                        key={item.id}
                        className={`rounded-2xl border p-4 ${
                          item.stale
                            ? "border-danger/40 bg-danger/5"
                            : checked
                              ? "border-text-primary bg-surface-canvas"
                              : "border-border-control/25 bg-surface-canvas/50"
                        }`}
                      >
                        <div className="flex items-start gap-3">
                          {isPending && (
                            <input
                              id={`select-listing-${item.listingId}`}
                              type="checkbox"
                              checked={checked}
                              disabled={!item.canApprove || item.stale}
                              onChange={() => toggleListingSelection(item.listingId)}
                              aria-label={`Pilih ${item.product.name} di ${item.connection.displayName} untuk disetujui`}
                              className="mt-1 h-5 w-5 shrink-0 accent-text-primary"
                            />
                          )}
                          <div className="min-w-0 flex-1 space-y-2">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div>
                                <label
                                  htmlFor={
                                    isPending ? `select-listing-${item.listingId}` : undefined
                                  }
                                  className="text-sm font-bold text-text-primary"
                                >
                                  {item.product.name}
                                </label>
                                <p className="text-xs text-text-secondary">
                                  {item.connection.displayName} (
                                  {formatProviderLabel(item.connection.provider)}) · Mode:{" "}
                                  <code>{item.mode}</code> · Biaya v{item.costVersion}
                                </p>
                              </div>
                              <span
                                className={`inline-flex rounded-md border px-2 py-0.5 text-[11px] font-semibold ${getBadgeClasses(
                                  costBadge.tone,
                                )}`}
                              >
                                {costBadge.label}
                              </span>
                            </div>

                            <div className="flex flex-wrap items-center gap-3 text-sm">
                              <span className="font-semibold text-text-secondary">
                                {formatIdr(item.expectedPrice)}
                              </span>
                              <ArrowRight
                                className="h-4 w-4 text-text-primary"
                                aria-hidden="true"
                              />
                              <span className="text-base font-extrabold text-text-primary">
                                {formatIdr(item.targetPrice)}
                              </span>
                              <span className="text-xs text-text-secondary">
                                (Margin {formatPercentFromDecimalRate(item.currentMargin)} →{" "}
                                <strong className="text-text-primary">
                                  {formatPercentFromDecimalRate(item.targetMargin)}
                                </strong>
                                )
                              </span>
                            </div>

                            <div className="grid gap-2 text-xs text-text-secondary sm:grid-cols-3">
                              <div>
                                Untung/unit: {formatIdr(item.currentContribution, { signed: true })}{" "}
                                → {formatIdr(item.targetContribution, { signed: true })}
                              </div>
                              <div>
                                Potongan toko: {formatPercentFromDecimalRate(item.effectiveFeeRate)}
                              </div>
                              <div>
                                Proyeksi bulanan:{" "}
                                <strong className="text-text-primary">
                                  {formatIdr(item.monthlyDelta, {
                                    signed: true,
                                    fallback: "Volume belum tersedia",
                                  })}
                                </strong>
                              </div>
                            </div>

                            {item.riskScenarios.length > 0 && (
                              <div className="rounded-lg border border-border-control/20 bg-surface-card p-2.5 text-[11px] text-text-secondary">
                                <span className="font-bold text-text-primary">
                                  Simulasi risiko penurunan volume:
                                </span>{" "}
                                {item.riskScenarios
                                  .map((sc) => {
                                    const label =
                                      typeof sc.volumeDropLabel === "string" &&
                                      sc.volumeDropLabel.trim().length > 0
                                        ? sc.volumeDropLabel
                                        : typeof sc.volumeDropRate === "string"
                                          ? `Turun ${formatPercentFromDecimalRate(sc.volumeDropRate)}`
                                          : "Skenario";
                                    const rawDelta =
                                      typeof sc.scenarioMonthlyDelta === "string"
                                        ? sc.scenarioMonthlyDelta
                                        : typeof sc.monthlyDelta === "string"
                                          ? sc.monthlyDelta
                                          : null;
                                    const delta = formatIdr(rawDelta, {
                                      signed: true,
                                      fallback: "Tidak tersedia",
                                    });
                                    return `${label}: ${delta}`;
                                  })
                                  .join(" · ")}
                              </div>
                            )}

                            {item.stale && item.staleReasons.length > 0 && (
                              <div
                                role="alert"
                                className="rounded-lg border border-danger/35 bg-danger/10 p-2.5 text-xs text-danger"
                              >
                                <p className="font-bold">Snapshot tidak lagi segar (STALE):</p>
                                <ul className="mt-1 list-disc pl-4">
                                  {item.staleReasons.map((r) => (
                                    <li key={r}>{formatStaleReason(r)}</li>
                                  ))}
                                </ul>
                              </div>
                            )}
                          </div>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>

              {/* Decision Action Bar (PENDING only) */}
              {isPending && (
                <div className="flex flex-wrap items-center justify-end gap-3 border-t border-border-control/20 pt-4">
                  <button
                    type="button"
                    disabled={mutating}
                    onClick={() => void handleReject()}
                    className="min-h-[44px] rounded-xl border border-danger/60 px-4 py-2 text-xs font-bold text-danger hover:bg-danger/10 disabled:opacity-50"
                  >
                    Tolak Usulan
                  </button>
                  <button
                    type="button"
                    disabled={mutating}
                    onClick={openReviseModal}
                    className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-border-control bg-surface-card px-4 py-2 text-xs font-bold text-text-primary hover:bg-surface-canvas disabled:opacity-50"
                  >
                    <Edit3 className="h-4 w-4" aria-hidden="true" />
                    <span>Ubah Harga (Revisi)</span>
                  </button>
                  <button
                    type="button"
                    disabled={mutating || selectedListingIds.length === 0}
                    onClick={() => void handleApprove()}
                    className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-action-bg px-5 py-2 text-xs font-bold text-on-action hover:brightness-95 disabled:opacity-50"
                  >
                    {mutating && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
                    <span>Setujui Pilihan ({selectedListingIds.length} listing)</span>
                  </button>
                </div>
              )}

              {/* Execution Outcomes Panel */}
              {detail.executions.length > 0 && (
                <div className="space-y-3 border-t border-border-control/20 pt-5">
                  <h3 className="text-sm font-bold text-text-primary">
                    Hasil Eksekusi &amp; Verifikasi Read-Back ({detail.executions.length})
                  </h3>

                  <ul className="space-y-3">
                    {detail.executions.map((ex) => {
                      const exBadge = getExecutionStatusPresentation(ex.status);
                      const matchingItem = detail.items.find((i) => i.listingId === ex.listingId);
                      const isUnverified = ex.status === "UNVERIFIED" || ex.requiresReconciliation;

                      return (
                        <li
                          key={ex.id}
                          className={`rounded-2xl border p-4 ${
                            isUnverified
                              ? "border-danger/50 bg-danger/5"
                              : "border-border-control/25 bg-surface-canvas"
                          }`}
                        >
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <div>
                              <p className="text-sm font-bold text-text-primary">
                                {matchingItem?.product.name ?? ex.listingId}
                              </p>
                              <p className="text-xs text-text-secondary">
                                {matchingItem?.connection.displayName ?? "Toko"} · Percobaan:{" "}
                                {ex.attempts}/{ex.maxAttempts}
                              </p>
                            </div>
                            <span
                              className={`inline-flex rounded-lg border px-2.5 py-0.5 text-xs font-bold ${getBadgeClasses(
                                exBadge.tone,
                              )}`}
                            >
                              {exBadge.label}
                            </span>
                          </div>

                          <dl className="mt-3 grid gap-2 text-xs sm:grid-cols-3">
                            <div>
                              <dt className="text-text-secondary">Harga Awal → Target</dt>
                              <dd className="font-semibold text-text-primary">
                                {formatIdr(ex.expectedPrice)} → {formatIdr(ex.targetPrice)}
                              </dd>
                            </div>
                            <div>
                              <dt className="text-text-secondary">Harga Terbaca (Read-Back)</dt>
                              <dd className="font-bold text-text-primary">
                                {formatIdr(ex.observedPrice, { fallback: "Belum terkonfirmasi" })}
                              </dd>
                            </div>
                            <div>
                              <dt className="text-text-secondary">Waktu Verifikasi</dt>
                              <dd className="text-text-primary">
                                {formatDateTimeId(
                                  ex.verifiedAt ?? ex.finishedAt,
                                  "Sedang berjalan",
                                )}
                              </dd>
                            </div>
                          </dl>

                          {ex.lastErrorCode && (
                            <p className="mt-2 text-xs font-medium text-danger">
                              Kode gangguan: <code>{ex.lastErrorCode}</code>
                            </p>
                          )}

                          {ex.status === "UNKNOWN" && (
                            <p className="mt-2 rounded-lg border border-amber-700/35 bg-amber-100 p-2.5 text-xs text-amber-950">
                              Permintaan mengalami timeout ambigu. Worker sedang melakukan read-back
                              otomatis untuk memeriksa harga aktual di toko (retry tulis diblokir
                              demi mencegah penulisan ganda).
                            </p>
                          )}

                          {isUnverified && (
                            <div
                              role="alert"
                              className="mt-2 flex items-start gap-2 rounded-lg border border-danger/40 bg-danger/10 p-3 text-xs text-danger"
                            >
                              <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                              <div>
                                <p className="font-bold">Karantina UNVERIFIED — Retry Diblokir</p>
                                <p className="mt-0.5">
                                  Harga aktual di toko tidak dapat dipastikan hingga batas waktu
                                  verifikasi. Periksa harga langsung di toko dan lakukan
                                  sinkronisasi sebelum membuat usulan baru.
                                </p>
                              </div>
                            </div>
                          )}

                          <div className="mt-3 flex flex-wrap items-center gap-2">
                            {ex.canRetry && (
                              <button
                                type="button"
                                disabled={mutating}
                                onClick={() => void handleRetryExecution(ex)}
                                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl bg-action-bg px-3.5 py-1.5 text-xs font-bold text-on-action hover:brightness-95 disabled:opacity-50"
                              >
                                <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>Coba Lagi (Aman)</span>
                              </button>
                            )}
                            {ex.status === "FAILED" && ex.canRetry && (
                              <button
                                type="button"
                                disabled={mutating}
                                onClick={() => void handleAbandonExecution(ex)}
                                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-border-control bg-surface-card px-3.5 py-1.5 text-xs font-semibold text-text-primary hover:bg-surface-canvas disabled:opacity-50"
                              >
                                <Ban className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>Hentikan Retry</span>
                              </button>
                            )}
                            <Link
                              href={`/riwayat?executionId=${ex.id}`}
                              className="ml-auto text-xs font-semibold text-text-primary underline hover:no-underline"
                            >
                              Lihat bukti di Riwayat
                            </Link>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </div>
          )}
        </section>
      </div>

      {/* Atomic Multi-Listing Revise Modal */}
      {reviseOpen && detail && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="revise-modal-title"
        >
          <div className="max-h-[90vh] w-full max-w-xl overflow-y-auto rounded-[18px] border border-border-control/40 bg-surface-card p-6 shadow-xl">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 id="revise-modal-title" className="text-lg font-bold text-text-primary">
                  Ubah Harga Usulan (Revisi Atomik v{detail.proposal.version})
                </h2>
                <p className="mt-0.5 text-xs text-text-secondary">
                  Revisi berlaku serentak (all-or-nothing). Jika satu harga melanggar break-even
                  atau batas ±30%, seluruh revisi ditolak dan versi lama tetap utuh. Tidak ada harga
                  toko yang berubah saat revisi.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setReviseOpen(false)}
                disabled={mutating}
                className="inline-flex h-10 w-10 items-center justify-center rounded-lg border border-border-control/40 text-text-secondary hover:bg-surface-canvas"
                aria-label="Tutup dialog revisi"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <form onSubmit={(e) => void handleReviseSubmit(e)} className="mt-4 space-y-3">
              {detail.items.map((item) => (
                <div
                  key={item.listingId}
                  className="rounded-xl border border-border-control/25 bg-surface-canvas p-3.5"
                >
                  <label
                    htmlFor={`revise-price-${item.listingId}`}
                    className="block text-xs font-bold text-text-primary"
                  >
                    {item.product.name} ({item.connection.displayName})
                  </label>
                  <p className="text-[11px] text-text-secondary">
                    Harga awal: {formatIdr(item.expectedPrice)} · Target saat ini:{" "}
                    {formatIdr(item.targetPrice)}
                  </p>
                  <input
                    id={`revise-price-${item.listingId}`}
                    type="text"
                    inputMode="numeric"
                    required
                    value={reviseDrafts[item.listingId] ?? ""}
                    onChange={(e) =>
                      setReviseDrafts((prev) => ({
                        ...prev,
                        [item.listingId]: e.target.value,
                      }))
                    }
                    className="mt-2 min-h-[44px] w-full rounded-xl border border-border-control bg-surface-card px-3 text-sm text-text-primary"
                  />
                </div>
              ))}

              {reviseError && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-xl border border-danger/40 bg-danger/10 p-3 text-xs text-danger"
                >
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                  <span>{reviseError}</span>
                </div>
              )}

              <div className="flex items-center justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setReviseOpen(false)}
                  disabled={mutating}
                  className="min-h-[44px] rounded-xl border border-border-control px-4 py-2 text-xs font-semibold text-text-primary hover:bg-surface-canvas"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  disabled={mutating}
                  className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-action-bg px-5 py-2 text-xs font-bold text-on-action hover:brightness-95 disabled:opacity-50"
                >
                  {mutating && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
                  <span>Simpan Revisi Versi Baru</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

export default function PersetujuanPage() {
  return (
    <Suspense
      fallback={<p className="text-sm text-text-secondary">Memuat halaman Persetujuan...</p>}
    >
      <PersetujuanPageContent />
    </Suspense>
  );
}
