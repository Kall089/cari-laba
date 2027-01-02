"use client";

import type {
  ConnectionDto,
  ListConnectionsResponseDto,
  SummaryResponseDto,
} from "@carilaba/domain";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";

import { MonthlyChart } from "@/components/home/monthly-chart";
import { ImpactStages } from "@/components/proposals/impact-stages";
import { Banner } from "@/components/ui/blocks";
import { OwnerAvatar } from "@/components/ui/owner-avatar";
import {
  buttonClass,
  Card,
  CardTitle,
  cx,
  LoadError,
  PageHeader,
} from "@/components/ui/primitives";
import { StoreMark } from "@/components/ui/product-visuals";
import { useSession } from "@/components/ui/session-provider";
import { apiGet } from "@/lib/ui/api-client";
import { fetchCatalogPart } from "@/lib/ui/catalog";
import {
  displayName,
  formatCount,
  formatRatePercent,
  greetingId,
  relativeBarPercent,
} from "@/lib/ui/format";
import { useRefreshOnReturn } from "@/lib/ui/use-refresh-on-return";

interface HomeData {
  readonly summary: SummaryResponseDto;
  readonly products: Awaited<ReturnType<typeof fetchCatalogPart>>;
  readonly connections: readonly ConnectionDto[];
}

async function fetchHomeData(signal?: AbortSignal): Promise<HomeData> {
  const [summary, products, connections] = await Promise.all([
    apiGet<SummaryResponseDto>("/api/summary", signal),
    fetchCatalogPart(signal, 1),
    apiGet<ListConnectionsResponseDto>("/api/connections", signal),
  ]);
  return { summary, products, connections: connections.items };
}

interface MainTask {
  readonly title: string;
  readonly detail: string;
  readonly href: string;
  readonly label: string;
}

/** Satu tugas paling penting hari ini: yang menunggu keputusan dulu, lalu untung tipis, lalu modal. */
function pickMainTask({ summary, products }: HomeData): MainTask {
  const {
    pendingProposalCount: pending,
    lowMarginListingCount: thin,
    incompleteCostCount: missing,
  } = summary;
  if (pending > 0) {
    return {
      title: `${pending} usulan harga menunggu keputusan Anda`,
      detail: "Periksa dulu, lalu setujui atau tolak. Harga toko belum berubah.",
      href: "/persetujuan",
      label: `Tinjau ${pending} usulan`,
    };
  }
  if (thin > 0) {
    return {
      title: `${thin} harga untungnya masih di bawah 10%`,
      detail: "Agent menghitung harga barunya, Anda yang memutuskan.",
      href: "/agent?workflow=margin_review",
      label: `Perbaiki ${thin} harga`,
    };
  }
  if (products.items.length === 0) {
    return {
      title: "Belum ada produk yang bisa dihitung",
      detail: "Ambil data dari toko dulu, lalu isi modal produknya.",
      href: "/toko",
      label: "Ambil data toko",
    };
  }
  if (missing > 0) {
    return {
      title: `${missing} produk belum ada modalnya`,
      detail: "Tanpa modal, untungnya belum bisa dihitung.",
      href: "/produk?costCompleteness=INCOMPLETE",
      label: `Isi modal ${missing} produk`,
    };
  }
  return {
    title: "Tidak ada harga yang untungnya di bawah 10%",
    detail: "Ambil data toko lagi kalau ada harga yang Anda ubah di sana.",
    href: "/toko",
    label: "Ambil data terbaru",
  };
}

/** Grafik di kiri, angka ringkas di kanan. Di bawah 1280px angka ringkasnya turun ke bawah grafik. */
const HOME_GRID = "grid grid-cols-1 gap-4 md:gap-6 xl:grid-cols-[minmax(0,1fr)_340px]";

/** Kotak tunggu dengan letak dan tinggi kartu aslinya, supaya halaman tidak melompat saat angka tiba. */
function HomeSkeleton() {
  const block = "animate-pulse rounded-card bg-hairline/60";
  return (
    <div aria-busy="true">
      <span className="sr-only">Memuat Beranda...</span>
      <div aria-hidden="true" className="space-y-4 md:space-y-6">
        <div className={cx(block, "h-36 sm:h-23")} />
        <div className={HOME_GRID}>
          <div className={cx(block, "h-[640px]")} />
          <div className={cx(block, "h-[560px] md:max-xl:h-[420px] xl:h-auto")} />
        </div>
      </div>
    </div>
  );
}

export default function BerandaPage() {
  const { session } = useSession();
  const [data, setData] = useState<HomeData | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadData = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    try {
      setData(await fetchHomeData(signal));
      setErrorMsg(null);
    } catch (err) {
      if (signal?.aborted) return;
      setErrorMsg(err instanceof Error ? err.message : "Periksa internet Anda.");
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void Promise.resolve().then(() => loadData(controller.signal));
    return () => controller.abort();
  }, [loadData]);

  useRefreshOnReturn(() => void loadData());

  const workspace = session?.workspace;
  const name = workspace ? displayName(workspace.name) : "";

  return (
    <div className="space-y-4 md:space-y-6">
      <PageHeader
        media={
          workspace && (
            <OwnerAvatar
              name={name}
              isDemo={workspace.isDemo}
              size={64}
              className="max-md:h-13 max-md:w-13"
            />
          )
        }
        title={session ? greetingId() : "Halo"}
        description={
          data
            ? `${name}, ${formatCount(data.products.items.length)}${data.products.hasMore ? "+" : ""} produk di ${data.connections.length} toko`
            : errorMsg
              ? "Untung tiap barang belum bisa dibaca."
              : "Untung tiap barang sedang dibaca."
        }
      />

      {errorMsg && <LoadError message={errorMsg} onRetry={() => void loadData()} />}

      {!data ? (
        loading && <HomeSkeleton />
      ) : (
        <>
          <MainTaskBanner {...pickMainTask(data)} />
          <div className={HOME_GRID}>
            <MonthlyChart connections={data.connections} className="min-w-0" />
            <div className="grid gap-4 md:gap-6 xl:grid-rows-[1fr_auto]">
              <ImpactStages
                initial={data.summary.potensiAwal}
                potential={data.summary.potensi}
                approved={data.summary.disetujui}
                verified={data.summary.terbukti}
                excludedCount={data.summary.excludedWithoutValidVolumeCount}
              />
              <StoreFees connections={data.connections} />
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function MainTaskBanner({ title, detail, href, label }: MainTask) {
  return (
    <Banner id="task-heading" title={title} detail={detail}>
      <Link href={href} className={buttonClass("primary")}>
        {label}
      </Link>
    </Banner>
  );
}

function StoreFees({ connections }: { readonly connections: readonly ConnectionDto[] }) {
  return (
    <Card aria-labelledby="fees-heading" className="min-w-0">
      <CardTitle id="fees-heading">Potongan toko</CardTitle>
      {connections.length === 0 ? (
        <p className="mt-2 text-sm leading-5 text-text-secondary">Belum ada toko tersambung.</p>
      ) : (
        <ul className="mt-4 grid grid-cols-[repeat(auto-fit,minmax(min(100%,15rem),1fr))] gap-x-8 gap-y-4">
          {connections.map((connection) => (
            <li key={connection.id}>
              <span className="flex items-center gap-2.5">
                <StoreMark provider={connection.provider} />
                <span className="min-w-0 flex-1 text-sm leading-5 text-text-secondary">
                  {displayName(connection.displayName)}
                </span>
                <span className="text-base leading-5 font-bold tabular-nums">
                  {formatRatePercent(connection.feeRate, "Belum ada")}
                </span>
              </span>
              <span aria-hidden="true" className="mt-2 block h-3 rounded-[4px] bg-chart-track">
                <span
                  className="block h-full rounded-[4px] bg-chart-cost"
                  style={{ width: `${relativeBarPercent(connection.feeRate, 1)}%` }}
                />
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
