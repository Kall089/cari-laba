"use client";

import type {
  AbandonExecutionResponseDto,
  ApproveProposalResponseDto,
  ProposalDetailExecutionDto,
  ProposalDetailItemDto,
  ProposalDetailResponseDto,
  RejectProposalResponseDto,
  RetryExecutionResponseDto,
} from "@carilaba/domain";
import { ChevronLeft, FileText, Info, Loader2, Lock } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";

import {
  ClosedPanel,
  DecisionPanel,
  ProgressPanel,
  RetryPanel,
} from "@/components/proposals/decision-panels";
import { ExecutionResults } from "@/components/proposals/execution-results";
import { ImpactStages } from "@/components/proposals/impact-stages";
import { ReviewTable } from "@/components/proposals/review-items";
import { ReviseDialog } from "@/components/proposals/revise-dialog";
import { RiskScenarios } from "@/components/proposals/risk-scenarios";
import {
  Badge,
  Button,
  Card,
  CardTitle,
  Dialog,
  DialogBody,
  DialogFooter,
  EmptyState,
  Notice,
  PAGE_TITLE_CLASS,
  SkeletonRows,
  Toast,
  ToastBar,
  type ToastMessage,
} from "@/components/ui/primitives";
import { ProductImage, TargetLegend } from "@/components/ui/product-visuals";
import { StageSteps } from "@/components/ui/stage-steps";
import { apiGet, apiPost, generateClientUuid } from "@/lib/ui/api-client";
import {
  displayName,
  formatDayTimeId,
  formatIdr,
  formatProposalSource,
  formatTimeId,
  formatTimeRemaining,
  getProposalStatusPresentation,
  lowerFirst,
} from "@/lib/ui/format";
import { useNow } from "@/lib/ui/use-now";

const REJECT_DELAY_SECONDS = 5;
const IN_FLIGHT = ["QUEUED", "EXECUTING", "UNKNOWN"];

function notifyProposalsChanged() {
  window.dispatchEvent(new Event("carilaba:proposals-changed"));
}

/** Judul dan kalimat pembuka, sesuai keadaan usulan yang dilaporkan backend. */
function describe(detail: ProposalDetailResponseDto, expired: boolean) {
  const { proposal, items, executions, approval } = detail;
  if (executions.length === 0) {
    switch (expired ? "EXPIRED" : proposal.status) {
      case "PENDING":
        return {
          title: `Tinjau ${items.length} harga baru`,
          text: `Disiapkan ${formatProposalSource(proposal.source)} pukul ${formatTimeId(proposal.createdAt)}${proposal.version > 1 ? `, versi ${proposal.version}` : ""}.`,
        };
      case "REJECTED":
        return { title: "Anda menolak usulan ini", text: "Harga toko tidak berubah." };
      case "SUPERSEDED":
        return {
          title: "Anda sudah mengubah harganya",
          text: "Usulan ini diganti dengan versi yang lebih baru.",
        };
      default:
        return {
          title: "Waktu usulan ini sudah habis",
          text: "Tidak diputuskan dalam 15 menit, jadi harga toko tetap.",
        };
    }
  }

  const verified = executions.filter((ex) => ex.status === "VERIFIED");
  if (executions.some((ex) => IN_FLIGHT.includes(ex.status))) {
    return {
      title: "Harga sedang diterapkan",
      text: `Anda menyetujui ${executions.length} harga${approval ? ` pukul ${formatTimeId(approval.approvedAt)}` : ""}. Tiap harga ditulis ke toko, lalu dibaca ulang.`,
    };
  }
  if (verified.length === executions.length) {
    const lastRead = verified
      .map((ex) => ex.verifiedAt)
      .sort()
      .at(-1);
    return {
      title: `${verified.length} harga sudah berubah`,
      text: lastRead
        ? `Semua cocok dengan toko, dibaca ulang ${lowerFirst(formatDayTimeId(lastRead))}.`
        : "Semua cocok dengan toko.",
    };
  }
  const uncertain = executions.filter((ex) => ex.status === "UNVERIFIED").length;
  const unchanged = executions.length - verified.length - uncertain;
  if (verified.length === 0) {
    return uncertain > 0
      ? {
          title: `${uncertain} harga belum bisa dipastikan`,
          text:
            unchanged > 0
              ? `${unchanged} harga lain tidak jadi berubah.`
              : "Cek langsung di toko Anda sebelum mengubahnya lagi.",
        }
      : {
          title: `${unchanged} harga tidak jadi berubah`,
          text: "Alasannya tertulis di bawah tiap harga.",
        };
  }
  return {
    title: `${verified.length} dari ${executions.length} harga sudah berubah`,
    text: [
      unchanged > 0 && `${unchanged} harga tidak jadi berubah.`,
      uncertain > 0 && `${uncertain} harga belum bisa dipastikan.`,
      "Yang sudah berhasil tidak akan diulang.",
    ]
      .filter(Boolean)
      .join(" "),
  };
}

export function ProposalReview({ proposalId }: { readonly proposalId: string }) {
  const router = useRouter();
  const [detail, setDetail] = useState<ProposalDetailResponseDto | null>(null);
  const [failed, setFailed] = useState(false);
  // Awalnya kosong: pemilik mencentang sendiri, tidak ada persetujuan borongan.
  const [selectedIds, setSelectedIds] = useState<readonly string[]>([]);
  const [mutating, setMutating] = useState(false);
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [riskItem, setRiskItem] = useState<ProposalDetailItemDto | null>(null);
  const [abandoning, setAbandoning] = useState<ProposalDetailExecutionDto | null>(null);
  const [reviseOpen, setReviseOpen] = useState(false);
  const [rejectIn, setRejectIn] = useState<number | null>(null);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        setDetail(await apiGet<ProposalDetailResponseDto>(`/api/proposals/${proposalId}`, signal));
        setFailed(false);
      } catch (err) {
        if (signal?.aborted) return;
        setFailed(true);
        setErrorMsg(err instanceof Error ? err.message : "Periksa internet Anda.");
      }
    },
    [proposalId],
  );

  useEffect(() => {
    const controller = new AbortController();
    void Promise.resolve().then(() => load(controller.signal));
    return () => controller.abort();
  }, [load]);

  const inFlight = detail?.executions.some((ex) => IN_FLIGHT.includes(ex.status)) ?? false;
  useEffect(() => {
    if (!inFlight) return;
    const timer = setInterval(() => void load(), 2500);
    return () => clearInterval(timer);
  }, [inFlight, load]);

  async function mutate(action: () => Promise<ToastMessage>, fallback: string) {
    setMutating(true);
    setErrorMsg(null);
    setToast(null);
    try {
      setToast(await action());
      notifyProposalsChanged();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : fallback);
    } finally {
      // Juga setelah gagal: penolakan server sering berarti keadaan usulan sudah berubah.
      await load();
      setMutating(false);
    }
  }

  const reject = useCallback(async () => {
    if (!detail) return;
    setMutating(true);
    try {
      await apiPost<RejectProposalResponseDto>(
        `/api/proposals/${detail.proposal.id}/reject`,
        { version: detail.proposal.version },
        { idempotencyKey: generateClientUuid() },
      );
      setToast({
        title: "Usulan ditolak",
        detail: "Harga toko tetap seperti sekarang.",
        tone: "neutral",
      });
      notifyProposalsChanged();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Penolakan belum tersimpan.");
    } finally {
      await load();
      setMutating(false);
    }
  }, [detail, load]);

  // Penolakan ditunda 5 detik. Meninggalkan halaman sebelum itu berarti batal menolak.
  useEffect(() => {
    if (rejectIn === null) return;
    const timer = setTimeout(() => {
      if (rejectIn > 1) {
        setRejectIn(rejectIn - 1);
      } else {
        setRejectIn(null);
        void reject();
      }
    }, 1000);
    return () => clearTimeout(timer);
  }, [rejectIn, reject]);

  const isPending = detail?.proposal.status === "PENDING";
  const now = useNow(isPending ?? false);
  if (!detail) {
    return (
      <div className="space-y-4 md:space-y-6">
        <BackLink />
        {failed ? (
          <Card>
            <EmptyState
              icon={FileText}
              title="Usulan belum bisa dimuat"
              action={<Button onClick={() => void load()}>Coba lagi</Button>}
            >
              {errorMsg} Harga toko tidak berubah.
            </EmptyState>
          </Card>
        ) : (
          <SkeletonRows rows={3} label="Memuat usulan..." className="h-40" />
        )}
      </div>
    );
  }

  const { proposal, items, summary, executions } = detail;
  const expired =
    proposal.status === "EXPIRED" ||
    (isPending && now !== null && new Date(proposal.expiresAt).getTime() <= now);
  const reviewing = isPending && !expired;
  const canDecide = reviewing && !mutating && rejectIn === null;
  const chosen = items.filter((item) => selectedIds.includes(item.listingId));
  const needsDecision = executions.filter((ex) => ex.canRetry);
  const allVerified = executions.length > 0 && executions.every((ex) => ex.status === "VERIFIED");
  const { title, text } = describe(detail, expired);
  const status = getProposalStatusPresentation(expired ? "EXPIRED" : summary.aggregateStatus);
  const abandonItem = items.find((item) => item.listingId === abandoning?.listingId);

  const approve = () =>
    void mutate(async () => {
      const res = await apiPost<ApproveProposalResponseDto>(
        `/api/proposals/${proposal.id}/approve`,
        { version: proposal.version, selectedListingIds: selectedIds },
        { idempotencyKey: generateClientUuid() },
      );
      return {
        title: `${res.selectedListingIds.length} harga disetujui`,
        detail: "Ditulis ke toko, lalu dibaca ulang supaya pasti cocok.",
      };
    }, "Persetujuan belum tersimpan.");

  const retry = (ex: ProposalDetailExecutionDto) =>
    void mutate(async () => {
      await apiPost<RetryExecutionResponseDto>(
        `/api/executions/${ex.id}/retry`,
        { expectedAttempts: ex.attempts },
        { idempotencyKey: generateClientUuid() },
      );
      return { title: "Dicoba lagi", detail: "Harga yang sudah berhasil tidak diulang." };
    }, "Belum bisa mencoba lagi.");

  const abandon = (ex: ProposalDetailExecutionDto) =>
    void mutate(async () => {
      await apiPost<AbandonExecutionResponseDto>(
        `/api/executions/${ex.id}/abandon`,
        { expectedAttempts: ex.attempts },
        { idempotencyKey: generateClientUuid() },
      );
      return { title: "Percobaan diakhiri", detail: "Harga toko tidak berubah.", tone: "neutral" };
    }, "Belum bisa mengakhiri percobaan.");

  return (
    <div className="space-y-5 md:space-y-7">
      <div>
        <BackLink />
        <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
          <div className="min-w-0 flex-1 basis-72">
            <h1 className={PAGE_TITLE_CLASS}>{title}</h1>
            <p className="mt-1 text-[15px] leading-[22px] text-text-secondary">{text}</p>
          </div>
          {reviewing && now !== null ? (
            <Badge tone="warn" icon="clock">
              <span className="tabular-nums">
                Berlaku {formatTimeRemaining(proposal.expiresAt, now)}, sampai{" "}
                {formatTimeId(proposal.expiresAt)}
              </span>
            </Badge>
          ) : (
            <Badge tone={status.tone} {...(status.icon ? { icon: status.icon } : {})}>
              {status.label}
            </Badge>
          )}
        </div>
      </div>

      <StageSteps current={executions.length > 0 ? 4 : 3} finished={allVerified} />

      {errorMsg && (
        <Notice
          tone="danger"
          role="alert"
          title="Belum berhasil"
          onDismiss={() => setErrorMsg(null)}
        >
          {errorMsg}
        </Notice>
      )}

      {/* Di bawah 1280px memakai flex supaya bilah keputusan bisa menempel di bawah layar. */}
      <div className="flex flex-col gap-6 xl:grid xl:grid-cols-[minmax(0,1fr)_340px] xl:items-start xl:gap-x-7">
        {executions.length > 0 ? (
          <ExecutionResults detail={detail} />
        ) : (
          <Card aria-labelledby="items-heading" className="@container min-w-0">
            <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
              <div>
                <CardTitle id="items-heading">
                  {reviewing ? "Centang harga yang Anda setujui" : "Isi usulan"}
                </CardTitle>
                <p className="mt-1 text-sm leading-5 text-text-secondary">
                  {reviewing
                    ? "Yang tidak dicentang tetap memakai harga sekarang."
                    : "Harga ini tidak pernah ditulis ke toko."}
                </p>
              </div>
              <TargetLegend />
            </div>
            <ReviewTable
              items={items}
              selectable={reviewing}
              disabled={!canDecide}
              selectedIds={selectedIds}
              onToggle={(listingId) =>
                setSelectedIds((prev) =>
                  prev.includes(listingId)
                    ? prev.filter((id) => id !== listingId)
                    : [...prev, listingId],
                )
              }
              onRisk={setRiskItem}
            />
            <p className="flex items-start gap-2 border-t border-hairline pt-4 text-[13px] leading-[18px] text-text-secondary">
              <Info className="mt-px h-4 w-4 shrink-0" aria-hidden="true" />
              <span>
                {summary.disclaimer}
                {summary.excludedWithoutValidVolumeCount > 0 &&
                  ` ${summary.excludedWithoutValidVolumeCount} harga tidak masuk perkiraan karena data penjualannya belum ada.`}
              </span>
            </p>
          </Card>
        )}

        <div className="max-xl:contents xl:sticky xl:top-6 xl:space-y-7">
          {reviewing ? (
            <>
              <DecisionPanel
                detail={detail}
                chosen={chosen}
                canDecide={canDecide}
                busy={mutating}
                hiddenOnSmall={rejectIn !== null}
                onReject={() => setRejectIn(REJECT_DELAY_SECONDS)}
                onRevise={() => setReviseOpen(true)}
                onApprove={approve}
              />
              <Card>
                <h2 className="flex items-center gap-2 text-[15px] leading-5 font-semibold">
                  <Lock className="h-4 w-4 shrink-0" aria-hidden="true" />
                  Yang tidak berubah
                </h2>
                <p className="mt-1.5 text-sm leading-5 text-text-secondary">
                  Stok, deskripsi, harga yang tidak dicentang, dan produk lain di toko Anda.
                </p>
              </Card>
            </>
          ) : needsDecision.length > 0 ? (
            <RetryPanel
              executions={needsDecision}
              items={items}
              busy={mutating}
              onRetry={retry}
              onAbandon={setAbandoning}
            />
          ) : inFlight ? (
            <ProgressPanel executions={executions} />
          ) : (
            <ClosedPanel detail={detail} allVerified={allVerified} />
          )}

          {/* Setelah semua harga cocok, angkanya sudah tampil besar di panel gelap di atas. */}
          {executions.length > 0 && !allVerified && (
            <ImpactStages
              potential={summary.potentialMonthlyDelta}
              approved={summary.approvedMonthlyDelta}
              verified={summary.verifiedMonthlyDelta}
            />
          )}
        </div>
      </div>

      {rejectIn !== null && (
        <div role="alert">
          <ToastBar
            icon="clock"
            title="Usulan akan ditolak"
            detail={`Harga toko tetap seperti sekarang. ${rejectIn} detik`}
          >
            <Button onClick={() => setRejectIn(null)}>Batalkan</Button>
          </ToastBar>
        </div>
      )}
      <Toast message={toast} onClose={() => setToast(null)} />

      {riskItem && (
        <Dialog
          title="Kalau penjualan turun, masih untung?"
          description={`${displayName(riskItem.product.name)} di ${displayName(riskItem.connection.displayName)}`}
          media={<ProductImage name={riskItem.product.name} size={48} />}
          closeLabel="Tutup cek risiko"
          size="sm"
          onClose={() => setRiskItem(null)}
        >
          <DialogBody>
            <RiskScenarios scenarios={riskItem.riskScenarios} />
          </DialogBody>
          <DialogFooter>
            <Button onClick={() => setRiskItem(null)}>Kembali ke usulan</Button>
          </DialogFooter>
        </Dialog>
      )}

      {abandoning && (
        <Dialog
          title="Akhiri percobaan?"
          description={`${abandonItem ? `${displayName(abandonItem.product.name)} di ${displayName(abandonItem.connection.displayName)}` : "Harganya"} tetap ${formatIdr(abandoning.observedPrice ?? abandoning.expectedPrice)}. Anda bisa minta usulan baru kapan saja.`}
          closeLabel="Tutup konfirmasi"
          size="sm"
          locked={mutating}
          onClose={() => setAbandoning(null)}
        >
          <div className="pt-4">
            <DialogFooter>
              <Button disabled={mutating} onClick={() => setAbandoning(null)}>
                Kembali
              </Button>
              <Button
                variant="danger"
                disabled={mutating}
                onClick={() => {
                  abandon(abandoning);
                  setAbandoning(null);
                }}
              >
                {mutating && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
                Ya, akhiri
              </Button>
            </DialogFooter>
          </div>
        </Dialog>
      )}

      {reviseOpen && (
        <ReviseDialog
          detail={detail}
          onClose={() => setReviseOpen(false)}
          onRevised={(newId) => {
            notifyProposalsChanged();
            router.replace(`/persetujuan?proposalId=${newId}`);
          }}
        />
      )}
    </div>
  );
}

function BackLink() {
  return (
    <Link
      href="/persetujuan"
      className="-ml-1 inline-flex min-h-11 items-center gap-1.5 rounded-control pr-2 text-sm font-semibold hover:underline"
    >
      <ChevronLeft className="h-4 w-4" aria-hidden="true" />
      Semua usulan
    </Link>
  );
}
