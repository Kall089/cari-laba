"use client";

import type {
  ActivityCategory,
  ActivityItemDto,
  ExecutionStatus,
  ListActivityResponseDto,
} from "@carilaba/domain";
import {
  Calculator,
  Check,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleX,
  Clock,
  FileText,
  MessageSquareText,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  SquarePen,
  Store,
  Tag,
  UserRound,
  type LucideIcon,
} from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { createElement, Suspense, useCallback, useEffect, useState } from "react";

import {
  LIST_BAND_CLASS,
  LIST_BODY_CLASS,
  LIST_HEADER_CLASS,
  ListCard,
  ROW_LINK_CLASS,
} from "@/components/ui/blocks";
import {
  Button,
  buttonClass,
  CardTitle,
  cx,
  EmptyState,
  LoadError,
  Notice,
  PageHeader,
  Pagination,
  Select,
  Sheet,
  SkeletonRows,
  StatusText,
} from "@/components/ui/primitives";
import {
  PriceChange,
  ProductImage,
  ProductStage,
  StoreName,
} from "@/components/ui/product-visuals";
import { useSession } from "@/components/ui/session-provider";
import {
  mergeAgentRuns,
  mergeRepeats,
  runIdOf,
  type ActivityRowData,
} from "@/lib/ui/activity-rows";
import { fetchRunTitles } from "@/lib/ui/agent-recent";
import { apiGet } from "@/lib/ui/api-client";
import { useListingInfo, type ListingInfo } from "@/lib/ui/catalog";
import {
  displayName,
  formatDayId,
  formatDayTimeId,
  formatIdr,
  formatProviderLabel,
  formatTimeId,
  getExecutionStatusPresentation,
  getProposalStatusPresentation,
  lowerFirst,
  upperFirst,
  type StatusPresentation,
} from "@/lib/ui/format";
import { useCursorPages } from "@/lib/ui/use-cursor-pages";
import { useRefreshOnReturn } from "@/lib/ui/use-refresh-on-return";

const PAGE_SIZE = 25;

const CATEGORY_OPTIONS: { readonly value: ActivityCategory | ""; readonly label: string }[] = [
  { value: "", label: "Semua jenis" },
  { value: "AGENT", label: "Agent" },
  { value: "DECISION", label: "Keputusan" },
  { value: "EXECUTION", label: "Harga" },
  { value: "CATALOG", label: "Produk" },
  { value: "SYSTEM", label: "Lainnya" },
];

const STATUS_MEANINGS: readonly { value: StatusPresentation; meaning: string }[] = [
  {
    value: getExecutionStatusPresentation("VERIFIED"),
    meaning: "Harga di toko cocok dengan yang Anda setujui.",
  },
  {
    value: getExecutionStatusPresentation("UNVERIFIED"),
    meaning: "Harga belum bisa dipastikan. Cek langsung di toko.",
  },
  {
    value: getExecutionStatusPresentation("FAILED"),
    meaning: "Toko menolak perubahannya. Harga lama tetap berlaku.",
  },
  {
    value: getProposalStatusPresentation("EXPIRED"),
    meaning: "Tidak diputuskan dalam 15 menit. Harga tidak berubah.",
  },
];

/** Status saat kejadian dicatat. Status percobaan yang terbaru ada di buktinya. */
const EXECUTION_EVENT_STATUS: Partial<Record<string, ExecutionStatus>> = {
  EXECUTION_VERIFIED: "VERIFIED",
  EXECUTION_RECONCILED_VERIFIED: "VERIFIED",
  EXECUTION_FAILED: "FAILED",
  EXECUTION_RECONCILED_FAILED: "FAILED",
  EXECUTION_STALE: "STALE",
  EXECUTION_RECONCILED_STALE: "STALE",
  EXECUTION_EXPIRED: "EXPIRED",
  EXECUTION_RETRY_EXPIRED: "EXPIRED",
  EXECUTION_UNVERIFIED_QUARANTINED: "UNVERIFIED",
};

function eventStatus(eventType: string): StatusPresentation | null {
  const execution = EXECUTION_EVENT_STATUS[eventType];
  if (execution) return getExecutionStatusPresentation(execution);
  switch (eventType) {
    case "PROPOSAL_APPROVED":
      return getProposalStatusPresentation("APPROVED");
    case "PROPOSAL_REJECTED":
      return getProposalStatusPresentation("REJECTED");
    case "PROPOSAL_EXPIRED":
      return getProposalStatusPresentation("EXPIRED");
    default:
      return null;
  }
}

/** Warna hanya untuk yang dicari pemilik: percakapan Agent dan keputusannya sendiri. */
const EVENT_LOOKS: readonly (readonly [RegExp, LucideIcon, string?])[] = [
  [/^PROPOSAL_APPROVED/, CircleCheck, "bg-status-ok-bg text-status-ok"],
  [/^PROPOSAL_REJECTED/, CircleX, "bg-danger-bg text-danger"],
  [/^PROPOSAL_EXPIRED/, Clock],
  [/^PROPOSAL_REVISED|^PRODUCT_COST/, SquarePen],
  [/^PROPOSAL_/, FileText],
  [/^AGENT_/, MessageSquareText, "bg-action-soft text-text-primary"],
  [/^PRICE_RECOMMENDATIONS/, Calculator],
  [/^EXECUTION_/, Tag],
  [/SYNCED$/, RefreshCw],
  [/^CONNECTION_/, Store],
  [/^DEMO_RESET/, RotateCcw],
  [/^GEMINI_/, ShieldCheck],
  [/^AUTH_/, UserRound],
];

/** Harga yang sudah terbaca cocok di toko. Kejadian lain memakai kalimatnya sendiri. */
const isPriceProof = ({ eventType, evidence }: ActivityItemDto) =>
  EXECUTION_EVENT_STATUS[eventType] === "VERIFIED" && Boolean(evidence.targetPrice);

/** Kalimat dari server tanpa titik penutup, karena dipakai sebagai judul baris. */
const titleOf = (item: ActivityItemDto) => item.summary.replace(/\.$/, "");
const actorOf = (item: ActivityItemDto) =>
  item.actor.actorType === "USER" ? "Anda" : item.actor.label;

/**
 * Harga yang terbukti berubah cukup disebut barang dan harganya; statusnya ada di kanan. Percakapan
 * Agent memakai hasilnya sebagai judul, supaya barisnya tidak semuanya berbunyi sama.
 */
function rowText(
  { item, repeats }: ActivityRowData,
  info: ListingInfo | undefined,
  runTitle: string | undefined,
) {
  if (!info) {
    const times = repeats.length > 0 ? `, ${repeats.length + 1} kali` : "";
    return runTitle
      ? { title: runTitle, detail: `Percakapan Agent${times}` }
      : { title: titleOf(item), detail: `${actorOf(item)}${times}` };
  }
  const store = formatProviderLabel(info.provider);
  return isPriceProof(item)
    ? { title: displayName(info.name), detail: store }
    : { title: titleOf(item), detail: `${displayName(info.name)}, ${store}` };
}

interface HistoryPage {
  readonly list: ListActivityResponseDto;
  /** Hasil tiap percakapan Agent, menurut ID percakapannya. */
  readonly runTitles: ReadonlyMap<string, string>;
}

interface DayGroup {
  readonly day: string;
  /** "Sabtu, 2 Januari" di bawah "Hari ini" dan "Kemarin"; cukup "Kamis" bila tanggalnya sudah tertulis. */
  readonly date: string;
  readonly rows: ActivityRowData[];
}

const weekdayFormatter = new Intl.DateTimeFormat("id-ID", { weekday: "long" });
const dateFormatter = new Intl.DateTimeFormat("id-ID", {
  weekday: "long",
  day: "numeric",
  month: "long",
});

/** Urutan API dipertahankan; hanya diberi kepala tanggal. */
function groupByDay(rows: readonly ActivityRowData[]): readonly DayGroup[] {
  const groups: DayGroup[] = [];
  for (const row of rows) {
    const day = formatDayId(row.item.createdAt);
    const last = groups[groups.length - 1];
    if (last?.day === day) last.rows.push(row);
    else {
      const formatter = /^\d/.test(day) ? weekdayFormatter : dateFormatter;
      groups.push({ day, date: formatter.format(new Date(row.item.createdAt)), rows: [row] });
    }
  }
  return groups;
}

function RiwayatPageContent() {
  const searchParams = useSearchParams();
  const { session } = useSession();
  const currentEpoch = session?.workspace.resetEpoch ?? 0;
  const proposalId = searchParams.get("proposalId");
  const executionId = searchParams.get("executionId");
  const agentRunId = searchParams.get("agentRunId");

  const [category, setCategory] = useState<ActivityCategory | "">(
    CATEGORY_OPTIONS.find(({ value }) => value === searchParams.get("category"))?.value ?? "",
  );
  const [epoch, setEpoch] = useState("");
  const { page, cursor, goNext, goPrevious } = useCursorPages(
    JSON.stringify([category, epoch, proposalId, executionId, agentRunId]),
  );
  const [result, setResult] = useState<HistoryPage | null>(null);
  /** `undefined` selama pemilik belum menekan apa pun. */
  const [openId, setOpenId] = useState<string | null | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
      if (category) params.set("category", category);
      if (epoch) params.set("resetEpoch", epoch);
      if (proposalId) params.set("proposalId", proposalId);
      if (executionId) params.set("executionId", executionId);
      if (agentRunId) params.set("agentRunId", agentRunId);
      if (cursor) params.set("cursor", cursor);
      try {
        const list = await apiGet<ListActivityResponseDto>(`/api/activity?${params}`, signal);
        const runTitles = await fetchRunTitles(
          list.items.flatMap((item) => runIdOf(item) ?? []),
          signal,
        );
        if (signal?.aborted) return;
        setResult({ list, runTitles });
        setErrorMsg(null);
      } catch (err) {
        if (signal?.aborted) return;
        setErrorMsg(err instanceof Error ? err.message : "Periksa internet Anda.");
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [category, epoch, proposalId, executionId, agentRunId, cursor],
  );

  useEffect(() => {
    const controller = new AbortController();
    void Promise.resolve().then(() => load(controller.signal));
    return () => controller.abort();
  }, [load]);

  useRefreshOnReturn(() => void load());

  const items = result?.list.items ?? [];
  const listings = useListingInfo(items.some((item) => item.links.listingId));
  const infoOf = (item: ActivityItemDto) => listings.get(item.links.listingId ?? "");
  const titleFor = (item: ActivityItemDto) => result?.runTitles.get(runIdOf(item) ?? "");
  // Saat membuka satu percakapan, tiap catatannya tampil apa adanya.
  const rows = agentRunId
    ? items.map((item) => ({ item, earlier: [], repeats: [] }))
    : mergeRepeats(
        mergeAgentRuns(items),
        (item) => `${formatDayId(item.createdAt)} ${titleFor(item) ?? item.summary}`,
      );
  const linkLabel = executionId
    ? "satu perubahan harga"
    : proposalId
      ? "satu usulan"
      : agentRunId
        ? "satu percakapan Agent"
        : null;

  // Dari tautan "Lihat bukti" untuk satu harga, buktinya langsung terbuka.
  const priced = linkLabel ? rows.filter(({ item }) => hasPrices(item)) : [];
  const onlyProof =
    new Set(priced.map(({ item }) => item.links.listingId)).size === 1 ? priced[0] : undefined;
  const open = openId === undefined ? onlyProof : rows.find(({ item }) => item.id === openId);

  return (
    <div className="space-y-4 md:space-y-6">
      <PageHeader
        title="Riwayat"
        description="Semua keputusan dan perubahan harga, lengkap dengan buktinya."
      />

      {errorMsg && <LoadError message={errorMsg} onRetry={() => void load()} />}
      {linkLabel && (
        <Notice
          tone="neutral"
          action={
            <Link href="/riwayat" className={buttonClass("secondary")}>
              Tampilkan semua
            </Link>
          }
        >
          Hanya menampilkan catatan {linkLabel}.
        </Notice>
      )}

      <ListCard aria-label="Daftar riwayat">
        <div className={LIST_HEADER_CLASS}>
          <div className="mr-auto max-sm:sr-only">
            <CardTitle>Catatan kejadian</CardTitle>
          </div>
          <Select
            quiet
            label="Saring jenis catatan"
            labelHidden
            className="max-sm:min-w-32 max-sm:flex-1 sm:w-38"
            value={category}
            onChange={(event) =>
              setCategory(
                CATEGORY_OPTIONS.find(({ value }) => value === event.target.value)?.value ?? "",
              )
            }
          >
            {CATEGORY_OPTIONS.map(({ value, label }) => (
              <option key={value || "ALL"} value={value}>
                {label}
              </option>
            ))}
          </Select>
          {currentEpoch > 0 && (
            <Select
              quiet
              label="Sesi toko contoh"
              labelHidden
              className="max-sm:min-w-32 max-sm:flex-1 sm:w-38"
              value={epoch}
              onChange={(e) => setEpoch(e.target.value)}
            >
              <option value="">Semua sesi</option>
              {Array.from({ length: currentEpoch + 1 }, (_, index) => currentEpoch - index).map(
                (value) => (
                  <option key={value} value={value}>
                    {value === currentEpoch ? "Sesi sekarang" : `Sesi ${value}`}
                  </option>
                ),
              )}
            </Select>
          )}
        </div>

        {!result ? (
          loading && (
            <div className="sm:px-6 sm:pb-6">
              <SkeletonRows rows={6} label="Memuat riwayat..." className="h-14" />
            </div>
          )
        ) : items.length === 0 ? (
          <div className={LIST_BODY_CLASS}>
            <EmptyState
              icon={Clock}
              title={category || epoch ? "Tidak ada catatan di sini" : "Belum ada riwayat"}
              action={
                category || epoch ? (
                  <Button
                    onClick={() => {
                      setCategory("");
                      setEpoch("");
                    }}
                  >
                    Tampilkan semua
                  </Button>
                ) : (
                  <Link href="/agent" className={buttonClass("primary")}>
                    Buka Agent
                  </Link>
                )
              }
            >
              {category || epoch
                ? "Coba jenis catatan atau sesi lain."
                : "Keputusan dan perubahan harga akan muncul di sini."}
            </EmptyState>
          </div>
        ) : (
          <div className={cx("transition-opacity", loading && "opacity-60")}>
            <div className="max-sm:space-y-3">
              {groupByDay(rows).map(({ day, date, rows: dayRows }) => (
                <section
                  key={dayRows[0]?.item.id}
                  aria-label={day}
                  className={cx(
                    LIST_BODY_CLASS,
                    "@4xl:grid @4xl:grid-cols-[12.5rem_minmax(0,1fr)]",
                  )}
                >
                  <div className={cx(LIST_BAND_CLASS, "py-2.5 @4xl:bg-transparent @4xl:py-6")}>
                    <h3 className="@4xl:sticky @4xl:top-6">
                      <span className="text-text-primary @4xl:block @4xl:text-base @4xl:leading-[22px] @4xl:font-bold">
                        {day}
                      </span>
                      <span className="@max-4xl:before:content-[',_']">{date}</span>
                    </h3>
                  </div>
                  <ol className="divide-y divide-hairline border-hairline @max-4xl:border-t @4xl:border-l">
                    {dayRows.map((row) => (
                      <ActivityRow
                        key={row.item.id}
                        row={row}
                        info={infoOf(row.item)}
                        runTitle={titleFor(row.item)}
                        onOpen={() => setOpenId(row.item.id)}
                      />
                    ))}
                  </ol>
                </section>
              ))}
            </div>
            <Pagination
              label="Halaman riwayat"
              page={page}
              hasNext={result.list.nextCursor !== null}
              busy={loading}
              onPrevious={goPrevious}
              onNext={() => result.list.nextCursor && goNext(result.list.nextCursor)}
            />
          </div>
        )}
        {/* Selebar kartu dan selalu tepat di bawah daftarnya, sependek apa pun daftarnya. */}
        <section
          aria-labelledby="status-heading"
          className="border-hairline max-sm:mt-4 max-sm:rounded-card max-sm:border max-sm:bg-surface-card max-sm:p-4 sm:border-t sm:px-6 sm:py-5"
        >
          <h3 id="status-heading" className="text-[15px] leading-5 font-semibold">
            Arti status
          </h3>
          <dl className="mt-3 grid gap-x-8 gap-y-4 sm:grid-cols-2 xl:grid-cols-4">
            {STATUS_MEANINGS.map(({ value, meaning }) => (
              <div key={value.label}>
                <dt>
                  <StatusText value={value} />
                </dt>
                <dd className="mt-0.5 pl-5.5 text-[13px] leading-[18px] text-text-secondary">
                  {meaning}
                </dd>
              </div>
            ))}
          </dl>
        </section>
      </ListCard>

      {open && (
        <EventSheet
          key={open.item.id}
          row={open}
          info={infoOf(open.item)}
          runTitle={titleFor(open.item)}
          onClose={() => setOpenId(null)}
        />
      )}
    </div>
  );
}

/** Gambar barang untuk perubahan harga, ikon untuk kejadian lain. */
function EventPicture({
  eventType,
  info,
  size = 44,
}: {
  readonly eventType: string;
  readonly info: ListingInfo | undefined;
  readonly size?: number;
}) {
  if (info) return <ProductImage name={info.name} size={size} />;
  const [, icon = FileText, tone = "bg-picture text-text-primary"] =
    EVENT_LOOKS.find(([pattern]) => pattern.test(eventType)) ?? [];
  return (
    <span
      aria-hidden="true"
      style={{ width: size, height: size, borderRadius: size * 0.21 }}
      className={cx("inline-flex shrink-0 items-center justify-center", tone)}
    >
      {createElement(icon, { size: size * 0.45 })}
    </span>
  );
}

interface EventProps {
  readonly row: ActivityRowData;
  readonly info: ListingInfo | undefined;
  /** Hasil percakapan Agent; kosong untuk catatan lain atau selama belum terbaca. */
  readonly runTitle: string | undefined;
}

/** Satu catatan. Harga dan statusnya punya kolom sendiri di layar lebar, dan di bawah judul di ponsel. */
function ActivityRow({
  row,
  info,
  runTitle,
  onOpen,
}: EventProps & { readonly onOpen: () => void }) {
  const { item } = row;
  const status = eventStatus(item.eventType);
  const { expectedPrice, targetPrice } = item.evidence;
  const change = info && isPriceProof(item) && expectedPrice && targetPrice;
  const { title, detail } = rowText(row, info, runTitle);
  return (
    <li>
      <button
        type="button"
        aria-haspopup="dialog"
        onClick={onOpen}
        className={cx(
          ROW_LINK_CLASS,
          "grid w-full grid-cols-[2.75rem_minmax(0,1fr)_auto] items-center gap-x-3.5 py-3.5 text-left @xl:grid-cols-[2.75rem_minmax(0,1fr)_auto_auto] @xl:gap-x-5",
        )}
      >
        <EventPicture eventType={item.eventType} info={info} />
        <span className="min-w-0">
          <span className="block text-[15px] leading-5 font-semibold text-pretty">{title}</span>
          <span className="mt-0.5 block text-[13px] leading-5 text-text-secondary">
            {change ? (
              <StoreName
                provider={info.provider}
                name={detail}
                className="inline-flex! align-top"
              />
            ) : (
              detail
            )}
            <span className="tabular-nums @xl:hidden">, {formatTimeId(item.createdAt)}</span>
          </span>
        </span>
        {(change || status) && (
          <span className="flex flex-col gap-1 @max-xl:col-start-2 @max-xl:row-start-2 @max-xl:mt-1.5 @4xl:grid @4xl:grid-cols-[7.5rem_10.5rem] @4xl:items-center @4xl:gap-x-5">
            {change && <PriceChange from={expectedPrice} to={targetPrice} />}
            {status && <StatusText value={status} className="@4xl:col-start-2" />}
          </span>
        )}
        <span className="flex items-center gap-2 text-text-secondary @max-xl:col-start-3 @max-xl:row-start-1 @xl:col-start-4">
          <time dateTime={item.createdAt} className="text-sm leading-5 tabular-nums @max-xl:hidden">
            {formatTimeId(item.createdAt)}
          </time>
          <ChevronRight className="h-5 w-5" aria-hidden="true" />
        </span>
      </button>
    </li>
  );
}

/** Bukti satu catatan: statusnya, angkanya, lalu jalan ke usulan atau percakapannya. */
function EventSheet({
  row,
  info,
  runTitle,
  onClose,
}: EventProps & { readonly onClose: () => void }) {
  const { item, repeats } = row;
  const status = eventStatus(item.eventType);
  const { title, detail } = rowText(row, info, runTitle);
  const { proposalId, agentRunId } = item.links;
  const hasLinks = repeats.length === 0 && Boolean(proposalId ?? agentRunId);
  return (
    <Sheet
      cover={info && <ProductStage name={info.name} className="h-40 [--stage:8.5rem] sm:h-50" />}
      media={!info && <EventPicture eventType={item.eventType} info={info} size={64} />}
      title={title}
      description={`${detail}, ${lowerFirst(formatDayTimeId(item.createdAt))}`}
      closeLabel="Tutup bukti"
      onClose={onClose}
      footer={
        hasLinks && (
          <>
            {proposalId && (
              <Link href={`/persetujuan?proposalId=${proposalId}`} className={buttonClass()}>
                Buka usulan
              </Link>
            )}
            {agentRunId && (
              <Link href={`/agent?runId=${agentRunId}`} className={buttonClass()}>
                Buka percakapan
              </Link>
            )}
          </>
        )
      }
    >
      {status && <StatusText value={status} className="text-[15px]! leading-5! font-semibold!" />}
      <Evidence row={row} />
    </Sheet>
  );
}

const TEXT_LINK_CLASS =
  "inline-flex min-h-11 items-center rounded-control text-sm font-semibold underline underline-offset-4 hover:no-underline";

const hasPrices = ({ evidence }: ActivityItemDto) =>
  Boolean(evidence.expectedPrice ?? evidence.targetPrice ?? evidence.observedPrice);

interface Fact {
  readonly label: string;
  readonly value: string;
  /** Angka yang terbaca dari toko dan cocok dengan yang disetujui. */
  readonly matched?: boolean;
}

function Evidence({ row: { item, earlier, repeats } }: { readonly row: ActivityRowData }) {
  const { evidence } = item;
  const recorded = EXECUTION_EVENT_STATUS[item.eventType];
  // Bukti selalu keadaan terakhir. Bila sudah berubah sejak catatan ini, katakan apa adanya.
  const changedSince =
    recorded && evidence.executionStatus && evidence.executionStatus !== recorded
      ? evidence.executionStatus
      : null;
  const matched = evidence.executionStatus === "VERIFIED" && Boolean(evidence.observedPrice);
  const prices: readonly Fact[] = [
    { label: "Harga awal", value: evidence.expectedPrice },
    { label: "Harga disetujui", value: evidence.targetPrice },
    { label: "Terbaca di toko", value: evidence.observedPrice, matched },
  ].flatMap(({ value, ...fact }) => (value ? [{ ...fact, value: formatIdr(value) }] : []));
  const steps: readonly Fact[] =
    earlier.length === 0 || repeats.length > 0
      ? []
      : [item, ...earlier].reverse().map((entry) => ({
          label: upperFirst(titleOf(entry).replace(/^Agent /, "")),
          value:
            formatDayId(entry.createdAt) === formatDayId(item.createdAt)
              ? formatTimeId(entry.createdAt)
              : formatDayTimeId(entry.createdAt),
        }));
  const facts = [...prices, ...steps];
  const technical = [
    ["Dicatat oleh", actorOf(item)],
    ["Kejadian", item.eventType],
    ["Percobaan", evidence.attempts === null ? null : String(evidence.attempts)],
    ["Sesi toko contoh", String(item.resetEpoch)],
    ["Referensi toko", evidence.providerRequestId],
    ["Kode kendala", evidence.errorCode],
    ["Kode lacak", item.correlationId],
  ].filter(([, value]) => value);

  return (
    <>
      {changedSince && (
        <p className="leading-5 text-text-secondary">
          Setelah itu statusnya berubah:{" "}
          <span className="font-semibold text-text-primary">
            {lowerFirst(getExecutionStatusPresentation(changedSince).label)}
          </span>
          . Angka di bawah yang terbaru.
        </p>
      )}

      {facts.length > 0 && (
        <div>
          <dl className="divide-y divide-hairline border-y border-hairline text-[15px] leading-5">
            {facts.map(({ label, value, matched: isMatch }) => (
              <div key={label} className="flex items-center justify-between gap-5 py-3">
                <dt>{label}</dt>
                <dd className={cx("font-bold tabular-nums", isMatch && "text-status-ok")}>
                  {value}
                </dd>
              </div>
            ))}
          </dl>
          {matched && evidence.readBackAt && (
            <p className="mt-3 flex items-center gap-2 leading-5 font-medium text-status-ok">
              <Check className="h-4 w-4 shrink-0" aria-hidden="true" />
              Cocok, dibaca ulang {lowerFirst(formatDayTimeId(evidence.readBackAt))}
            </p>
          )}
        </div>
      )}

      {repeats.length > 0 && (
        <ul className="divide-y divide-hairline border-y border-hairline">
          {[item, ...repeats].map((entry) => (
            <li key={entry.id} className="flex min-h-12 items-center justify-between gap-4">
              <time dateTime={entry.createdAt} className="text-[15px] leading-5 tabular-nums">
                Pukul {formatTimeId(entry.createdAt)}
              </time>
              {entry.links.agentRunId && (
                <Link href={`/agent?runId=${entry.links.agentRunId}`} className={TEXT_LINK_CLASS}>
                  Buka percakapan
                </Link>
              )}
            </li>
          ))}
        </ul>
      )}

      <details className="group" open={facts.length === 0 && repeats.length === 0}>
        <summary className="inline-flex min-h-11 list-none items-center gap-2 rounded-control font-semibold [&::-webkit-details-marker]:hidden">
          Detail teknis
          <ChevronDown
            className="h-4 w-4 transition-transform group-open:rotate-180"
            aria-hidden="true"
          />
        </summary>
        <dl className="mt-1 space-y-2.5 leading-5 [overflow-wrap:anywhere]">
          {technical.map(([label, value]) => (
            <div key={label} className="flex items-baseline justify-between gap-6">
              <dt className="shrink-0 text-text-secondary">{label}</dt>
              <dd className="text-right font-medium">{value}</dd>
            </div>
          ))}
        </dl>
      </details>
    </>
  );
}

export default function RiwayatPage() {
  return (
    <Suspense
      fallback={<SkeletonRows rows={6} label="Memuat halaman Riwayat..." className="h-16" />}
    >
      <RiwayatPageContent />
    </Suspense>
  );
}
