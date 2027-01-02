"use client";

import type { DemoResetAcceptedResponseDto, DemoResetStatusResponseDto } from "@carilaba/domain";
import { AlertTriangle, Check, Loader2, RotateCcw, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button, cx, Dialog, DialogBody, DialogFooter, Notice } from "@/components/ui/primitives";
import { ApiClientError, apiGet, apiPost, generateClientUuid } from "@/lib/ui/api-client";

interface DemoResetModalProps {
  readonly onClose: () => void;
  readonly onResetCompleted: () => Promise<void>;
}

const STAGE_TEXT: Record<string, string> = {
  PENDING: "menunggu",
  IN_PROGRESS: "sedang dikerjakan",
  COMPLETED: "selesai",
  FAILED: "gagal",
};

export function DemoResetModal({ onClose, onResetCompleted }: DemoResetModalProps) {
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
    if (!resetId || statusData?.status === "COMPLETED" || statusData?.status === "RESET_FAILED") {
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
          setErrorMsg(null);
        }
      } catch (err) {
        if (cancelled) return;
        setErrorMsg(err instanceof Error ? err.message : "Status reset belum bisa dibaca.");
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
  }, [resetId, statusData?.status, onResetCompleted]);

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
          err instanceof Error ? err.message : "Reset belum bisa dimulai. Coba lagi sebentar.",
        );
      }
    } finally {
      setSubmitting(false);
    }
  }

  const isRunning = statusData?.status === "RESETTING" || (resetId !== null && statusData === null);
  const isCompleted = statusData?.status === "COMPLETED";
  const isFailed = statusData?.status === "RESET_FAILED";

  const stages = [
    { label: "Usulan lama dihentikan", state: statusData?.progress.applicationState },
    { label: "Harga dan stok toko dikembalikan", state: statusData?.progress.simulatorState },
    { label: "Harga dicek ulang", state: statusData?.progress.verificationState },
  ];

  const heading = isCompleted
    ? { title: "Toko contoh sudah siap", detail: "Anda bisa mulai mencoba lagi dari awal." }
    : isFailed
      ? {
          title: "Reset belum selesai",
          detail: "Perubahan harga masih ditahan supaya aman. Ulangi untuk melanjutkan.",
        }
      : isRunning
        ? {
            title: "Mengembalikan toko contoh",
            detail: "Tunggu sampai selesai. Halaman lain terkunci sebentar.",
          }
        : {
            title: "Reset toko contoh?",
            detail: "Harga dan stok di kedua toko contoh kembali seperti awal.",
          };

  return (
    <Dialog
      title={heading.title}
      description={heading.detail}
      closeLabel="Tutup dialog reset"
      size="sm"
      locked={isRunning}
      onClose={handleClose}
    >
      <DialogBody>
        {isRunning || isCompleted || isFailed ? (
          <ol aria-live="polite" className="space-y-3.5 text-[15px] leading-[22px]">
            {stages.map((stage) => {
              const state = stage.state ?? "PENDING";
              return (
                <li key={stage.label} className="flex items-center gap-3">
                  <span
                    aria-hidden="true"
                    className={cx(
                      "inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full",
                      state === "COMPLETED"
                        ? "bg-status-ok-bg text-status-ok"
                        : state === "FAILED"
                          ? "bg-danger-bg text-danger"
                          : state === "IN_PROGRESS"
                            ? "bg-info-bg"
                            : "border border-hairline",
                    )}
                  >
                    {state === "COMPLETED" && <Check className="h-4 w-4" />}
                    {state === "FAILED" && <X className="h-4 w-4" />}
                    {state === "IN_PROGRESS" && <Loader2 className="h-4 w-4 animate-spin" />}
                  </span>
                  <span
                    className={cx(
                      state === "IN_PROGRESS" && "font-semibold",
                      state === "PENDING" && "text-text-secondary",
                    )}
                  >
                    {stage.label}
                    <span className="sr-only">, {STAGE_TEXT[state] ?? "menunggu"}</span>
                  </span>
                </li>
              );
            })}
          </ol>
        ) : (
          <ul className="space-y-3 text-[15px] leading-[22px]">
            <li className="flex gap-3">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-warn" aria-hidden="true" />
              Usulan yang belum selesai tidak bisa dilanjutkan.
            </li>
            <li className="flex gap-3">
              <Check className="mt-0.5 h-5 w-5 shrink-0 text-status-ok" aria-hidden="true" />
              Modal yang sudah Anda isi dan riwayat tetap tersimpan.
            </li>
          </ul>
        )}

        {errorMsg && (
          <Notice
            tone="danger"
            role="alert"
            title={
              busyConflict ? "Masih ada harga yang sedang ditulis" : "Reset belum bisa dijalankan"
            }
          >
            {busyConflict ? "Tunggu sampai selesai, lalu coba lagi." : errorMsg}
          </Notice>
        )}
        <div role="status">
          {isCompleted && <Notice tone="ok">Harga dan stok sudah kembali seperti awal.</Notice>}
        </div>
      </DialogBody>

      <DialogFooter>
        {isCompleted ? (
          <Button variant="primary" onClick={handleClose}>
            Selesai
          </Button>
        ) : (
          <>
            <Button onClick={handleClose} disabled={isRunning}>
              Batal
            </Button>
            <Button
              variant="danger"
              onClick={() => void triggerReset(isFailed)}
              disabled={submitting || isRunning}
            >
              {submitting || isRunning ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                isFailed && <RotateCcw className="h-4 w-4" aria-hidden="true" />
              )}
              {isRunning ? "Mereset..." : isFailed ? "Ulangi reset" : "Reset sekarang"}
            </Button>
          </>
        )}
      </DialogFooter>
    </Dialog>
  );
}
