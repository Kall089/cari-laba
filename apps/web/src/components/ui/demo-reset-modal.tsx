"use client";

import type { DemoResetAcceptedResponseDto, DemoResetStatusResponseDto } from "@carilaba/domain";
import { AlertTriangle, CheckCircle2, Loader2, RotateCcw, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { ApiClientError, apiGet, apiPost, generateClientUuid } from "@/lib/ui/api-client";

interface DemoResetModalProps {
  readonly open: boolean;
  readonly currentEpoch: number;
  readonly onClose: () => void;
  readonly onResetCompleted: () => Promise<void>;
}

const STAGE_LABEL: Record<string, string> = {
  PENDING: "Menunggu",
  IN_PROGRESS: "Sedang diproses",
  COMPLETED: "Selesai",
  FAILED: "Gagal",
};

export function DemoResetModal({
  open,
  currentEpoch,
  onClose,
  onResetCompleted,
}: DemoResetModalProps) {
  const [resetId, setResetId] = useState<string | null>(null);
  const [statusData, setStatusData] = useState<DemoResetStatusResponseDto | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busyConflict, setBusyConflict] = useState(false);
  const pollingRef = useRef<ReturnType<typeof setInterval> | null>(null);

  function handleClose() {
    if (pollingRef.current) {
      clearInterval(pollingRef.current);
      pollingRef.current = null;
    }
    setErrorMsg(null);
    setBusyConflict(false);
    setStatusData(null);
    setResetId(null);
    setSubmitting(false);
    onClose();
  }

  useEffect(() => {
    if (
      !open ||
      !resetId ||
      statusData?.status === "COMPLETED" ||
      statusData?.status === "RESET_FAILED"
    ) {
      return;
    }

    let cancelled = false;
    const pollOnce = async () => {
      try {
        const res = await apiGet<DemoResetStatusResponseDto>(`/api/demo/reset/${resetId}`);
        if (cancelled) return;
        setStatusData(res);
        if (res.status === "COMPLETED") {
          if (pollingRef.current) {
            clearInterval(pollingRef.current);
            pollingRef.current = null;
          }
          await onResetCompleted();
        } else if (res.status === "RESET_FAILED") {
          if (pollingRef.current) {
            clearInterval(pollingRef.current);
            pollingRef.current = null;
          }
          setErrorMsg(
            "Reset gagal menyelesaikan sinkronisasi simulator. Anda dapat mengulang dengan ID reset yang sama.",
          );
        }
      } catch (err) {
        if (cancelled) return;
        setErrorMsg(err instanceof Error ? err.message : "Gagal memeriksa status reset demo.");
      }
    };

    void pollOnce();
    pollingRef.current = setInterval(() => {
      void pollOnce();
    }, 1200);

    return () => {
      cancelled = true;
      if (pollingRef.current) {
        clearInterval(pollingRef.current);
        pollingRef.current = null;
      }
    };
  }, [open, resetId, statusData?.status, onResetCompleted]);

  if (!open) {
    return null;
  }

  async function triggerReset(reuseExistingId: boolean) {
    const targetResetId = reuseExistingId && resetId ? resetId : generateClientUuid();
    setSubmitting(true);
    setErrorMsg(null);
    setBusyConflict(false);
    setStatusData(null);

    try {
      const accepted = await apiPost<DemoResetAcceptedResponseDto>(
        "/api/demo/reset",
        {
          confirm: true,
          resetId: targetResetId,
        },
        { idempotencyKey: targetResetId },
      );
      setResetId(accepted.resetId);
    } catch (err) {
      if (err instanceof ApiClientError && err.code === "RESET_BUSY") {
        setBusyConflict(true);
        setErrorMsg(err.message);
      } else {
        setErrorMsg(
          err instanceof Error ? err.message : "Gagal memulai reset demo. Silakan coba lagi.",
        );
      }
    } finally {
      setSubmitting(false);
    }
  }

  const isRunning = statusData?.status === "RESETTING" || (resetId !== null && statusData === null);
  const isCompleted = statusData?.status === "COMPLETED";
  const isFailed = statusData?.status === "RESET_FAILED";

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="demo-reset-title"
    >
      <div className="w-full max-w-lg rounded-[18px] border border-border-control/40 bg-surface-card p-6 shadow-xl">
        <div className="flex items-start justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-action-bg/20 text-text-primary">
              <RotateCcw className="h-5 w-5" aria-hidden="true" />
            </div>
            <div>
              <h2 id="demo-reset-title" className="text-lg font-bold text-text-primary">
                Reset Workspace Demo
              </h2>
              <p className="text-xs text-text-secondary">Epoch aktif saat ini: #{currentEpoch}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleClose}
            disabled={isRunning}
            className="inline-flex h-10 w-10 items-center justify-center rounded-lg border border-border-control/40 text-text-secondary hover:bg-surface-canvas disabled:opacity-50"
            aria-label="Tutup dialog reset demo"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="mt-4 space-y-3 text-sm text-text-secondary">
          <p>
            Reset demo mengembalikan katalog produk, biaya, proposal aktif, dan data Toko Simulator
            A &amp; B ke kondisi awal secara terkoordinasi (two-phase reset).
          </p>
          <p className="rounded-xl border border-border-control/30 bg-surface-canvas p-3 text-xs text-text-primary">
            <strong>Audit tetap terjaga:</strong> Riwayat aktivitas dari epoch sebelumnya tidak
            dihapus dan tetap dapat ditelusuri di halaman Riwayat. Eksekusi atau usulan lama tidak
            akan memengaruhi epoch baru.
          </p>
        </div>

        {statusData && (
          <div
            className="mt-4 rounded-xl border border-border-control/30 bg-surface-canvas p-4"
            aria-live="polite"
          >
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold uppercase tracking-wide text-text-secondary">
                Progres Reset (Epoch #{statusData.resetEpoch})
              </span>
              <span className="text-xs font-bold text-text-primary">{statusData.status}</span>
            </div>
            <dl className="mt-3 grid grid-cols-3 gap-2 text-xs">
              <div className="rounded-lg bg-surface-card p-2.5">
                <dt className="text-text-secondary">Aplikasi &amp; DB</dt>
                <dd className="mt-0.5 font-semibold text-text-primary">
                  {STAGE_LABEL[statusData.progress.applicationState] ??
                    statusData.progress.applicationState}
                </dd>
              </div>
              <div className="rounded-lg bg-surface-card p-2.5">
                <dt className="text-text-secondary">Simulator A/B</dt>
                <dd className="mt-0.5 font-semibold text-text-primary">
                  {STAGE_LABEL[statusData.progress.simulatorState] ??
                    statusData.progress.simulatorState}
                </dd>
              </div>
              <div className="rounded-lg bg-surface-card p-2.5">
                <dt className="text-text-secondary">Verifikasi</dt>
                <dd className="mt-0.5 font-semibold text-text-primary">
                  {STAGE_LABEL[statusData.progress.verificationState] ??
                    statusData.progress.verificationState}
                </dd>
              </div>
            </dl>
          </div>
        )}

        {errorMsg && (
          <div
            role="alert"
            className="mt-4 flex items-start gap-2.5 rounded-xl border border-danger/40 bg-danger/10 p-3 text-sm text-danger"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <div>
              <p className="font-semibold">
                {busyConflict ? "Reset ditahan demi keamanan eksekusi" : "Reset belum berhasil"}
              </p>
              <p className="mt-0.5 text-xs">{errorMsg}</p>
            </div>
          </div>
        )}

        {isCompleted && (
          <div
            role="status"
            className="mt-4 flex items-center gap-2.5 rounded-xl border border-status-ok/40 bg-status-ok/10 p-3 text-sm text-status-ok"
          >
            <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>
              Workspace demo berhasil direset ke kondisi awal (Epoch #{statusData.resetEpoch}).
            </span>
          </div>
        )}

        <div className="mt-6 flex flex-wrap items-center justify-end gap-3">
          <button
            type="button"
            onClick={handleClose}
            disabled={isRunning}
            className="min-h-[44px] rounded-xl border border-border-control px-4 py-2 text-sm font-semibold text-text-primary hover:bg-surface-canvas disabled:opacity-50"
          >
            {isCompleted ? "Selesai" : "Batal"}
          </button>

          {isFailed && resetId && (
            <button
              type="button"
              onClick={() => void triggerReset(true)}
              disabled={submitting}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-action-bg px-4 py-2 text-sm font-bold text-on-action hover:brightness-95 disabled:opacity-50"
            >
              <RotateCcw className="h-4 w-4" aria-hidden="true" />
              Ulangi Reset (ID Sama)
            </button>
          )}

          {!isCompleted && !isFailed && (
            <button
              type="button"
              onClick={() => void triggerReset(false)}
              disabled={submitting || isRunning}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-action-bg px-4 py-2 text-sm font-bold text-on-action hover:brightness-95 disabled:opacity-50"
            >
              {(submitting || isRunning) && (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              )}
              {isRunning ? "Sedang Mereset..." : "Konfirmasi Reset Demo"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
