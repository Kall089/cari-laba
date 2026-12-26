"use client";

import type {
  ConnectionDto,
  ListConnectionsResponseDto,
  SimulatorFailMode,
  SyncConnectionResponseDto,
  UpdateConnectionFaultModeRequest,
  UpdateConnectionFaultModeResponseDto,
} from "@carilaba/domain";
import { SIMULATOR_FAIL_MODES } from "@carilaba/domain";
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  FlaskConical,
  Loader2,
  RefreshCw,
  Store,
  X,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { useSession } from "@/components/ui/session-provider";
import { apiGet, apiPatch, apiPost, generateClientUuid } from "@/lib/ui/api-client";
import {
  formatDateTimeId,
  formatPercentFromDecimalRate,
  formatProviderLabel,
  getBadgeClasses,
  SIMULATOR_FAIL_MODE_LABELS,
} from "@/lib/ui/format";

const CAPABILITY_ROWS: {
  readonly key: keyof ConnectionDto["capabilities"];
  readonly label: string;
}[] = [
  { key: "readProducts", label: "Baca katalog produk" },
  { key: "readPrice", label: "Baca harga aktual (read-back)" },
  { key: "writePrice", label: "Ubah harga (setelah persetujuan)" },
  { key: "readOrders", label: "Baca pesanan (MVP Lanjutan)" },
  { key: "readStock", label: "Baca stok (MVP Lanjutan)" },
  { key: "writeStock", label: "Ubah stok (Visi — nonaktif di MVP)" },
];

export default function TokoPage() {
  const { session } = useSession();
  const [connections, setConnections] = useState<ConnectionDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [savingFaultId, setSavingFaultId] = useState<string | null>(null);
  const [faultDrafts, setFaultDrafts] = useState<Record<string, SimulatorFailMode>>({});

  const loadConnections = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await apiGet<ListConnectionsResponseDto>("/api/connections");
      setConnections(res.items);
      const nextDrafts: Record<string, SimulatorFailMode> = {};
      for (const conn of res.items) {
        nextDrafts[conn.id] = conn.simulatorFailMode ?? "NORMAL";
      }
      setFaultDrafts(nextDrafts);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Gagal memuat daftar koneksi toko.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    async function init() {
      try {
        const res = await apiGet<ListConnectionsResponseDto>("/api/connections");
        if (cancelled) return;
        setConnections(res.items);
        const nextDrafts: Record<string, SimulatorFailMode> = {};
        for (const conn of res.items) {
          nextDrafts[conn.id] = conn.simulatorFailMode ?? "NORMAL";
        }
        setFaultDrafts(nextDrafts);
        setErrorMsg(null);
      } catch (err) {
        if (cancelled) return;
        setErrorMsg(err instanceof Error ? err.message : "Gagal memuat daftar koneksi toko.");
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

  async function handleSync(connection: ConnectionDto) {
    setSyncingId(connection.id);
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await apiPost<SyncConnectionResponseDto>(
        `/api/connections/${connection.id}/sync`,
        {},
        { idempotencyKey: generateClientUuid() },
      );
      setNotice(
        `Sinkronisasi ${connection.displayName} berhasil (${res.synced} listing diperbarui).`,
      );
      await loadConnections();
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : `Sinkronisasi ${connection.displayName} gagal.`,
      );
    } finally {
      setSyncingId(null);
    }
  }

  async function handleUpdateFaultMode(connection: ConnectionDto) {
    const mode = faultDrafts[connection.id] ?? "NORMAL";
    setSavingFaultId(connection.id);
    setErrorMsg(null);
    setNotice(null);
    try {
      const res = await apiPatch<UpdateConnectionFaultModeResponseDto>(
        `/api/connections/${connection.id}`,
        {
          failMode: mode,
          failListingId: null,
        } satisfies UpdateConnectionFaultModeRequest,
        { idempotencyKey: generateClientUuid() },
      );
      setNotice(`Mode simulasi gangguan ${connection.displayName} diperbarui ke ${res.failMode}.`);
      await loadConnections();
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : `Gagal mengubah mode gangguan ${connection.displayName}.`,
      );
    } finally {
      setSavingFaultId(null);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-extrabold tracking-tight text-text-primary">
            Toko &amp; Koneksi Simulator
          </h1>
          <p className="mt-1 text-sm text-text-secondary">
            Pantau status Toko Simulator A &amp; B, tarif potongan resmi (fee rate), kapabilitas
            provider, sinkronisasi katalog, serta kontrol simulasi gangguan untuk uji ketahanan.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void loadConnections()}
          disabled={loading}
          className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-border-control/60 bg-surface-card px-3.5 py-2 text-xs font-semibold text-text-primary hover:bg-surface-canvas disabled:opacity-50"
        >
          <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} aria-hidden="true" />
          <span>Muat ulang</span>
        </button>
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

      {loading ? (
        <p className="text-sm text-text-secondary">Memuat daftar koneksi toko...</p>
      ) : connections.length === 0 ? (
        <div className="rounded-[18px] border border-border-control/30 bg-surface-card p-8 text-center text-sm text-text-secondary">
          Belum ada koneksi toko yang terdaftar pada workspace ini.
        </div>
      ) : (
        <div className="grid gap-5 lg:grid-cols-2">
          {connections.map((conn) => {
            const isSyncing = syncingId === conn.id;
            const isSavingFault = savingFaultId === conn.id;
            const statusTone = conn.status === "CONNECTED" ? "ok" : "danger";

            return (
              <article
                key={conn.id}
                className="flex flex-col justify-between rounded-[18px] border border-border-control/30 bg-surface-card p-6 shadow-sm"
              >
                <div className="space-y-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="flex items-start gap-3">
                      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-surface-canvas text-text-primary">
                        <Store className="h-5 w-5" aria-hidden="true" />
                      </div>
                      <div>
                        <h2 className="text-lg font-bold text-text-primary">{conn.displayName}</h2>
                        <p className="text-xs text-text-secondary">
                          {formatProviderLabel(conn.provider)} · Kode: <code>{conn.provider}</code>
                        </p>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {conn.isSimulator && (
                        <span className="inline-flex items-center gap-1 rounded-lg border border-amber-700/35 bg-amber-100 px-2.5 py-0.5 text-xs font-bold text-amber-950">
                          <FlaskConical className="h-3.5 w-3.5" aria-hidden="true" />
                          SIMULATOR
                        </span>
                      )}
                      <span
                        className={`inline-flex rounded-lg border px-2.5 py-0.5 text-xs font-semibold ${getBadgeClasses(
                          statusTone,
                        )}`}
                      >
                        {conn.status}
                      </span>
                    </div>
                  </div>

                  {/* Authoritative Fee Rate & Freshness */}
                  <dl className="grid grid-cols-2 gap-3 rounded-xl border border-border-control/20 bg-surface-canvas p-3.5 text-xs">
                    <div>
                      <dt className="text-text-secondary">Tarif Potongan Toko (Fee Rate)</dt>
                      <dd className="mt-1 text-base font-extrabold text-text-primary">
                        {formatPercentFromDecimalRate(conn.feeRate, "Belum diatur")}
                      </dd>
                    </div>
                    <div>
                      <dt className="text-text-secondary">Sinkronisasi Terakhir</dt>
                      <dd className="mt-1 font-semibold text-text-primary">
                        {formatDateTimeId(conn.lastSyncedAt, "Belum pernah disinkronkan")}
                      </dd>
                    </div>
                  </dl>

                  {conn.lastSyncErrorCode && (
                    <div
                      role="alert"
                      className="rounded-xl border border-danger/40 bg-danger/10 p-3 text-xs text-danger"
                    >
                      Gangguan sinkronisasi terakhir: <strong>{conn.lastSyncErrorCode}</strong>
                    </div>
                  )}

                  {/* Capabilities */}
                  <div>
                    <h3 className="text-xs font-bold uppercase tracking-wide text-text-secondary">
                      Kapabilitas Koneksi
                    </h3>
                    <ul className="mt-2 grid gap-1.5 text-xs sm:grid-cols-2">
                      {CAPABILITY_ROWS.map((cap) => {
                        const enabled = conn.capabilities[cap.key];
                        return (
                          <li
                            key={cap.key}
                            className="flex items-center gap-2 rounded-lg border border-border-control/20 bg-surface-canvas px-2.5 py-1.5"
                          >
                            {enabled ? (
                              <Check
                                className="h-3.5 w-3.5 shrink-0 text-status-ok"
                                aria-hidden="true"
                              />
                            ) : (
                              <X
                                className="h-3.5 w-3.5 shrink-0 text-text-secondary"
                                aria-hidden="true"
                              />
                            )}
                            <span
                              className={
                                enabled ? "font-medium text-text-primary" : "text-text-secondary"
                              }
                            >
                              {cap.label}
                            </span>
                          </li>
                        );
                      })}
                    </ul>
                  </div>

                  {/* Simulator Fault Control */}
                  {conn.isSimulator && session?.workspace.isDemo && (
                    <div className="rounded-xl border border-border-control/25 bg-surface-canvas p-3.5">
                      <label
                        htmlFor={`fault-mode-${conn.id}`}
                        className="block text-xs font-bold text-text-primary"
                      >
                        Mode Simulasi Gangguan (Khusus Uji Demo)
                      </label>
                      <p className="mt-0.5 text-[11px] text-text-secondary">
                        Uji bagaimana worker dan rekonsiliasi menangani timeout, rate limit, atau
                        konflik harga secara aman.
                      </p>
                      <div className="mt-2 flex flex-wrap items-center gap-2">
                        <select
                          id={`fault-mode-${conn.id}`}
                          value={faultDrafts[conn.id] ?? "NORMAL"}
                          onChange={(e) =>
                            setFaultDrafts((prev) => ({
                              ...prev,
                              [conn.id]: e.target.value as SimulatorFailMode,
                            }))
                          }
                          className="min-h-[44px] flex-1 rounded-xl border border-border-control bg-surface-card px-3 text-xs text-text-primary"
                        >
                          {SIMULATOR_FAIL_MODES.map((mode) => (
                            <option key={mode} value={mode}>
                              {SIMULATOR_FAIL_MODE_LABELS[mode]}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          onClick={() => void handleUpdateFaultMode(conn)}
                          disabled={isSavingFault}
                          className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-border-control bg-surface-card px-3.5 py-2 text-xs font-bold text-text-primary hover:bg-surface-canvas disabled:opacity-50"
                        >
                          {isSavingFault && (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                          )}
                          <span>Terapkan Mode</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                <div className="mt-5 flex items-center justify-end border-t border-border-control/20 pt-4">
                  <button
                    type="button"
                    onClick={() => void handleSync(conn)}
                    disabled={isSyncing}
                    className="inline-flex min-h-[44px] items-center gap-2 rounded-xl bg-action-bg px-4 py-2 text-xs font-bold text-on-action hover:brightness-95 disabled:opacity-50"
                  >
                    {isSyncing ? (
                      <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    ) : (
                      <RefreshCw className="h-4 w-4" aria-hidden="true" />
                    )}
                    <span>{isSyncing ? "Menyinkronkan..." : "Sinkronkan Katalog"}</span>
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
