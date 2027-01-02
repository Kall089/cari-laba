"use client";

import type {
  ConnectionDto,
  ListConnectionsResponseDto,
  NestedListingDto,
  SimulatorFailMode,
  SyncConnectionResponseDto,
  UpdateConnectionFaultModeRequest,
  UpdateConnectionFaultModeResponseDto,
} from "@carilaba/domain";
import { SIMULATOR_FAIL_MODES } from "@carilaba/domain";
import { Check, ChevronDown, Loader2, Minus, RefreshCw, Store } from "lucide-react";
import { useCallback, useEffect, useState, type ReactNode } from "react";

import { Banner } from "@/components/ui/blocks";
import {
  Button,
  Card,
  CardTitle,
  cx,
  EmptyState,
  LoadError,
  Notice,
  PageHeader,
  Select,
  SkeletonRows,
  StatusText,
  Toast,
  type ToastMessage,
} from "@/components/ui/primitives";
import { StoreMark } from "@/components/ui/product-visuals";
import { useSession } from "@/components/ui/session-provider";
import { apiGet, apiPatch, apiPost, generateClientUuid } from "@/lib/ui/api-client";
import { fetchCatalogPart } from "@/lib/ui/catalog";
import {
  displayName,
  formatCount,
  formatDayTimeId,
  formatRatePercent,
  getConnectionStatusPresentation,
  lowerFirst,
  profitLevel,
  relativeBarPercent,
  SIMULATOR_FAIL_MODE_COPY,
  TARGET_MARGIN_RATE,
} from "@/lib/ui/format";

/** Hitungan per toko membaca sampai 1.000 produk, sama dengan grafik di Beranda. */
const COUNT_PAGES = 10;
const target = formatRatePercent(TARGET_MARGIN_RATE);

const CAPABILITY_ROWS: {
  readonly key: keyof ConnectionDto["capabilities"];
  readonly label: string;
}[] = [
  { key: "readProducts", label: "Membaca daftar produk" },
  { key: "readPrice", label: "Membaca harga" },
  { key: "writePrice", label: "Mengubah harga setelah Anda setujui" },
  { key: "readOrders", label: "Membaca pesanan" },
  { key: "readStock", label: "Membaca stok" },
  { key: "writeStock", label: "Mengubah stok" },
];

export default function TokoPage() {
  const { session } = useSession();
  const [connections, setConnections] = useState<readonly ConnectionDto[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [toast, setToast] = useState<ToastMessage | null>(null);
  const [syncing, setSyncing] = useState(false);
  /** `null` selama belum terbaca; kartu tokonya tetap tampil tanpa hitungan ini. */
  const [listings, setListings] = useState<readonly NestedListingDto[] | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    try {
      const res = await apiGet<ListConnectionsResponseDto>("/api/connections", signal);
      setConnections(res.items);
      setLoadError(null);
      fetchCatalogPart(signal, COUNT_PAGES)
        .then(({ items }) => setListings(items.flatMap((product) => product.listings)))
        .catch(() => undefined);
    } catch (err) {
      if (signal?.aborted) return;
      setLoadError(err instanceof Error ? err.message : "Periksa internet Anda.");
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void Promise.resolve().then(() => load(controller.signal));
    return () => controller.abort();
  }, [load]);

  /** Satu toko yang gagal tidak menghentikan toko lain; hasil tiap toko dilaporkan apa adanya. */
  async function handleSync(targets: readonly ConnectionDto[]) {
    setSyncing(true);
    setActionError(null);
    setToast(null);
    const succeeded: string[] = [];
    const failed: string[] = [];
    for (const target of targets) {
      const name = displayName(target.displayName);
      try {
        const res = await apiPost<SyncConnectionResponseDto>(
          `/api/connections/${target.id}/sync`,
          {},
          { idempotencyKey: generateClientUuid() },
        );
        succeeded.push(`${name} ${res.synced} harga`);
      } catch (err) {
        failed.push(`${name}: ${err instanceof Error ? err.message : "gagal."}`);
      }
    }
    await load();
    if (succeeded.length > 0) {
      setToast({ title: "Data terbaru sudah diambil", detail: `${succeeded.join(", ")}.` });
    }
    if (failed.length > 0) setActionError(failed.join(" "));
    setSyncing(false);
    window.dispatchEvent(new Event("carilaba:proposals-changed"));
  }

  const active = connections?.filter((conn) => conn.status === "CONNECTED") ?? [];
  const simulators = session?.workspace.isDemo
    ? (connections?.filter((conn) => conn.isSimulator) ?? [])
    : [];

  return (
    <div className="space-y-4 md:space-y-6">
      <PageHeader title="Toko" description="Sumber harga dan produk Anda." />

      {loadError && <LoadError message={loadError} onRetry={() => void load()} />}
      {actionError && (
        <Notice
          tone="danger"
          role="alert"
          title="Belum berhasil"
          onDismiss={() => setActionError(null)}
        >
          {actionError}
        </Notice>
      )}

      {!connections ? (
        loading && <SkeletonRows rows={3} label="Memuat daftar toko..." className="h-40" />
      ) : connections.length === 0 ? (
        <Card>
          <EmptyState icon={Store} title="Belum ada toko tersambung">
            Toko yang tersambung akan muncul di halaman ini.
          </EmptyState>
        </Card>
      ) : (
        <>
          <Banner
            id="stores-connected"
            title={
              active.length === connections.length
                ? `${connections.length} toko tersambung`
                : `${active.length} dari ${connections.length} toko tersambung`
            }
            detail="Ambil data lagi bila ada harga yang Anda ubah langsung di toko."
          >
            <Button
              variant="primary"
              disabled={syncing}
              onClick={() => void handleSync(connections)}
            >
              <RefreshCw className={cx("h-4 w-4", syncing && "animate-spin")} aria-hidden="true" />
              {syncing ? "Mengambil data..." : "Ambil data terbaru"}
            </Button>
          </Banner>

          <div className="grid gap-4 md:gap-6 xl:grid-cols-[minmax(0,1fr)_340px]">
            <div className="grid min-w-0 gap-4 md:gap-6">
              {connections.map((conn) => (
                <StoreCard
                  key={conn.id}
                  connection={conn}
                  listings={listings?.filter((entry) => entry.connectionId === conn.id) ?? null}
                  busy={syncing}
                  onRetry={() => void handleSync([conn])}
                />
              ))}
            </div>
            <Capabilities connections={connections} />
          </div>
          {simulators.length > 0 && (
            <FaultTests
              connections={simulators}
              onApplied={async (message) => {
                setToast(message);
                await load();
              }}
              onError={setActionError}
            />
          )}
        </>
      )}

      <Toast message={toast} onClose={() => setToast(null)} />
    </div>
  );
}

function StoreCard({
  connection,
  listings,
  busy,
  onRetry,
}: {
  readonly connection: ConnectionDto;
  readonly listings: readonly NestedListingDto[] | null;
  readonly busy: boolean;
  readonly onRetry: () => void;
}) {
  const headingId = `conn-${connection.id}`;
  return (
    <Card aria-labelledby={headingId} className="@container flex flex-col">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <StoreMark provider={connection.provider} size="lg" />
        <div className="min-w-0 flex-1">
          <CardTitle id={headingId}>{displayName(connection.displayName)}</CardTitle>
          <p className="mt-0.5 text-[13px] leading-5 text-text-secondary">
            {connection.isSimulator && (
              <>
                <span>Simulator</span>,{" "}
              </>
            )}
            data diambil {lowerFirst(formatDayTimeId(connection.lastSyncedAt, "belum pernah"))}
          </p>
        </div>
        <StatusText
          value={getConnectionStatusPresentation(connection.status)}
          className="@max-sm:w-full"
        />
      </div>
      <dl className="mt-6 mb-auto grid gap-x-10 gap-y-5 @lg:grid-cols-2">
        <StoreFact
          label="Potongan tiap penjualan"
          value={connection.feeRate ? formatRatePercent(connection.feeRate) : "Belum ada"}
          bar={[{ fill: "bg-chart-cost", percent: relativeBarPercent(connection.feeRate, 1) }]}
          note="Diambil toko dari harga jual."
        />
        <StoreHealth listings={listings} />
      </dl>
      {connection.lastSyncErrorCode && (
        <Notice
          tone="danger"
          className="mt-5"
          title="Pengambilan data terakhir gagal"
          action={
            <Button disabled={busy} onClick={onRetry}>
              Coba lagi
            </Button>
          }
        >
          Kode kendala: {connection.lastSyncErrorCode}
        </Notice>
      )}
    </Card>
  );
}

/** Berapa harga di toko ini yang untungnya sudah sampai target. Marginnya dari backend. */
function StoreHealth({ listings }: { readonly listings: readonly NestedListingDto[] | null }) {
  const label = `Untung sudah ${target} atau lebih`;
  if (!listings) return <StoreFact label={label} value="Dihitung..." bar={[]} note=" " />;
  if (listings.length === 0) {
    return (
      <StoreFact label={label} value="Belum ada" bar={[]} note="Belum ada barang di toko ini." />
    );
  }
  const margins = listings.flatMap(({ profitability }) =>
    profitability?.eligible && profitability.margin ? [profitability.margin] : [],
  );
  const reached = margins.filter((margin) => profitLevel(margin) === "reached").length;
  const below = margins.length - reached;
  const unknown = listings.length - margins.length;
  const share = (count: number) => relativeBarPercent(String(count), listings.length);
  const rest = [
    below > 0 && `${formatCount(below)} belum sampai`,
    unknown > 0 && `${formatCount(unknown)} belum bisa dihitung`,
  ].filter(Boolean);
  return (
    <StoreFact
      label={label}
      value={
        <>
          {formatCount(reached)}{" "}
          <span className="text-sm leading-5 font-normal tracking-normal text-text-secondary">
            dari {formatCount(listings.length)} harga
          </span>
        </>
      }
      bar={[
        { fill: "bg-chart-good", percent: share(reached) },
        { fill: "bg-chart-thin", percent: share(below) },
      ]}
      note={rest.length > 0 ? `${rest.join(", ")}.` : "Semuanya sudah sampai target."}
    />
  );
}

/** Satu angka dengan batangnya; kedua angka di kartu toko bentuknya sama supaya mudah dibandingkan. */
function StoreFact({
  label,
  value,
  bar,
  note,
}: {
  readonly label: string;
  readonly value: ReactNode;
  readonly bar: readonly { readonly fill: string; readonly percent: number }[];
  readonly note: string;
}) {
  return (
    <div>
      <dt className="text-sm leading-5 text-text-secondary">{label}</dt>
      <dd className="mt-1 text-[28px] leading-9 font-extrabold tracking-[-0.03em] tabular-nums">
        {value}
      </dd>
      <dd aria-hidden="true" className="mt-2 flex h-3 gap-0.5 rounded-[4px] bg-chart-track">
        {bar
          .filter(({ percent }) => percent > 0)
          .map(({ fill, percent }) => (
            <span
              key={fill}
              className={cx("rounded-[4px]", fill)}
              style={{ width: `${percent}%` }}
            />
          ))}
      </dd>
      <dd className="mt-2 min-h-[18px] text-[13px] leading-[18px] text-text-secondary">{note}</dd>
    </div>
  );
}

/** Yang sudah bisa di atas, yang belum di bawah. Penanda toko hanya muncul bila tokonya berbeda. */
function Capabilities({ connections }: { readonly connections: readonly ConnectionDto[] }) {
  const rows = CAPABILITY_ROWS.map((row) => ({
    ...row,
    stores: connections.filter((conn) => conn.capabilities[row.key]),
  })).sort((a, b) => Number(b.stores.length > 0) - Number(a.stores.length > 0));
  return (
    <Card aria-labelledby="capability-heading" className="flex min-w-0 flex-col">
      <CardTitle id="capability-heading">Yang bisa dilakukan CariLaba</CardTitle>
      <table className="mt-3 w-full text-left text-[15px] leading-5">
        <tbody className="divide-y divide-hairline">
          {rows.map(({ key, label, stores }) => {
            const able = stores.length > 0;
            const Icon = able ? Check : Minus;
            return (
              <tr key={key}>
                <th scope="row" className="py-3 pr-3 font-medium">
                  <span className="flex items-start gap-3">
                    <Icon
                      className={cx(
                        "h-5 w-5 shrink-0",
                        able ? "text-status-ok" : "text-text-secondary",
                      )}
                      aria-hidden="true"
                    />
                    <span className={cx(!able && "text-text-secondary")}>{label}</span>
                  </span>
                </th>
                <td className="py-3 text-right text-[13px] leading-5 whitespace-nowrap text-text-secondary">
                  {!able ? (
                    "Belum bisa"
                  ) : stores.length === connections.length ? (
                    <span className="sr-only">Bisa di semua toko</span>
                  ) : (
                    <span className="flex justify-end gap-1.5">
                      {stores.map((store) => (
                        <StoreMark key={store.id} provider={store.provider} />
                      ))}
                      <span className="sr-only">
                        Bisa di{" "}
                        {stores.map((store) => displayName(store.displayName)).join(" dan ")}
                      </span>
                    </span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="mt-auto border-t border-hairline pt-4 text-[13px] leading-[18px] text-text-secondary">
        Toko asli seperti Shopee dan Tokopedia belum bisa disambungkan di versi ini.
      </p>
    </Card>
  );
}

interface FaultTestProps {
  readonly onApplied: (message: ToastMessage) => Promise<void>;
  readonly onError: (message: string) => void;
}

/**
 * Khusus workspace demo: mengatur cara simulator menjawab perubahan harga berikutnya. Tertutup
 * karena hanya dipakai saat menguji kegagalan; gangguan yang sedang aktif tetap tertulis.
 */
function FaultTests({
  connections,
  ...props
}: FaultTestProps & { readonly connections: readonly ConnectionDto[] }) {
  const active = connections.filter(
    ({ simulatorFailMode }) => simulatorFailMode && simulatorFailMode !== "NORMAL",
  );
  return (
    <details className="group rounded-card border border-hairline bg-surface-card">
      <summary className="flex min-h-16 list-none items-center gap-4 rounded-card px-4 py-3.5 transition-colors hover:bg-surface-subtle sm:px-6 [&::-webkit-details-marker]:hidden">
        <span className="min-w-0 flex-1">
          <h2 className="text-[15px] leading-5 font-semibold">Uji gangguan toko contoh</h2>
          <span
            className={cx(
              "mt-0.5 block text-[13px] leading-[18px]",
              active.length > 0 ? "font-medium text-warn" : "text-text-secondary",
            )}
          >
            {active.length > 0
              ? `Sedang aktif di ${active.map((conn) => displayName(conn.displayName)).join(" dan ")}`
              : "Khusus demo, untuk mencoba saat toko menolak atau lambat menjawab"}
          </span>
        </span>
        <ChevronDown
          className="h-5 w-5 shrink-0 text-text-secondary transition-transform group-open:rotate-180"
          aria-hidden="true"
        />
      </summary>
      <div className="grid gap-x-12 gap-y-6 border-t border-hairline px-4 py-5 sm:px-6 md:grid-cols-2">
        {connections.map((connection) => (
          <FaultTest key={connection.id} connection={connection} {...props} />
        ))}
      </div>
    </details>
  );
}

function FaultTest({
  connection,
  onApplied,
  onError,
}: FaultTestProps & { readonly connection: ConnectionDto }) {
  const name = displayName(connection.displayName);
  const current = connection.simulatorFailMode ?? "NORMAL";
  const [saving, setSaving] = useState(false);
  /** Pilihan yang belum disimpan. */
  const [draft, setDraft] = useState<SimulatorFailMode | null>(null);
  const mode = draft ?? current;

  async function apply() {
    setSaving(true);
    try {
      const res = await apiPatch<UpdateConnectionFaultModeResponseDto>(
        `/api/connections/${connection.id}`,
        { failMode: mode, failListingId: null } satisfies UpdateConnectionFaultModeRequest,
        { idempotencyKey: generateClientUuid() },
      );
      await onApplied({
        title: "Uji gangguan diterapkan",
        detail: `${name}: ${SIMULATOR_FAIL_MODE_COPY[res.failMode].label.toLowerCase()}.`,
      });
      setDraft(null);
    } catch (err) {
      onError(err instanceof Error ? err.message : `Uji gangguan ${name} belum tersimpan.`);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div>
      <div className="flex items-end gap-2.5">
        <Select
          label={name}
          className="min-w-0 flex-1"
          value={mode}
          disabled={saving}
          onChange={(e) =>
            setDraft(SIMULATOR_FAIL_MODES.find((entry) => entry === e.target.value) ?? null)
          }
        >
          {SIMULATOR_FAIL_MODES.map((entry) => (
            <option key={entry} value={entry}>
              {SIMULATOR_FAIL_MODE_COPY[entry].label}
            </option>
          ))}
        </Select>
        <Button
          aria-label={`Terapkan untuk ${name}`}
          onClick={() => void apply()}
          disabled={saving || mode === current}
        >
          {saving && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
          Terapkan
        </Button>
      </div>
      <p className="mt-2 text-[13px] leading-[18px] text-text-secondary">
        {SIMULATOR_FAIL_MODE_COPY[mode].hint}
      </p>
    </div>
  );
}
