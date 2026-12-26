"use client";

import type {
  AgentClarificationOption,
  AgentEventDto,
  AgentMode,
  AgentRunStatus,
  CreateAgentRunRequest,
  CreateAgentRunResponseDto,
  ListAgentRunEventsResponseDto,
  MarginReviewAction,
  UpdateGeminiConsentResponseDto,
} from "@carilaba/domain";
import { GEMINI_CONSENT_POLICY_VERSION, PINNED_GEMINI_MODEL_ID } from "@carilaba/domain";
import {
  AlertTriangle,
  ArrowRight,
  Bot,
  CheckCircle2,
  HelpCircle,
  Loader2,
  Send,
  Shield,
  Sparkles,
  Wrench,
} from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useRef, useState, type FormEvent } from "react";

import { useSession } from "@/components/ui/session-provider";
import { ApiClientError, apiGet, apiPost, generateClientUuid } from "@/lib/ui/api-client";
import { formatDateTimeId, formatTimeRemaining, getBadgeClasses } from "@/lib/ui/format";

const TASK_CARDS: {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly message: string;
  readonly action: MarginReviewAction;
  readonly maxMarginPct: string;
  readonly targetMarginPct?: string;
}[] = [
  {
    id: "check-low-margin",
    title: "Cek produk margin tipis",
    subtitle: "Analisis deterministik daftar listing bermargin ≤ 10% tanpa membuat usulan harga.",
    message: "Tolong cek produk dengan margin tipis di bawah 10%.",
    action: "ANALYSIS_ONLY",
    maxMarginPct: "0.10",
  },
  {
    id: "recommend-15",
    title: "Simulasi target margin 15%",
    subtitle: "Hitung rekomendasi harga dan sensitivitas volume tanpa membuat proposal dulu.",
    message: "Hitung rekomendasi harga untuk produk margin tipis ke target margin 15%.",
    action: "RECOMMEND",
    maxMarginPct: "0.10",
    targetMarginPct: "0.15",
  },
  {
    id: "propose-15",
    title: "Siapkan usulan perbaikan margin",
    subtitle: "Buat proposal resmi ke halaman Persetujuan (tidak mengubah harga toko otomatis).",
    message: "Siapkan usulan perbaikan harga untuk produk margin tipis ke target margin 15%.",
    action: "PROPOSE",
    maxMarginPct: "0.10",
    targetMarginPct: "0.15",
  },
];

function formatFactLabel(key: string): string {
  const map: Record<string, string> = {
    workflowConfigId: "Konfigurasi Workflow",
    maxMarginPct: "Ambang Margin Tipis",
    targetMarginPct: "Target Margin",
    lowMarginCount: "Listing Margin Tipis",
    evaluatedCount: "Listing Dianalisis",
    excludedIncompleteCostCount: "Dikecualikan (Biaya Belum Lengkap)",
    recommendationCount: "Rekomendasi Dihitung",
    proposalId: "ID Usulan",
    proposalVersion: "Versi Usulan",
    persistedRecommendations: "Rekomendasi Tersimpan",
    analysisSummaryComplete: "Ringkasan Lengkap",
  };
  return map[key] ?? key.replace(/([A-Z])/g, " $1").trim();
}

function formatHumanFactValue(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "boolean") {
    return value ? "Ya" : "Tidak";
  }
  if (typeof value === "string" || typeof value === "number") {
    return String(value);
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return "0 item";
    }
    if (value.every((entry) => typeof entry === "string" || typeof entry === "number")) {
      return (
        value.slice(0, 5).join(", ") + (value.length > 5 ? ` (+${value.length - 5} lainnya)` : "")
      );
    }
    return `${value.length} item tervalidasi backend`;
  }
  if (typeof value === "object") {
    const keys = Object.keys(value as Record<string, unknown>);
    return keys.length > 0 ? `${keys.length} atribut terverifikasi` : null;
  }
  return null;
}

function isPollingActiveStatus(status: AgentRunStatus | null): boolean {
  return status === "QUEUED" || status === "RUNNING";
}

function AgentPageContent() {
  const searchParams = useSearchParams();
  const initialRunId = searchParams.get("runId");
  const initialWorkflow = searchParams.get("workflow");

  const { session, refreshSession } = useSession();
  const consentGranted = session?.membership.geminiConsent.granted ?? false;

  const [mode, setMode] = useState<AgentMode>("FIXED");
  const [message, setMessage] = useState(
    initialWorkflow === "margin_review"
      ? "Tolong cek produk dengan margin tipis di bawah 10% dan siapkan usulan target margin 15%."
      : "",
  );
  const [workflowAction, setWorkflowAction] = useState<MarginReviewAction>(
    initialWorkflow === "margin_review" ? "PROPOSE" : "ANALYSIS_ONLY",
  );
  const [maxMarginInput, setMaxMarginInput] = useState("0.10");
  const [targetMarginInput, setTargetMarginInput] = useState("0.15");

  const [activeRunId, setActiveRunId] = useState<string | null>(initialRunId);
  const [runStatus, setRunStatus] = useState<AgentRunStatus | null>(null);
  const [events, setEvents] = useState<AgentEventDto[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [updatingConsent, setUpdatingConsent] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [offerFixedFallback, setOfferFixedFallback] = useState(false);

  const nextSeqRef = useRef(0);
  const pollingRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const stopPolling = useCallback(() => {
    if (pollingRef.current) {
      clearInterval(pollingRef.current);
      pollingRef.current = null;
    }
  }, []);

  const pollRunEvents = useCallback(
    async (runId: string) => {
      try {
        const res = await apiGet<ListAgentRunEventsResponseDto>(
          `/api/agent/runs/${runId}/events?after=${nextSeqRef.current}&limit=50`,
        );
        setRunStatus(res.status);
        if (res.events.length > 0) {
          setEvents((prev) => {
            const existingIds = new Set(prev.map((e) => e.eventId));
            const merged = [...prev];
            for (const ev of res.events) {
              if (!existingIds.has(ev.eventId)) {
                merged.push(ev);
              }
            }
            merged.sort((a, b) => a.seq - b.seq);
            return merged;
          });
          nextSeqRef.current = res.nextSeq;
        }
        if (!isPollingActiveStatus(res.status) && !res.hasMore) {
          stopPolling();
        }
      } catch (err) {
        stopPolling();
        setErrorMsg(err instanceof Error ? err.message : "Gagal memuat perkembangan Agent.");
      }
    },
    [stopPolling],
  );

  useEffect(() => {
    if (!activeRunId) {
      return;
    }
    stopPolling();
    nextSeqRef.current = 0;

    let cancelled = false;
    const runId = activeRunId;

    const runPoll = async () => {
      if (cancelled) return;
      await pollRunEvents(runId);
    };

    void runPoll();
    pollingRef.current = setInterval(() => {
      void runPoll();
    }, 900);

    return () => {
      cancelled = true;
      stopPolling();
    };
  }, [activeRunId, pollRunEvents, stopPolling]);

  async function submitRun(requestBody: CreateAgentRunRequest) {
    setSubmitting(true);
    setErrorMsg(null);
    setOfferFixedFallback(false);
    try {
      const accepted = await apiPost<CreateAgentRunResponseDto>("/api/agent/runs", requestBody, {
        idempotencyKey: generateClientUuid(),
      });
      nextSeqRef.current = 0;
      setEvents([]);
      setActiveRunId(accepted.runId);
      setRunStatus(accepted.status);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setErrorMsg(err.message);
        if (
          err.code === "CONSENT_REQUIRED" ||
          err.code === "BUDGET_LIMIT" ||
          err.code === "MODEL_UNAVAILABLE" ||
          err.code === "PROVIDER_TIMEOUT" ||
          err.code === "RATE_LIMITED"
        ) {
          setOfferFixedFallback(true);
        }
      } else {
        setErrorMsg("Gagal memulai analisis Agent. Silakan coba lagi.");
      }
    } finally {
      setSubmitting(false);
    }
  }

  async function handleFormSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = message.trim();
    if (!trimmed) {
      setErrorMsg("Tuliskan pertanyaan atau pilih salah satu kartu tugas di atas.");
      return;
    }

    if (mode === "FIXED") {
      const workflow: CreateAgentRunRequest["workflow"] = {
        type: "margin_review",
        action: workflowAction,
        maxMarginPct: maxMarginInput,
        ...(workflowAction !== "ANALYSIS_ONLY" ? { targetMarginPct: targetMarginInput } : {}),
      };
      await submitRun({ message: trimmed, mode: "FIXED", workflow });
    } else {
      await submitRun({ message: trimmed, mode: "AGENT" });
    }
  }

  async function handleTaskCardClick(card: (typeof TASK_CARDS)[number]) {
    setMode("FIXED");
    setMessage(card.message);
    setWorkflowAction(card.action);
    setMaxMarginInput(card.maxMarginPct);
    if (card.targetMarginPct) {
      setTargetMarginInput(card.targetMarginPct);
    }
    await submitRun({
      message: card.message,
      mode: "FIXED",
      workflow: {
        type: "margin_review",
        action: card.action,
        maxMarginPct: card.maxMarginPct,
        ...(card.targetMarginPct ? { targetMarginPct: card.targetMarginPct } : {}),
      },
    });
  }

  async function handleClarificationSelect(
    requiresReplyToRunId: string,
    option: AgentClarificationOption,
  ) {
    const workflow: CreateAgentRunRequest["workflow"] = {
      type: "margin_review",
      action: workflowAction,
      replyToRunId: requiresReplyToRunId,
      ...(option.kind === "listing" ? { listingIds: [option.id] } : {}),
      ...(option.kind === "product" ? { productId: option.id } : {}),
      ...(option.kind === "connection" ? { connectionId: option.id } : {}),
    };
    await submitRun({
      message: `Saya pilih: ${option.label}`,
      mode: "FIXED",
      workflow,
    });
  }

  async function handleToggleConsent(nextGranted: boolean) {
    setUpdatingConsent(true);
    setErrorMsg(null);
    try {
      await apiPost<UpdateGeminiConsentResponseDto>("/api/consent", { gemini: nextGranted });
      await refreshSession();
      if (!nextGranted && mode === "AGENT") {
        setMode("FIXED");
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Gagal memperbarui izin Gemini AI.");
    } finally {
      setUpdatingConsent(false);
    }
  }

  async function handleFallbackToFixed() {
    setMode("FIXED");
    setOfferFixedFallback(false);
    const trimmed = message.trim() || "Tolong cek produk dengan margin tipis di bawah 10%.";
    await submitRun({
      message: trimmed,
      mode: "FIXED",
      workflow: {
        type: "margin_review",
        action: workflowAction,
        maxMarginPct: maxMarginInput,
        ...(workflowAction !== "ANALYSIS_ONLY" ? { targetMarginPct: targetMarginInput } : {}),
      },
    });
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-extrabold tracking-tight text-text-primary">
            Agent Operasi CariLaba
          </h1>
          <p className="mt-1 text-sm text-text-secondary">
            Analisis margin berbasis angka backend dan siapkan usulan perbaikan harga. Agent tidak
            pernah mengubah harga toko secara langsung — semua eksekusi wajib melalui Persetujuan.
          </p>
        </div>

        <div className="rounded-2xl border border-border-control/30 bg-surface-card p-3.5 text-xs">
          <div className="flex items-center justify-between gap-4">
            <div className="flex items-center gap-2">
              <Shield className="h-4 w-4 text-status-ok" aria-hidden="true" />
              <div>
                <p className="font-bold text-text-primary">Izin AI Gemini (Mode AGENT)</p>
                <p className="text-[11px] text-text-secondary">
                  Model dipatok: <code>{PINNED_GEMINI_MODEL_ID}</code> · Kebijakan{" "}
                  {GEMINI_CONSENT_POLICY_VERSION}
                </p>
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={consentGranted}
              disabled={updatingConsent}
              onClick={() => void handleToggleConsent(!consentGranted)}
              className={`min-h-[38px] rounded-xl border px-3 py-1.5 text-xs font-bold transition-colors disabled:opacity-50 ${
                consentGranted
                  ? "border-status-ok bg-status-ok/15 text-status-ok"
                  : "border-border-control bg-surface-canvas text-text-primary"
              }`}
            >
              {updatingConsent
                ? "Menyimpan..."
                : consentGranted
                  ? "Aktif (Cabut)"
                  : "Nonaktif (Izinkan)"}
            </button>
          </div>
          <p className="mt-1.5 text-[11px] text-text-secondary">
            Mode Terpandu (FIXED) berjalan deterministik tanpa LLM dan tetap berfungsi penuh walau
            izin Gemini nonaktif.
          </p>
        </div>
      </div>

      {/* Guided Task Cards */}
      <section aria-labelledby="task-cards-heading">
        <h2 id="task-cards-heading" className="text-sm font-bold text-text-primary">
          Tugas Cepat Terpandu (Mode FIXED Deterministik)
        </h2>
        <div className="mt-2.5 grid gap-3 md:grid-cols-3">
          {TASK_CARDS.map((card) => (
            <button
              key={card.id}
              type="button"
              disabled={submitting}
              onClick={() => void handleTaskCardClick(card)}
              className="flex flex-col justify-between rounded-[18px] border border-border-control/30 bg-surface-card p-4 text-left transition hover:border-text-primary/50 hover:bg-surface-card/90 disabled:opacity-60"
            >
              <div>
                <span className="inline-flex items-center gap-1 rounded-md bg-action-bg/20 px-2 py-0.5 text-[11px] font-bold text-text-primary">
                  <Sparkles className="h-3 w-3" aria-hidden="true" />
                  {card.action}
                </span>
                <h3 className="mt-2 text-sm font-bold text-text-primary">{card.title}</h3>
                <p className="mt-1 text-xs text-text-secondary">{card.subtitle}</p>
              </div>
              <span className="mt-3 inline-flex items-center gap-1 text-xs font-bold text-text-primary">
                Jalankan <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
              </span>
            </button>
          ))}
        </div>
      </section>

      {/* Run Composer */}
      <section
        aria-labelledby="composer-heading"
        className="rounded-[18px] border border-border-control/30 bg-surface-card p-5 shadow-sm"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="composer-heading" className="text-sm font-bold text-text-primary">
            Kirim Instruksi ke Agent
          </h2>
          <div className="inline-flex rounded-xl border border-border-control/40 bg-surface-canvas p-1 text-xs">
            <button
              type="button"
              onClick={() => setMode("FIXED")}
              aria-pressed={mode === "FIXED"}
              className={`min-h-[36px] rounded-lg px-3 py-1 font-bold ${
                mode === "FIXED"
                  ? "bg-action-bg text-on-action"
                  : "text-text-secondary hover:text-text-primary"
              }`}
            >
              Mode FIXED (Tanpa AI)
            </button>
            <button
              type="button"
              onClick={() => setMode("AGENT")}
              aria-pressed={mode === "AGENT"}
              className={`min-h-[36px] rounded-lg px-3 py-1 font-bold ${
                mode === "AGENT"
                  ? "bg-action-bg text-on-action"
                  : "text-text-secondary hover:text-text-primary"
              }`}
            >
              Mode AGENT (Gemini)
            </button>
          </div>
        </div>

        <form onSubmit={(e) => void handleFormSubmit(e)} className="mt-4 space-y-4">
          {mode === "FIXED" && (
            <div className="grid gap-3 rounded-xl border border-border-control/20 bg-surface-canvas p-3.5 sm:grid-cols-3">
              <div>
                <label
                  htmlFor="wf-action"
                  className="block text-xs font-semibold text-text-secondary"
                >
                  Langkah Workflow
                </label>
                <select
                  id="wf-action"
                  value={workflowAction}
                  onChange={(e) => setWorkflowAction(e.target.value as MarginReviewAction)}
                  className="mt-1 min-h-[42px] w-full rounded-xl border border-border-control bg-surface-card px-2.5 text-xs text-text-primary"
                >
                  <option value="ANALYSIS_ONLY">Analisis Margin Saja (ANALYSIS_ONLY)</option>
                  <option value="RECOMMEND">Hitung Rekomendasi (RECOMMEND)</option>
                  <option value="PROPOSE">Buat Proposal Resmi (PROPOSE)</option>
                </select>
              </div>
              <div>
                <label
                  htmlFor="wf-max-margin"
                  className="block text-xs font-semibold text-text-secondary"
                >
                  Ambang Margin Tipis (Desimal, mis. 0.10 = 10%)
                </label>
                <input
                  id="wf-max-margin"
                  type="text"
                  value={maxMarginInput}
                  onChange={(e) => setMaxMarginInput(e.target.value)}
                  className="mt-1 min-h-[42px] w-full rounded-xl border border-border-control bg-surface-card px-3 text-xs text-text-primary"
                />
              </div>
              {workflowAction !== "ANALYSIS_ONLY" && (
                <div>
                  <label
                    htmlFor="wf-target-margin"
                    className="block text-xs font-semibold text-text-secondary"
                  >
                    Target Margin (Desimal, mis. 0.15 = 15%)
                  </label>
                  <input
                    id="wf-target-margin"
                    type="text"
                    value={targetMarginInput}
                    onChange={(e) => setTargetMarginInput(e.target.value)}
                    className="mt-1 min-h-[42px] w-full rounded-xl border border-border-control bg-surface-card px-3 text-xs text-text-primary"
                  />
                </div>
              )}
            </div>
          )}

          {mode === "AGENT" && !consentGranted && (
            <div
              role="note"
              className="rounded-xl border border-amber-700/35 bg-amber-100 p-3 text-xs text-amber-950"
            >
              Izin Gemini AI belum diaktifkan. Jika Anda mengirim permintaan dalam Mode AGENT tanpa
              izin, backend akan menolaknya secara tegas (<code>403 CONSENT_REQUIRED</code>) tanpa
              diam-diam menurunkan mode. Aktifkan izin di kanan atas atau gunakan Mode FIXED.
            </div>
          )}

          <div>
            <label
              htmlFor="agent-message"
              className="block text-xs font-semibold text-text-secondary"
            >
              Instruksi / Pertanyaan Anda
            </label>
            <textarea
              id="agent-message"
              rows={3}
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              placeholder="Contoh: Cek produk yang margin kontribusinya di bawah 10% dan buat usulan target margin 15%..."
              className="mt-1 w-full rounded-xl border border-border-control bg-surface-card p-3 text-sm text-text-primary"
            />
          </div>

          {errorMsg && (
            <div
              role="alert"
              className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-danger/40 bg-danger/10 p-3.5 text-xs text-danger"
            >
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{errorMsg}</span>
              </div>
              {offerFixedFallback && (
                <button
                  type="button"
                  onClick={() => void handleFallbackToFixed()}
                  className="min-h-[38px] rounded-lg border border-danger bg-surface-card px-3 py-1 font-bold text-danger hover:bg-surface-canvas"
                >
                  Lanjutkan dengan Mode FIXED (Tanpa AI)
                </button>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3">
            <span className="text-xs text-text-secondary">
              Pengingat: mengetik &quot;Setuju&quot; di chat tidak akan mengeksekusi perubahan
              harga. Persetujuan resmi hanya melalui tombol di halaman Persetujuan.
            </span>
            <button
              type="submit"
              disabled={submitting}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-action-bg px-5 py-2.5 text-sm font-bold text-on-action hover:brightness-95 disabled:opacity-50"
            >
              {submitting ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <Send className="h-4 w-4" aria-hidden="true" />
              )}
              <span>{submitting ? "Mengirim..." : `Jalankan (${mode})`}</span>
            </button>
          </div>
        </form>
      </section>

      {/* Run Event Stream */}
      {activeRunId && (
        <section
          aria-labelledby="events-heading"
          aria-live="polite"
          className="rounded-[18px] border border-border-control/30 bg-surface-card p-5 shadow-sm"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-control/20 pb-3">
            <div className="flex items-center gap-2">
              <Bot className="h-5 w-5 text-text-primary" aria-hidden="true" />
              <div>
                <h2 id="events-heading" className="text-base font-bold text-text-primary">
                  Hasil &amp; Progres Agent
                </h2>
                <p className="text-[11px] text-text-secondary">Run ID: {activeRunId}</p>
              </div>
            </div>
            {runStatus && (
              <span
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-bold ${getBadgeClasses(
                  runStatus === "COMPLETED"
                    ? "ok"
                    : runStatus === "FAILED"
                      ? "danger"
                      : runStatus === "WAITING_CLARIFICATION"
                        ? "warn"
                        : "info",
                )}`}
              >
                {isPollingActiveStatus(runStatus) && (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                )}
                <span>{runStatus}</span>
              </span>
            )}
          </div>

          {events.length === 0 ? (
            <p className="mt-4 text-sm text-text-secondary">Menunggu event dari backend Agent...</p>
          ) : (
            <ol className="mt-4 space-y-3">
              {events.map((event) => {
                const payload = event.payload;
                if (payload.type === "progress") {
                  return (
                    <li
                      key={event.eventId}
                      className="flex items-start gap-2.5 rounded-xl border border-border-control/20 bg-surface-canvas px-3.5 py-2.5 text-xs"
                    >
                      <Wrench
                        className="mt-0.5 h-4 w-4 shrink-0 text-text-secondary"
                        aria-hidden="true"
                      />
                      <div className="flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-bold uppercase text-text-primary">
                            {payload.stage}
                            {payload.toolName ? ` · ${payload.toolName}` : ""}
                          </span>
                          <span className="text-text-secondary">({payload.status})</span>
                          <span className="ml-auto text-[11px] text-text-secondary">
                            {formatDateTimeId(event.createdAt)}
                          </span>
                        </div>
                        <p className="mt-0.5 text-text-secondary">{payload.message}</p>
                      </div>
                    </li>
                  );
                }

                if (payload.type === "response_summary") {
                  const factEntries = Object.entries(payload.facts)
                    .map(([k, v]) => [formatFactLabel(k), formatHumanFactValue(v)] as const)
                    .filter((entry): entry is readonly [string, string] => entry[1] !== null);
                  return (
                    <li
                      key={event.eventId}
                      className="rounded-2xl border border-border-control/30 bg-surface-card p-4 shadow-xs"
                    >
                      <div className="flex items-center gap-2">
                        <CheckCircle2 className="h-4 w-4 text-status-ok" aria-hidden="true" />
                        <h3 className="text-sm font-bold text-text-primary">{payload.title}</h3>
                      </div>
                      <p className="mt-2 whitespace-pre-line text-sm leading-relaxed text-text-primary">
                        {payload.body}
                      </p>

                      {factEntries.length > 0 && (
                        <div className="mt-3 rounded-xl border border-border-control/20 bg-surface-canvas p-3 text-xs">
                          <p className="font-bold text-text-primary">
                            Data &amp; Fakta Terverifikasi Backend
                          </p>
                          <dl className="mt-2 grid gap-2 sm:grid-cols-2">
                            {factEntries.slice(0, 10).map(([label, display]) => (
                              <div key={label}>
                                <dt className="text-[11px] text-text-secondary">{label}</dt>
                                <dd className="font-medium break-words text-text-primary">
                                  {display}
                                </dd>
                              </div>
                            ))}
                          </dl>
                        </div>
                      )}

                      {payload.disclaimers.length > 0 && (
                        <ul className="mt-3 space-y-1 rounded-xl border border-amber-700/25 bg-amber-50 p-3 text-xs text-amber-950">
                          {payload.disclaimers.map((disc, idx) => (
                            <li key={idx}>• {disc}</li>
                          ))}
                        </ul>
                      )}
                    </li>
                  );
                }

                if (payload.type === "clarification") {
                  return (
                    <li
                      key={event.eventId}
                      className="rounded-2xl border border-amber-700/35 bg-amber-50 p-4"
                    >
                      <div className="flex items-center gap-2 text-amber-950">
                        <HelpCircle className="h-4 w-4 shrink-0" aria-hidden="true" />
                        <h3 className="text-sm font-bold">
                          Klarifikasi Diperlukan ({payload.kind})
                        </h3>
                      </div>
                      <p className="mt-2 text-sm text-text-primary">{payload.question}</p>
                      {payload.options.length > 0 && (
                        <div className="mt-3 flex flex-wrap gap-2">
                          {payload.options.map((opt) => (
                            <button
                              key={opt.id}
                              type="button"
                              disabled={submitting}
                              onClick={() =>
                                void handleClarificationSelect(payload.requiresReplyToRunId, opt)
                              }
                              className="min-h-[44px] rounded-xl border border-border-control bg-surface-card px-3.5 py-2 text-left text-xs font-semibold text-text-primary hover:bg-surface-canvas disabled:opacity-50"
                            >
                              <div>{opt.label}</div>
                              {opt.description && (
                                <div className="text-[11px] font-normal text-text-secondary">
                                  {opt.description}
                                </div>
                              )}
                            </button>
                          ))}
                        </div>
                      )}
                    </li>
                  );
                }

                if (payload.type === "proposal_ref") {
                  return (
                    <li
                      key={event.eventId}
                      className="rounded-2xl border border-status-ok/40 bg-status-ok/10 p-4"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div>
                          <p className="text-sm font-bold text-text-primary">
                            Usulan Harga Siap Ditinjau (v{payload.version} · {payload.itemCount}{" "}
                            listing)
                          </p>
                          <p className="mt-0.5 text-xs text-text-secondary">
                            Status: <strong>{payload.status}</strong> · Kedaluwarsa:{" "}
                            {formatTimeRemaining(payload.expiresAt)} (
                            {formatDateTimeId(payload.expiresAt)})
                          </p>
                          <p className="mt-1 text-xs text-text-secondary">
                            Belum ada perubahan yang dikirim ke toko. Tinjau, revisi, atau setujui
                            di halaman Persetujuan.
                          </p>
                        </div>
                        <Link
                          href={`/persetujuan?proposalId=${payload.proposalId}`}
                          className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-action-bg px-4 py-2 text-xs font-bold text-on-action hover:brightness-95"
                        >
                          <span>Buka di Persetujuan</span>
                          <ArrowRight className="h-4 w-4" aria-hidden="true" />
                        </Link>
                      </div>
                    </li>
                  );
                }

                // payload.type === "error"
                return (
                  <li
                    key={event.eventId}
                    role="alert"
                    className="rounded-2xl border border-danger/40 bg-danger/10 p-4 text-xs text-danger"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-start gap-2">
                        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                        <div>
                          <p className="font-bold">Gangguan Agent ({payload.code})</p>
                          <p className="mt-0.5">{payload.message}</p>
                        </div>
                      </div>
                      {payload.fallbackAvailable && (
                        <button
                          type="button"
                          onClick={() => void handleFallbackToFixed()}
                          className="min-h-[40px] rounded-xl border border-danger bg-surface-card px-3 py-1.5 font-bold text-danger hover:bg-surface-canvas"
                        >
                          Coba Mode FIXED (Tanpa AI)
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ol>
          )}
        </section>
      )}
    </div>
  );
}

export default function AgentPage() {
  return (
    <Suspense fallback={<p className="text-sm text-text-secondary">Memuat halaman Agent...</p>}>
      <AgentPageContent />
    </Suspense>
  );
}
