"use client";

import type {
  ListProposalsResponseDto,
  ProposalCardDto,
  ProposalDetailResponseDto,
  ProposalStatus,
  SummaryResponseDto,
} from "@carilaba/domain";
import { ChevronRight, Clock, FileText } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import { PriceChangeList } from "@/components/products/price-row";
import { ImpactStages } from "@/components/proposals/impact-stages";
import {
  Banner,
  LIST_BODY_CLASS,
  LIST_HEADER_CLASS,
  ListCard,
  ROW_LINK_CLASS,
} from "@/components/ui/blocks";
import {
  Button,
  buttonClass,
  Card,
  CardTitle,
  cx,
  EmptyState,
  LoadError,
  PageHeader,
  Pagination,
  Select,
  SkeletonRows,
  StatusText,
} from "@/components/ui/primitives";
import { ProductGroup, StoreMark } from "@/components/ui/product-visuals";
import { apiGet } from "@/lib/ui/api-client";
import {
  displayName,
  formatDayTimeId,
  formatIdr,
  formatPercentFromDecimalRate,
  formatProposalSource,
  formatTimeId,
  formatTimeRemaining,
  getExecutionStatusPresentation,
  getProposalStatusPresentation,
} from "@/lib/ui/format";
import { useCursorPages } from "@/lib/ui/use-cursor-pages";
import { useNow } from "@/lib/ui/use-now";
import { useRefreshOnReturn } from "@/lib/ui/use-refresh-on-return";

const PAGE_SIZE = 8;
/** Mulai tiga harga, kartunya cukup tinggi untuk berdampingan dengan "Perkiraan tambahan untung". */
const SHOWN_PRICES = 3;

const STATUS_OPTIONS: { readonly value: ProposalStatus | ""; readonly label: string }[] = [
  { value: "", label: "Semua status" },
  { value: "APPROVED", label: "Disetujui" },
  { value: "REJECTED", label: "Ditolak" },
  { value: "EXPIRED", label: "Kedaluwarsa" },
  { value: "SUPERSEDED", label: "Diganti" },
];

interface ListData {
  readonly list: ListProposalsResponseDto;
  readonly waiting: ProposalCardDto | null;
  /** Usulan terbaru dari semua status; tetap sama walau daftarnya disaring atau berpindah halaman. */
  readonly latest: ProposalCardDto | null;
  readonly summary: SummaryResponseDto;
  readonly loadedAt: number;
}

/**
 * Daftar usulan dari API tidak membawa nama produk. Detailnya dibaca per kartu di halaman yang
 * tampil saja (paling banyak 8). `null` berarti gagal dimuat; usulannya tetap bisa dibuka.
 */
function useProposalDetails(ids: readonly string[]) {
  const [details, setDetails] = useState<Record<string, ProposalDetailResponseDto | null>>({});
  const key = ids.join(",");
  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    for (const id of key.split(",")) {
      apiGet<ProposalDetailResponseDto>(`/api/proposals/${id}`, controller.signal)
        .then((detail) => setDetails((prev) => ({ ...prev, [id]: detail })))
        .catch(() => {
          if (!controller.signal.aborted) setDetails((prev) => ({ [id]: null, ...prev }));
        });
    }
    return () => controller.abort();
  }, [key]);
  return details;
}

export function ProposalList() {
  const [status, setStatus] = useState<ProposalStatus | "">("");
  const { page, cursor, goNext, goPrevious } = useCursorPages(status);
  const [data, setData] = useState<ListData | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
      if (status) params.set("status", status);
      if (cursor) params.set("cursor", cursor);
      try {
        const [list, pending, summary] = await Promise.all([
          apiGet<ListProposalsResponseDto>(`/api/proposals?${params}`, signal),
          apiGet<ListProposalsResponseDto>("/api/proposals?status=PENDING&limit=1", signal),
          apiGet<SummaryResponseDto>("/api/summary", signal),
        ]);
        const loadedAt = Date.now();
        const first = pending.items[0];
        setData((prev) => ({
          list,
          waiting: first && Date.parse(first.expiresAt) > loadedAt ? first : null,
          latest: (status || cursor ? prev?.latest : list.items[0]) ?? null,
          summary,
          loadedAt,
        }));
        setErrorMsg(null);
      } catch (err) {
        if (signal?.aborted) return;
        setErrorMsg(err instanceof Error ? err.message : "Periksa internet Anda.");
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [status, cursor],
  );

  useEffect(() => {
    const controller = new AbortController();
    void Promise.resolve().then(() => load(controller.signal));
    return () => controller.abort();
  }, [load]);

  useRefreshOnReturn(() => void load());

  const featured = data?.waiting ?? data?.latest ?? null;
  const cards = data?.list.items.filter((card) => card.id !== featured?.id) ?? [];
  const details = useProposalDetails([
    ...(featured ? [featured.id] : []),
    ...cards.map(({ id }) => id),
  ]);
  const noneOlder = cards.length === 0 && page === 1 && !status && !data?.list.nextCursor;

  return (
    <div className="space-y-4 md:space-y-6">
      <PageHeader
        title="Persetujuan"
        description="Harga toko hanya berubah setelah Anda setujui."
      />

      {errorMsg && <LoadError message={errorMsg} onRetry={() => void load()} />}

      {!data ? (
        loading && <SkeletonRows rows={3} label="Memuat usulan..." className="h-44" />
      ) : (
        <>
          {data.waiting ? (
            <WaitingBanner
              key={data.waiting.id}
              card={data.waiting}
              otherCount={data.summary.pendingProposalCount - 1}
              onExpired={load}
            />
          ) : (
            <Banner
              id="waiting-heading"
              title="Tidak ada yang perlu diputuskan"
              detail="Agent bisa mencari harga yang untungnya masih tipis."
            >
              <Link href="/agent" className={buttonClass("primary")}>
                Minta usulan baru
              </Link>
            </Banner>
          )}

          <div
            className={cx(
              "grid gap-4 md:gap-6",
              featured &&
                featured.itemCount >= SHOWN_PRICES &&
                "xl:grid-cols-[minmax(0,1fr)_340px]",
            )}
          >
            {featured && (
              <FeaturedProposal
                key={featured.id}
                card={featured}
                detail={details[featured.id]}
                waiting={featured.id === data.waiting?.id}
                loadedAt={data.loadedAt}
              />
            )}
            <ImpactStages
              initial={data.summary.potensiAwal}
              potential={data.summary.potensi}
              approved={data.summary.disetujui}
              verified={data.summary.terbukti}
              excludedCount={data.summary.excludedWithoutValidVolumeCount}
            />
          </div>

          {!(featured && noneOlder) && (
            <ListCard aria-labelledby="past-proposals">
              <div className={LIST_HEADER_CLASS}>
                <CardTitle id="past-proposals">Usulan sebelumnya</CardTitle>
                <Select
                  quiet
                  label="Saring status usulan"
                  labelHidden
                  className="w-40"
                  value={status}
                  onChange={(event) =>
                    setStatus(
                      STATUS_OPTIONS.find(({ value }) => value === event.target.value)?.value ?? "",
                    )
                  }
                >
                  {STATUS_OPTIONS.map(({ value, label }) => (
                    <option key={value || "ALL"} value={value}>
                      {label}
                    </option>
                  ))}
                </Select>
              </div>
              {cards.length === 0 ? (
                <div className={LIST_BODY_CLASS}>
                  <EmptyState
                    icon={FileText}
                    title={status ? "Tidak ada usulan lain dengan status ini" : "Belum ada usulan"}
                    action={
                      status ? (
                        <Button onClick={() => setStatus("")}>Tampilkan semua</Button>
                      ) : undefined
                    }
                  >
                    {status ? undefined : "Usulan yang sudah Anda putuskan akan tersimpan di sini."}
                  </EmptyState>
                </div>
              ) : (
                <div className={cx("transition-opacity", loading && "opacity-60")}>
                  <ul className={cx(LIST_BODY_CLASS, "divide-y divide-hairline")}>
                    {cards.map((card) => (
                      <li key={card.id}>
                        <ProposalRow
                          card={card}
                          detail={details[card.id]}
                          loadedAt={data.loadedAt}
                        />
                      </li>
                    ))}
                  </ul>
                  <Pagination
                    label="Halaman daftar usulan"
                    page={page}
                    hasNext={data.list.nextCursor !== null}
                    busy={loading}
                    onPrevious={goPrevious}
                    onNext={() => data.list.nextCursor && goNext(data.list.nextCursor)}
                  />
                </div>
              )}
            </ListCard>
          )}
        </>
      )}
    </div>
  );
}

function WaitingBanner({
  card,
  otherCount,
  onExpired,
}: {
  readonly card: ProposalCardDto;
  readonly otherCount: number;
  readonly onExpired: () => Promise<void>;
}) {
  const now = useNow(true);
  const expired = now !== null && Date.parse(card.expiresAt) <= now;
  // Begitu waktunya habis, daftar dimuat ulang supaya tidak ada tombol yang pasti gagal.
  useEffect(() => {
    if (expired) void onExpired();
  }, [expired, onExpired]);

  const delta = card.summary.potentialMonthlyDelta;

  return (
    <Banner
      id="waiting-heading"
      title={`${card.itemCount} harga baru menunggu keputusan Anda`}
      detail={
        <>
          <p>
            Disiapkan {formatProposalSource(card.source)} pukul {formatTimeId(card.createdAt)}
            {otherCount > 0 && `. Ada ${otherCount} usulan lain yang menunggu`}.
          </p>
          <p>
            {delta === null ? (
              "Perkiraan untungnya kosong karena data penjualannya belum ada."
            ) : (
              <>
                Perkiraan tambahan{" "}
                <strong className="font-bold text-text-primary">{formatIdr(delta)}</strong> per
                bulan, bila penjualan tetap.
              </>
            )}
          </p>
          {now !== null && !expired && (
            <p className="mt-2 flex items-center gap-2 font-medium text-text-primary tabular-nums">
              <Clock className="h-4 w-4 shrink-0" aria-hidden="true" />
              Berlaku {formatTimeRemaining(card.expiresAt, now)}, sampai{" "}
              {formatTimeId(card.expiresAt)}
            </p>
          )}
        </>
      }
    >
      <Link href={`/persetujuan?proposalId=${card.id}`} className={buttonClass("primary")}>
        Tinjau {card.itemCount} harga
      </Link>
    </Banner>
  );
}

/** Usulan yang tidak pernah dijalankan: harganya tidak boleh terbaca seperti sudah berubah. */
const NEVER_RUN: readonly string[] = ["REJECTED", "EXPIRED", "SUPERSEDED", "PENDING"];

const statusOf = (card: ProposalCardDto, loadedAt: number) =>
  card.aggregateStatus === "PENDING" && Date.parse(card.expiresAt) <= loadedAt
    ? "EXPIRED"
    : card.aggregateStatus;

/** Isi satu usulan: yang menunggu keputusan, atau yang terakhir bila tidak ada yang menunggu. */
function FeaturedProposal({
  card,
  detail,
  waiting,
  loadedAt,
}: {
  readonly card: ProposalCardDto;
  /** `undefined` selama dimuat, `null` bila gagal. */
  readonly detail: ProposalDetailResponseDto | null | undefined;
  readonly waiting: boolean;
  readonly loadedAt: number;
}) {
  const status = statusOf(card, loadedAt);
  const neverRan = NEVER_RUN.includes(status);
  // Bila semuanya berhasil, hasilnya cukup ditulis sekali di judul kartu.
  const showResults = !neverRan && status !== "VERIFIED";
  const results = new Map(detail?.executions.map((entry) => [entry.listingId, entry.status]));
  const hidden = card.itemCount - SHOWN_PRICES;
  return (
    <Card aria-labelledby="featured-heading" className="@container flex min-w-0 flex-col">
      <CardTitle id="featured-heading">
        {waiting ? "Harga yang diusulkan" : "Usulan terakhir"}
      </CardTitle>
      <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm leading-5 text-text-secondary">
        {waiting ? (
          "Belum ada harga yang berubah di toko."
        ) : (
          <>
            <span>{formatDayTimeId(card.createdAt)}</span>
            <StatusText value={getProposalStatusPresentation(status)} className="text-sm!" />
          </>
        )}
      </div>
      <div className="mt-4 mb-auto">
        {detail ? (
          <PriceChangeList
            priceLabel={neverRan ? "Harga usulan" : "Harga baru"}
            items={detail.items.slice(0, SHOWN_PRICES).map((item) => {
              const result = results.get(item.listingId);
              return {
                listingId: item.id,
                name: item.product.name,
                provider: item.connection.provider,
                store: item.connection.displayName,
                price: item.expectedPrice,
                margin: item.currentMargin,
                newPrice: item.targetPrice,
                newMargin: item.targetMargin,
                estimated: item.costCompleteness === "ESTIMATED",
                ...(showResults && {
                  status: result
                    ? getExecutionStatusPresentation(result)
                    : ({ label: "Tidak dipilih, harga tetap", tone: "neutral" } as const),
                }),
              };
            })}
          />
        ) : detail === null ? (
          <p className="text-sm leading-5 text-text-secondary">
            Rinciannya belum bisa dimuat. Buka usulannya untuk melihat harganya.
          </p>
        ) : (
          <SkeletonRows
            rows={Math.min(card.itemCount, SHOWN_PRICES)}
            label="Memuat harga di usulan ini..."
            className="h-16"
          />
        )}
      </div>
      {(hidden > 0 || !waiting) && (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-3 border-t border-hairline pt-4">
          <p className="text-[13px] leading-[18px] text-text-secondary">
            {hidden > 0
              ? `Masih ada ${hidden} harga lain di usulan ini.`
              : neverRan
                ? "Harga di toko tidak diubah."
                : "Bukti tiap harga ada di dalam usulannya."}
          </p>
          {!waiting && (
            <Link href={`/persetujuan?proposalId=${card.id}`} className={buttonClass("secondary")}>
              Buka usulan
            </Link>
          )}
        </div>
      )}
    </Card>
  );
}

const NAME_LIST = new Intl.ListFormat("id-ID", { type: "conjunction" });

/** Di baris lebar sampai tiga nama ditulis; di baris sempit cukup nama pertama dan jumlah sisanya. */
function ProductNames({ names }: { readonly names: readonly string[] }) {
  const labels = names.map(displayName);
  const rest = (shown: number) => [
    ...labels.slice(0, shown),
    ...(labels.length > shown ? [`${labels.length - shown} lainnya`] : []),
  ];
  return (
    <>
      <span className="@4xl:hidden">{rest(1).join(" dan ")}</span>
      <span className="@max-4xl:hidden">
        {NAME_LIST.format(labels.length > 3 ? rest(2) : labels)}
      </span>
    </>
  );
}

function ProposalRow({
  card,
  detail,
  loadedAt,
}: {
  readonly card: ProposalCardDto;
  readonly detail: ProposalDetailResponseDto | null | undefined;
  readonly loadedAt: number;
}) {
  const names = [...new Set(detail?.items.map((item) => item.product.name) ?? [])];
  const providers = [...new Set(detail?.items.map((item) => item.connection.provider) ?? [])];
  const only = detail?.items.length === 1 ? detail.items[0] : undefined;
  const status = statusOf(card, loadedAt);
  const delta = card.summary.potentialMonthlyDelta;
  const change = NEVER_RUN.includes(status)
    ? {
        main: `Usulan ${only ? formatIdr(only.targetPrice) : `${card.itemCount} harga`}`,
        note: status === "PENDING" ? "Menunggu keputusan" : "Harga tidak diubah",
      }
    : only
      ? {
          main: `${formatIdr(only.expectedPrice)} jadi ${formatIdr(only.targetPrice)}`,
          note: `Untung ${formatPercentFromDecimalRate(only.currentMargin)} jadi ${formatPercentFromDecimalRate(only.targetMargin)}`,
        }
      : {
          main: formatIdr(delta, { signed: true, fallback: `${card.itemCount} harga` }),
          note:
            delta === null ? "Perkiraannya belum ada" : `Per bulan dari ${card.itemCount} harga`,
        };

  return (
    <Link
      href={`/persetujuan?proposalId=${card.id}`}
      className={cx(
        ROW_LINK_CLASS,
        "grid grid-cols-[3.25rem_minmax(0,1fr)_1.25rem] items-center gap-x-4 gap-y-1.5 py-3.5 @2xl:grid-cols-[3.25rem_minmax(0,1fr)_11.5rem_8.75rem_1.25rem]",
      )}
    >
      <span className="@max-2xl:row-span-3 @max-2xl:self-start">
        {names.length > 0 ? (
          <ProductGroup names={names} />
        ) : (
          <span aria-hidden="true" className="block h-13 w-13 rounded-[11px] bg-surface-subtle" />
        )}
      </span>
      <span className="min-w-0">
        <span className="block text-[15px] leading-5 font-semibold text-pretty">
          {names.length > 0 ? <ProductNames names={names} /> : `${card.itemCount} harga`}
        </span>
        <span className="mt-1 flex items-center gap-1.5 text-[13px] leading-5 text-text-secondary">
          {providers.map((provider) => (
            <StoreMark key={provider} provider={provider} />
          ))}
          {formatDayTimeId(card.createdAt)}
          {card.version > 1 && `, versi ${card.version}`}
        </span>
      </span>
      <ChevronRight className="h-5 w-5 text-text-secondary @2xl:order-last" aria-hidden="true" />
      <span className="col-start-2 text-[13px] leading-[18px] text-text-secondary @2xl:col-start-auto">
        <span className="block text-sm leading-5 font-semibold text-text-primary tabular-nums">
          {change.main}
        </span>
        <span className="@max-2xl:hidden">{change.note}</span>
      </span>
      <StatusText
        value={getProposalStatusPresentation(status)}
        className="col-start-2 @2xl:col-start-auto"
      />
    </Link>
  );
}
