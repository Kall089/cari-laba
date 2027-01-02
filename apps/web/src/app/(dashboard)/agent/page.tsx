"use client";

import type {
  AgentClarificationOption,
  CreateAgentRunRequest,
  CreateAgentRunResponseDto,
  MarginReviewAction,
  UpdateGeminiConsentResponseDto,
} from "@carilaba/domain";
import { Plus, SlidersHorizontal } from "lucide-react";
import { useSearchParams } from "next/navigation";
import {
  Suspense,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";

import { AgentComposer } from "@/components/agent/agent-composer";
import { AgentPanel, type AgentSources } from "@/components/agent/agent-panel";
import { AgentStart, type AgentStartInfo, type AgentTasks } from "@/components/agent/agent-start";
import { AgentAvatar, OwnerTurn } from "@/components/agent/agent-turn";
import { ConsentDialog, ConsentTurn } from "@/components/agent/consent-card";
import { ConversationTurn } from "@/components/agent/conversation-turn";
import {
  Button,
  cx,
  Dialog,
  DialogBody,
  DialogFooter,
  Notice,
  SkeletonRows,
} from "@/components/ui/primitives";
import { useSession } from "@/components/ui/session-provider";
import type { PriceScope } from "@/lib/ui/agent-result";
import { ApiClientError, apiPost, generateClientUuid } from "@/lib/ui/api-client";
import { rankListings } from "@/lib/ui/catalog";
import { formatRatePercent, LOW_MARGIN_RATE, TARGET_MARGIN_RATE } from "@/lib/ui/format";
import { useAgentData, type AgentData } from "@/lib/ui/use-agent-data";
import { isRunActive, useAgentRuns, type AgentTurnData } from "@/lib/ui/use-agent-runs";
import { useRecentRuns } from "@/lib/ui/use-recent-runs";

interface AgentError {
  readonly title: string;
  readonly text: string;
  /** Alur tetap CariLaba bisa menggantikan jawaban Gemini. */
  readonly fallback: boolean;
}

/** Kalimat untuk pemilik saat Gemini tidak bisa dipakai; kode lain memakai pesan dari server. */
const AI_ERRORS: Partial<Record<string, AgentError>> = {
  MODEL_UNAVAILABLE: {
    title: "AI sedang tidak tersedia",
    text: "Untung tetap bisa dicek dengan hitungan CariLaba.",
    fallback: true,
  },
  PROVIDER_TIMEOUT: {
    title: "AI terlalu lama menjawab",
    text: "Untung tetap bisa dicek dengan hitungan CariLaba.",
    fallback: true,
  },
  BUDGET_LIMIT: {
    title: "Jatah AI sudah habis",
    text: "Untung tetap bisa dicek dengan hitungan CariLaba.",
    fallback: true,
  },
};

type AgentState = "ready" | "working" | "asking";

const STATE_COPY: Record<AgentState, { readonly text: string; readonly dot: string }> = {
  ready: { text: "Siap membantu", dot: "bg-chart-good" },
  working: { text: "Sedang bekerja", dot: "bg-action-bg" },
  asking: { text: "Menunggu jawaban Anda", dot: "bg-action-bg" },
};

const LOW_MARGIN_SCOPE: PriceScope = { maxMarginPct: LOW_MARGIN_RATE };

/** Batas untung yang dicari tidak boleh lebih tinggi dari target (aturan kontrak API). */
function scopeWithin(scope: PriceScope, targetMargin: string): PriceScope {
  return "maxMarginPct" in scope && Number(scope.maxMarginPct) > Number(targetMargin)
    ? { maxMarginPct: targetMargin }
    : scope;
}

function readStartInfo({ summary, products }: AgentData, targetMargin: string): AgentStartInfo {
  return {
    thinCount: summary.lowMarginListingCount,
    // Marginnya dari backend; di sini hanya dibandingkan dengan target yang dipilih.
    allReached: rankListings(products).every(
      ({ margin }) => Number(margin) >= Number(targetMargin),
    ),
    incompleteCount: summary.incompleteCostCount,
  };
}

function readSources({ summary, connections, products }: AgentData): AgentSources {
  const syncedAt = connections.flatMap((store) => store.lastSyncedAt ?? []).sort();
  return {
    productCount: products.length,
    incompleteCount: summary.incompleteCostCount,
    stores: connections.flatMap(({ provider, displayName: name, feeRate }) =>
      feeRate ? [{ provider, name, feeRate }] : [],
    ),
    readAt: syncedAt[0] ?? null,
  };
}

function AgentPageContent() {
  const searchParams = useSearchParams();
  const urlRunId = searchParams.get("runId");
  const startsProposal = searchParams.get("workflow") === "margin_review";
  const requestedProductId = searchParams.get("productId");
  const requestedProductName = searchParams.get("productName");

  const { session, refreshSession } = useSession();
  const consentGranted = session?.membership.geminiConsent.granted ?? false;

  const { turns, lostReason, add, open, reconnect } = useAgentRuns(urlRunId);
  const lastTurn = turns.at(-1);
  const working = lastTurn !== undefined && lostReason === null && isRunActive(lastTurn.status);
  const { data, listings, loading } = useAgentData(session?.workspace.resetEpoch);
  const recent = useRecentRuns(session?.workspace.resetEpoch);

  const [message, setMessage] = useState("");
  const [targetMargin, setTargetMargin] = useState<string>(TARGET_MARGIN_RATE);
  /** Pertanyaan yang ditahan sampai pemilik menjawab izin Gemini. */
  const [heldQuestion, setHeldQuestion] = useState<string | null>(null);
  const [dialog, setDialog] = useState<"settings" | "allow" | "revoke" | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [savingConsent, setSavingConsent] = useState(false);
  const [error, setError] = useState<AgentError | null>(null);

  const lastTurnRef = useRef<HTMLDivElement>(null);
  const autoStartedRef = useRef(false);
  const openedRunRef = useRef(urlRunId);

  // Tombol kembali dan tautan dari halaman lain bisa meminta percakapan yang berbeda.
  const [seenRunId, setSeenRunId] = useState(urlRunId);
  if (urlRunId !== seenRunId) {
    setSeenRunId(urlRunId);
    if (urlRunId !== (lastTurn?.runId ?? null)) open(urlRunId);
  }

  async function submitRun(request: CreateAgentRunRequest) {
    setSubmitting(true);
    setHeldQuestion(null);
    setError(null);
    try {
      const accepted = await apiPost<CreateAgentRunResponseDto>("/api/agent/runs", request, {
        idempotencyKey: generateClientUuid(),
      });
      add({
        runId: accepted.runId,
        request,
        sentAt: new Date().toISOString(),
        status: accepted.status,
        events: [],
      });
      if (request.mode === "AGENT") setMessage("");
      // Memuat ulang halaman tetap membuka percakapan yang sama.
      window.history.replaceState(null, "", `/agent?runId=${accepted.runId}`);
    } catch (err) {
      if (err instanceof ApiClientError && err.code === "CONSENT_REQUIRED") {
        setHeldQuestion(request.message);
        return;
      }
      setError(
        err instanceof ApiClientError
          ? (AI_ERRORS[err.code] ?? {
              title: "Agent belum bisa mulai",
              text: err.message,
              fallback: err.code === "RATE_LIMITED" && request.mode === "AGENT",
            })
          : {
              title: "Agent belum bisa mulai",
              text: "Periksa internet Anda, lalu coba lagi.",
              fallback: false,
            },
      );
    } finally {
      setSubmitting(false);
    }
  }

  const target = formatRatePercent(targetMargin);

  function runTask(
    action: MarginReviewAction,
    text: string,
    scope: PriceScope | { readonly maxMarginPct: string; readonly productId: string },
  ) {
    void submitRun({
      message: text,
      mode: "FIXED",
      workflow: {
        type: "margin_review",
        action,
        ...("listingIds" in scope ? { listingIds: [...scope.listingIds] } : scope),
        ...(action === "ANALYSIS_ONLY" ? {} : { targetMarginPct: targetMargin }),
      },
    });
  }

  function takeNextStep(action: "RECOMMEND" | "PROPOSE", scope: PriceScope) {
    runTask(
      action,
      action === "PROPOSE"
        ? `Siapkan usulan harga supaya untungnya sampai ${target}.`
        : `Berapa harga baru supaya untungnya sampai ${target}?`,
      scopeWithin(scope, targetMargin),
    );
  }

  const tasks: AgentTasks = {
    onCheckThin: () =>
      runTask("ANALYSIS_ONLY", "Harga mana yang untungnya tipis?", LOW_MARGIN_SCOPE),
    onCheckTarget: () =>
      runTask("ANALYSIS_ONLY", `Harga mana yang belum sampai target ${target}?`, {
        maxMarginPct: targetMargin,
      }),
    onPriceOut: () => takeNextStep("RECOMMEND", { maxMarginPct: targetMargin }),
    onPropose: () => takeNextStep("PROPOSE", LOW_MARGIN_SCOPE),
  };

  function answerClarification(turn: AgentTurnData, option: AgentClarificationOption) {
    const previous = turn.request?.workflow;
    const action = previous?.action ?? "ANALYSIS_ONLY";
    void submitRun({
      message: `Saya pilih: ${option.label}`,
      mode: "FIXED",
      workflow: {
        type: "margin_review",
        action,
        replyToRunId: turn.runId,
        maxMarginPct: previous?.maxMarginPct ?? LOW_MARGIN_RATE,
        ...(action === "ANALYSIS_ONLY" ? {} : { targetMarginPct: targetMargin }),
        ...(option.kind === "listing" ? { listingIds: [option.id] } : {}),
        ...(option.kind === "product" ? { productId: option.id } : {}),
        ...(option.kind === "connection" ? { connectionId: option.id } : {}),
      },
    });
  }

  function ask() {
    const question = message.trim();
    setError(null);
    if (consentGranted) {
      void submitRun({ message: question, mode: "AGENT" });
    } else {
      setHeldQuestion(question);
      setMessage("");
    }
  }

  function declineConsent() {
    setMessage(heldQuestion ?? "");
    setHeldQuestion(null);
  }

  async function saveConsent(granted: boolean) {
    setSavingConsent(true);
    setError(null);
    try {
      await apiPost<UpdateGeminiConsentResponseDto>("/api/consent", { gemini: granted });
      await refreshSession();
      setDialog(null);
      if (granted && heldQuestion) await submitRun({ message: heldQuestion, mode: "AGENT" });
    } catch (err) {
      setDialog(null);
      setError({
        title: "Izin belum tersimpan",
        text: err instanceof Error ? err.message : "Coba lagi sebentar.",
        fallback: false,
      });
    } finally {
      setSavingConsent(false);
    }
  }

  function openConversation(runId: string | null) {
    setDialog(null);
    setError(null);
    setHeldQuestion(null);
    open(runId);
    window.history.pushState(null, "", runId ? `/agent?runId=${runId}` : "/agent");
  }

  // Dari Beranda atau rincian produk tugasnya langsung berjalan, tanpa memilih dua kali.
  const startRequestedProposal = useEffectEvent(
    (productId: string | null, productName: string | null) => {
      if (productId) {
        runTask(
          "PROPOSE",
          `Siapkan usulan harga untuk ${productName ?? "produk ini"} supaya untungnya sampai ${target}.`,
          { maxMarginPct: targetMargin, productId },
        );
      } else {
        tasks.onPropose();
      }
    },
  );
  const signedIn = session !== null;
  useEffect(() => {
    if (!startsProposal) {
      autoStartedRef.current = false;
      return;
    }
    if (!signedIn || autoStartedRef.current) return;
    autoStartedRef.current = true;
    window.history.replaceState(null, "", "/agent");
    void Promise.resolve().then(() =>
      startRequestedProposal(requestedProductId, requestedProductName),
    );
  }, [startsProposal, signedIn, requestedProductId, requestedProductName]);

  // Pertanyaan terakhir selalu di atas layar, jadi jawabannya dibaca dari awal.
  const lastRunId = lastTurn?.runId;
  const lastEventCount = lastTurn?.events.length;
  useEffect(() => {
    lastTurnRef.current?.scrollIntoView({ block: "start" });
  }, [lastRunId, lastEventCount, heldQuestion]);

  // Tombol yang ditekan ikut hilang saat percakapan dibuka, jadi fokus dipindah ke percakapannya.
  useEffect(() => {
    if (!lastRunId || openedRunRef.current === lastRunId) return;
    openedRunRef.current = lastRunId;
    if (document.activeElement === document.body) {
      lastTurnRef.current?.focus({ preventScroll: true });
    }
  }, [lastRunId]);

  const inConversation = lastTurn !== undefined || heldQuestion !== null;
  const waitingAnswer = heldQuestion !== null || lastTurn?.status === "WAITING_CLARIFICATION";
  const state: AgentState = working ? "working" : waitingAnswer ? "asking" : "ready";
  const consentBusy = savingConsent || submitting;
  const panelProps = {
    targetMargin,
    onTargetChange: setTargetMargin,
    consentGranted,
    consentBusy,
    onToggleConsent: () => setDialog(consentGranted ? "revoke" : "allow"),
    sources: data && readSources(data),
    recent,
    currentRunId: lastRunId ?? null,
    onOpenRun: openConversation,
  } satisfies ComponentProps<typeof AgentPanel>;

  return (
    <div className="flex min-h-[calc(100dvh-10.25rem-env(safe-area-inset-bottom))] md:h-dvh md:min-h-130 md:overflow-hidden">
      <div className="flex min-w-0 flex-1 flex-col">
        <AgentHeader
          state={state}
          isDemo={session?.workspace.isDemo ?? false}
          actions={
            <>
              {inConversation && (
                <Button
                  onClick={() => openConversation(null)}
                  aria-label="Percakapan baru"
                  className="max-sm:w-11 max-sm:px-0"
                >
                  <Plus className="h-4 w-4 max-sm:h-5 max-sm:w-5" aria-hidden="true" />
                  <span className="max-sm:hidden">Percakapan baru</span>
                </Button>
              )}
              <Button
                aria-haspopup="dialog"
                aria-label="Pengaturan"
                onClick={() => setDialog("settings")}
                className="max-sm:w-11 max-sm:px-0 xl:hidden"
              >
                <SlidersHorizontal className="h-4 w-4 max-sm:h-5 max-sm:w-5" aria-hidden="true" />
                <span className="max-sm:hidden">Pengaturan</span>
              </Button>
            </>
          }
        />

        <div
          role="region"
          aria-label="Percakapan dengan Agent"
          tabIndex={0}
          className="flex flex-1 flex-col focus-visible:-outline-offset-3 md:overflow-y-auto md:overscroll-contain"
        >
          <div className="mx-auto flex w-full max-w-[808px] flex-1 flex-col space-y-5 py-5 md:px-6">
            {turns.map((turn, index) => {
              const isLast = index === turns.length - 1 && heldQuestion === null;
              return (
                <div
                  key={turn.runId}
                  ref={isLast ? lastTurnRef : null}
                  tabIndex={-1}
                  className="scroll-mt-5 space-y-4 outline-none"
                >
                  <ConversationTurn
                    turn={turn}
                    isLast={isLast}
                    busy={submitting}
                    lostReason={isLast ? lostReason : null}
                    targetMargin={targetMargin}
                    listings={listings}
                    handlers={{
                      tasks,
                      onNextStep: takeNextStep,
                      onSelectOption: answerClarification,
                      onReconnect: reconnect,
                    }}
                  />
                </div>
              );
            })}
            {heldQuestion !== null && (
              <div ref={lastTurnRef} className="scroll-mt-5 space-y-4">
                <OwnerTurn at={null}>{heldQuestion}</OwnerTurn>
                <ConsentTurn
                  busy={consentBusy}
                  onAllow={() => void saveConsent(true)}
                  onDecline={declineConsent}
                />
              </div>
            )}
            {!inConversation && (
              <AgentStart
                info={data && readStartInfo(data, targetMargin)}
                loading={loading}
                targetMargin={targetMargin}
                busy={submitting}
                tasks={tasks}
              />
            )}
          </div>
        </div>

        <div className="max-md:sticky max-md:bottom-[calc(3.75rem+env(safe-area-inset-bottom))] max-md:z-10 max-md:-mx-4 max-md:-mb-9 max-md:bg-surface-canvas max-md:px-4 max-md:pt-2 max-md:pb-3 md:px-6 md:pt-3 md:pb-5">
          <div className="mx-auto max-w-[760px] space-y-3">
            {error && (
              <Notice
                tone="danger"
                role="alert"
                title={error.title}
                action={
                  error.fallback && <Button onClick={tasks.onCheckThin}>Pakai alur tetap</Button>
                }
                onDismiss={() => setError(null)}
              >
                {error.text}
              </Notice>
            )}
            <AgentComposer
              message={message}
              placeholder={
                heldQuestion !== null
                  ? "Jawab izinnya dulu"
                  : working
                    ? "Tunggu Agent selesai dulu"
                    : inConversation
                      ? "Tanya hal lain"
                      : "Tanya soal harga atau untung"
              }
              locked={heldQuestion !== null || working}
              sending={submitting}
              onChange={setMessage}
              onSend={ask}
            />
          </div>
        </div>
      </div>

      <aside
        aria-label="Pengaturan dan data Agent"
        className="w-[320px] shrink-0 overflow-y-auto overscroll-contain border-l border-hairline bg-surface-card px-6 py-6 max-xl:hidden"
      >
        <AgentPanel {...panelProps} />
      </aside>

      {dialog === "settings" && (
        <Dialog
          title="Agent CariLaba"
          closeLabel="Tutup pengaturan Agent"
          size="sm"
          onClose={() => setDialog(null)}
        >
          <DialogBody>
            <AgentPanel {...panelProps} />
          </DialogBody>
        </Dialog>
      )}
      {dialog === "allow" && (
        <ConsentDialog
          busy={consentBusy}
          onAllow={() => void saveConsent(true)}
          onDecline={() => setDialog(null)}
        />
      )}
      {dialog === "revoke" && (
        <Dialog
          title="Cabut izin Gemini?"
          description="Agent berhenti menjawab pertanyaan bebas. Tugas siap pakai tetap bisa dijalankan."
          closeLabel="Tutup dialog izin"
          size="sm"
          locked={savingConsent}
          onClose={() => setDialog(null)}
        >
          <div className="pt-4">
            <DialogFooter>
              <Button disabled={savingConsent} onClick={() => setDialog(null)}>
                Tetap izinkan
              </Button>
              <Button
                variant="danger"
                disabled={savingConsent}
                onClick={() => void saveConsent(false)}
              >
                {savingConsent ? "Menyimpan..." : "Cabut izin"}
              </Button>
            </DialogFooter>
          </div>
        </Dialog>
      )}
    </div>
  );
}

function AgentHeader({
  state,
  isDemo,
  actions,
}: {
  readonly state: AgentState;
  readonly isDemo: boolean;
  readonly actions: ReactNode;
}) {
  const { text, dot } = STATE_COPY[state];
  return (
    <div className="flex items-center gap-3 max-md:pb-1 md:border-b md:border-hairline md:bg-surface-card md:px-6 md:py-3.5">
      <AgentAvatar size="md" className="max-[359px]:hidden" />
      <div className="min-w-0 flex-1">
        <h1 className="text-xl leading-7 font-bold tracking-[-0.015em]">Agent CariLaba</h1>
        <p role="status" className="flex items-center gap-2 text-[13px] leading-[18px]">
          <span aria-hidden="true" className={cx("h-2 w-2 shrink-0 rounded-full", dot)} />
          {text}
        </p>
      </div>
      {isDemo && (
        <span className="text-[13px] font-medium text-text-secondary max-lg:hidden">
          Data contoh
        </span>
      )}
      {actions}
    </div>
  );
}

export default function AgentPage() {
  return (
    <Suspense fallback={<SkeletonRows rows={3} label="Memuat halaman Agent..." className="h-28" />}>
      <AgentPageContent />
    </Suspense>
  );
}
