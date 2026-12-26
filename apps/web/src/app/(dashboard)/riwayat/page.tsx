"use client";

import type { ActivityCategory, ActivityItemDto, ListActivityResponseDto } from "@carilaba/domain";
import { AlertTriangle, ArrowRight, ExternalLink, RefreshCw } from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useState } from "react";

import { apiGet } from "@/lib/ui/api-client";
import {
  formatDateTimeId,
  formatIdr,
  getBadgeClasses,
  getExecutionStatusPresentation,
} from "@/lib/ui/format";

const CATEGORY_TABS: { readonly value: ActivityCategory | ""; readonly label: string }[] = [
  { value: "", label: "Semua" },
  { value: "AGENT", label: "Agent" },
  { value: "DECISION", label: "Keputusan" },
  { value: "EXECUTION", label: "Eksekusi" },
  { value: "CATALOG", label: "Katalog" },
  { value: "SYSTEM", label: "Sistem" },
];

function RiwayatPageContent() {
  const searchParams = useSearchParams();
  const proposalIdParam = searchParams.get("proposalId");
  const executionIdParam = searchParams.get("executionId");
  const agentRunIdParam = searchParams.get("agentRunId");

  const [category, setCategory] = useState<ActivityCategory | "">("");
  const [epochFilter, setEpochFilter] = useState("");
  const [items, setItems] = useState<ActivityItemDto[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [asOf, setAsOf] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const buildQuery = useCallback(
    (cursor?: string | null) => {
      const params = new URLSearchParams();
      params.set("limit", "30");
      if (category) params.set("category", category);
      if (epochFilter.trim() && /^\d+$/.test(epochFilter.trim())) {
        params.set("resetEpoch", epochFilter.trim());
      }
      if (proposalIdParam) params.set("proposalId", proposalIdParam);
      if (executionIdParam) params.set("executionId", executionIdParam);
      if (agentRunIdParam) params.set("agentRunId", agentRunIdParam);
      if (cursor) params.set("cursor", cursor);
      return params.toString();
    },
    [category, epochFilter, proposalIdParam, executionIdParam, agentRunIdParam],
  );

  const loadInitial = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await apiGet<ListActivityResponseDto>(`/api/activity?${buildQuery()}`);
      setItems(res.items);
      setNextCursor(res.nextCursor);
      setAsOf(res.asOf);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Gagal memuat kronologi Riwayat.");
    } finally {
      setLoading(false);
    }
  }, [buildQuery]);

  useEffect(() => {
    let cancelled = false;
    async function init() {
      try {
        const res = await apiGet<ListActivityResponseDto>(`/api/activity?${buildQuery()}`);
        if (cancelled) return;
        setItems(res.items);
        setNextCursor(res.nextCursor);
        setAsOf(res.asOf);
        setErrorMsg(null);
      } catch (err) {
        if (cancelled) return;
        setErrorMsg(err instanceof Error ? err.message : "Gagal memuat kronologi Riwayat.");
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
  }, [buildQuery]);

  async function handleLoadMore() {
    if (!nextCursor) return;
    setLoadingMore(true);
    setErrorMsg(null);
    try {
      const res = await apiGet<ListActivityResponseDto>(`/api/activity?${buildQuery(nextCursor)}`);
      setItems((prev) => [...prev, ...res.items]);
      setNextCursor(res.nextCursor);
      setAsOf(res.asOf);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Gagal memuat halaman berikutnya.");
    } finally {
      setLoadingMore(false);
    }
  }

  const hasDeepFilter = Boolean(proposalIdParam || executionIdParam || agentRunIdParam);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-extrabold tracking-tight text-text-primary">
            Riwayat &amp; Jejak Audit
          </h1>
          <p className="mt-1 text-sm text-text-secondary">
            Kronologi lengkap lintas epoch dari analisis Agent, keputusan persetujuan, eksekusi
            worker, hingga bukti read-back harga toko (tanpa menampilkan rahasia atau PII).
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {asOf && (
            <span className="rounded-lg border border-border-control/30 bg-surface-card px-2.5 py-1 text-xs text-text-secondary">
              Per {formatDateTimeId(asOf)}
            </span>
          )}
          <button
            type="button"
            onClick={() => void loadInitial()}
            disabled={loading}
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-border-control/60 bg-surface-card px-3.5 py-2 text-xs font-semibold text-text-primary hover:bg-surface-canvas disabled:opacity-50"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
            <span>Muat ulang</span>
          </button>
        </div>
      </div>

      {/* Category Tabs + Epoch Filter */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-[18px] border border-border-control/30 bg-surface-card p-4">
        <div
          className="flex flex-wrap items-center gap-2"
          role="tablist"
          aria-label="Filter kategori riwayat"
        >
          {CATEGORY_TABS.map((tab) => {
            const active = category === tab.value;
            return (
              <button
                key={tab.value || "ALL"}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setCategory(tab.value)}
                className={`min-h-[40px] rounded-xl border px-3.5 py-1.5 text-xs font-bold transition-colors ${
                  active
                    ? "border-action-bg bg-action-bg text-on-action"
                    : "border-border-control/40 bg-surface-canvas text-text-secondary hover:text-text-primary"
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-2">
          <label htmlFor="riwayat-epoch" className="text-xs font-semibold text-text-secondary">
            Filter Epoch:
          </label>
          <input
            id="riwayat-epoch"
            type="text"
            inputMode="numeric"
            value={epochFilter}
            onChange={(e) => setEpochFilter(e.target.value)}
            placeholder="Semua"
            className="min-h-[40px] w-24 rounded-xl border border-border-control bg-surface-card px-2.5 text-xs text-text-primary"
          />
        </div>
      </div>

      {hasDeepFilter && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-sky-700/30 bg-sky-50 px-4 py-2.5 text-xs text-sky-950">
          <span>
            Menampilkan jejak khusus untuk {proposalIdParam ? `Proposal ${proposalIdParam}` : ""}
            {executionIdParam ? `Eksekusi ${executionIdParam}` : ""}
            {agentRunIdParam ? `Agent Run ${agentRunIdParam}` : ""}
          </span>
          <Link href="/riwayat" className="font-bold underline">
            Hapus filter tautan
          </Link>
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
        <p className="text-sm text-text-secondary">Memuat catatan riwayat...</p>
      ) : items.length === 0 ? (
        <div className="rounded-[18px] border border-border-control/30 bg-surface-card p-8 text-center text-sm text-text-secondary">
          Belum ada catatan aktivitas yang cocok dengan filter ini.
        </div>
      ) : (
        <div className="space-y-3">
          <ol className="space-y-3">
            {items.map((item) => {
              const ev = item.evidence;
              const hasEvidence = Boolean(
                ev.expectedPrice ||
                ev.targetPrice ||
                ev.observedPrice ||
                ev.providerRequestId ||
                ev.executionStatus ||
                ev.errorCode,
              );
              const exBadge = ev.executionStatus
                ? getExecutionStatusPresentation(ev.executionStatus)
                : null;

              return (
                <li
                  key={item.id}
                  className="rounded-[18px] border border-border-control/30 bg-surface-card p-4 shadow-xs"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <p className="text-sm font-bold text-text-primary">{item.summary}</p>
                      <p className="mt-0.5 text-xs text-text-secondary">
                        Aktor: <strong className="text-text-primary">{item.actor.label}</strong> ·
                        Entitas: <code>{item.entity.entityType}</code> · Event:{" "}
                        <code>{item.eventType}</code>
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
                      <span className="rounded-md border border-border-control/30 bg-surface-canvas px-2 py-0.5 font-semibold text-text-secondary">
                        Epoch #{item.resetEpoch}
                      </span>
                      {exBadge && (
                        <span
                          className={`rounded-md border px-2 py-0.5 font-bold ${getBadgeClasses(
                            exBadge.tone,
                          )}`}
                        >
                          {exBadge.label}
                        </span>
                      )}
                      <time dateTime={item.createdAt} className="text-text-secondary">
                        {formatDateTimeId(item.createdAt)}
                      </time>
                    </div>
                  </div>

                  {hasEvidence && (
                    <div className="mt-3 rounded-xl border border-border-control/20 bg-surface-canvas p-3 text-xs">
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                        {(ev.expectedPrice || ev.targetPrice) && (
                          <span className="inline-flex items-center gap-1 font-semibold text-text-primary">
                            {formatIdr(ev.expectedPrice, { fallback: "—" })}
                            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                            {formatIdr(ev.targetPrice, { fallback: "—" })}
                          </span>
                        )}
                        {ev.observedPrice && (
                          <span>
                            Read-back:{" "}
                            <strong className="text-status-ok">
                              {formatIdr(ev.observedPrice)}
                            </strong>
                          </span>
                        )}
                        {ev.readBackAt && (
                          <span className="text-text-secondary">
                            Terbaca: {formatDateTimeId(ev.readBackAt)}
                          </span>
                        )}
                        {ev.attempts !== null && (
                          <span className="text-text-secondary">Percobaan: #{ev.attempts}</span>
                        )}
                        {ev.providerRequestId && (
                          <span className="text-text-secondary">
                            Ref Toko: <code>{ev.providerRequestId}</code>
                          </span>
                        )}
                        {ev.errorCode && (
                          <span className="font-semibold text-danger">
                            Error: <code>{ev.errorCode}</code>
                          </span>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Traceability Links */}
                  <div className="mt-3 flex flex-wrap items-center gap-3 text-[11px] text-text-secondary">
                    {item.correlationId && (
                      <span>
                        Correlation ID: <code>{item.correlationId}</code>
                      </span>
                    )}
                    {item.links.proposalId && (
                      <Link
                        href={`/persetujuan?proposalId=${item.links.proposalId}`}
                        className="inline-flex items-center gap-1 font-bold text-text-primary underline hover:no-underline"
                      >
                        <span>
                          Lihat Proposal
                          {item.links.proposalVersion ? ` v${item.links.proposalVersion}` : ""}
                        </span>
                        <ExternalLink className="h-3 w-3" aria-hidden="true" />
                      </Link>
                    )}
                    {item.links.agentRunId && (
                      <Link
                        href={`/agent?runId=${item.links.agentRunId}`}
                        className="inline-flex items-center gap-1 font-bold text-text-primary underline hover:no-underline"
                      >
                        <span>Lihat Agent Run</span>
                        <ExternalLink className="h-3 w-3" aria-hidden="true" />
                      </Link>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>

          {nextCursor && (
            <div className="flex justify-center pt-2">
              <button
                type="button"
                disabled={loadingMore}
                onClick={() => void handleLoadMore()}
                className="min-h-[44px] rounded-xl border border-border-control bg-surface-card px-5 py-2 text-xs font-bold text-text-primary hover:bg-surface-canvas disabled:opacity-50"
              >
                {loadingMore ? "Memuat..." : "Muat aktivitas lebih lama"}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default function RiwayatPage() {
  return (
    <Suspense fallback={<p className="text-sm text-text-secondary">Memuat halaman Riwayat...</p>}>
      <RiwayatPageContent />
    </Suspense>
  );
}
