"use client";

import type {
  ConnectionDto,
  MonthlyPerformancePointDto,
  MonthlyPerformanceResponseDto,
} from "@carilaba/domain";
import { ChartNoAxesCombined } from "lucide-react";
import Link from "next/link";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type PointerEvent,
  type ReactNode,
} from "react";

import {
  buttonClass,
  Card,
  CardTitle,
  cx,
  EmptyState,
  LoadError,
  Select,
} from "@/components/ui/primitives";
import { apiGet } from "@/lib/ui/api-client";
import {
  displayName,
  formatCount,
  formatIdr,
  formatIdrShort,
  formatMonthId,
  formatPercentFromDecimalRate,
} from "@/lib/ui/format";
import { heightOf, roundScale, smoothCurve, unbrokenRuns } from "@/lib/ui/trend-curve";
import { useRefreshOnReturn } from "@/lib/ui/use-refresh-on-return";

/**
 * Omzet dan untung tiap bulan. Bidang coral adalah bagian yang habis untuk modal dan potongan toko,
 * bidang hijau adalah untungnya. Bentuknya tetap sama untuk 10 maupun 1.000 barang.
 */
export function MonthlyChart({
  connections,
  className,
}: {
  readonly connections: readonly ConnectionDto[];
  readonly className?: string;
}) {
  const [connectionId, setConnectionId] = useState("");
  const [data, setData] = useState<MonthlyPerformanceResponseDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      try {
        setData(
          await apiGet<MonthlyPerformanceResponseDto>(
            `/api/summary/monthly${connectionId && `?connectionId=${connectionId}`}`,
            signal,
          ),
        );
        setErrorMsg(null);
      } catch (err) {
        if (signal?.aborted) return;
        setErrorMsg(err instanceof Error ? err.message : "Periksa internet Anda.");
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [connectionId],
  );

  useEffect(() => {
    const controller = new AbortController();
    void Promise.resolve().then(() => load(controller.signal));
    return () => controller.abort();
  }, [load]);

  useRefreshOnReturn(() => void load());

  const excluded = data?.excludedListingCount ?? 0;
  const sold = data?.points.some(({ salesValue }) => salesValue !== null && salesValue !== "0");
  return (
    <Card aria-labelledby="trend-heading" className={cx("@container flex flex-col", className)}>
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
        <div>
          <CardTitle id="trend-heading">Omzet dan untung</CardTitle>
          <p className="mt-1 text-sm leading-5 text-text-secondary">
            Perkiraan enam bulan terakhir.
          </p>
        </div>
        {connections.length > 1 && (
          <Select
            quiet
            label="Pilih toko untuk grafik"
            labelHidden
            className="w-44 @max-md:w-full"
            value={connectionId}
            onChange={(event) => setConnectionId(event.target.value)}
          >
            <option value="">Semua toko</option>
            {connections.map(({ id, displayName: name }) => (
              <option key={id} value={id}>
                {displayName(name)}
              </option>
            ))}
          </Select>
        )}
      </div>

      {errorMsg ? (
        <div className="mt-5">
          <LoadError message={errorMsg} onRetry={() => void load()} />
        </div>
      ) : !data ? (
        <div aria-busy="true" className="mt-5 min-h-80 flex-1">
          <span className="sr-only">Memuat grafik...</span>
          <div aria-hidden="true" className="h-full animate-pulse rounded-xl bg-hairline/60" />
        </div>
      ) : !sold ? (
        <div className="my-auto">
          {excluded > 0 && data.points.length === 0 ? (
            <EmptyState
              icon={ChartNoAxesCombined}
              title="Untungnya belum bisa dihitung"
              action={
                <Link
                  href="/produk?costCompleteness=INCOMPLETE"
                  className={buttonClass("secondary")}
                >
                  Isi modal
                </Link>
              }
            >
              Isi modal barangnya dulu, grafiknya langsung muncul di sini.
            </EmptyState>
          ) : (
            <EmptyState icon={ChartNoAxesCombined} title="Belum ada catatan penjualan">
              Grafiknya muncul setelah ada jumlah barang terjual dari bulan yang sudah selesai.
            </EmptyState>
          )}
        </div>
      ) : (
        <>
          <Trend key={connectionId} points={data.points} dimmed={loading} />
          <p className="mt-5 border-t border-hairline pt-4 text-[13px] leading-[18px] text-pretty text-text-secondary">
            {data.disclaimer}
            {excluded > 0 &&
              ` ${formatCount(excluded)}\u00a0harga belum ikut karena modal atau harganya belum lengkap.`}
          </p>
        </>
      )}
    </Card>
  );
}

const LINE = {
  strokeWidth: 3,
  strokeLinejoin: "round",
  vectorEffect: "non-scaling-stroke",
} as const;

/** Garis untung berganti merah di bawah nol. */
const PROFIT_SIDES = [
  { side: "gain", fill: "fill-chart-good/25", stroke: "fill-none stroke-chart-good" },
  { side: "loss", fill: "fill-chart-loss/20", stroke: "fill-none stroke-chart-loss" },
] as const;

const toNumber = (value: string | null) => (value === null ? null : Number(value));
const path = (points: readonly { readonly x: number; readonly y: number }[]) =>
  points.map(({ x, y }) => `${x.toFixed(2)} ${(100 - y).toFixed(2)}`).join("L");

function Trend({
  points,
  dimmed,
}: {
  readonly points: readonly MonthlyPerformancePointDto[];
  /** Angka toko lain sedang dibaca. */
  readonly dimmed: boolean;
}) {
  const last = points.length - 1;
  const [active, setActive] = useState(last);
  const sliderRef = useRef<HTMLInputElement>(null);
  const clipId = useId();

  const sales = points.map((point) => toNumber(point.salesValue));
  const profits = points.map((point) => toNumber(point.contribution));
  const known = (values: readonly (number | null)[]) => values.filter((value) => value !== null);
  const scale = roundScale(Math.min(...known(profits), 0), Math.max(...known(sales), 0));
  const xOf = (index: number) => (last === 0 ? 50 + index * 60 : (index / last) * 100);
  const curve = (values: readonly number[], start: number) => {
    const [only] = values;
    // Bulan yang berdiri sendiri digambar sebagai undakan pendek, karena satu titik bukan garis.
    const line =
      values.length === 1 && only !== undefined
        ? [-0.15, 0.15].map((shift) => ({ x: start + shift, value: only }))
        : smoothCurve(values, start);
    return line.map(({ x, value }) => ({ x: xOf(x), y: heightOf(value, scale) }));
  };
  const zero = heightOf(0, scale);

  const index = Math.min(active, last);
  const point = points[index];
  const [sale, profit] = [sales[index] ?? null, profits[index] ?? null];

  function pick(event: PointerEvent<HTMLDivElement>) {
    const { left, width } = event.currentTarget.getBoundingClientRect();
    const share = Math.min(Math.max((event.clientX - left) / width, 0), 1);
    setActive(Math.round(share * last));
  }

  if (!point) return null;
  const month = formatMonthId(point.month);
  const loss = profit !== null && profit < 0;
  return (
    <figure className={cx("mt-5 flex flex-1 flex-col transition-opacity", dimmed && "opacity-60")}>
      <figcaption className="flex flex-wrap gap-x-7 gap-y-3 @lg:gap-x-12">
        <Figure swatch="bg-chart-thin" label="Omzet" month={point.month}>
          {formatIdr(point.salesValue, { fallback: "Belum ada" })}
        </Figure>
        <Figure
          swatch={loss ? "bg-chart-loss" : "bg-chart-good"}
          label={loss ? "Rugi" : "Untung"}
          month={point.month}
          note={
            point.margin &&
            `${formatPercentFromDecimalRate(point.margin.replace("-", ""))} dari omzet`
          }
        >
          {formatIdr(point.contribution?.replace("-", ""), { fallback: "Belum ada" })}
        </Figure>
      </figcaption>

      <div className="relative mt-7 flex min-h-60 flex-1 rounded-control outline-offset-8 outline-focus-ring has-focus-visible:outline-3">
        {/* Untuk keyboard dan pembaca layar; tetikus dan sentuhan ditangani langsung di grafiknya. */}
        <input
          ref={sliderRef}
          type="range"
          min={0}
          max={last}
          step={1}
          value={index}
          aria-label="Pilih bulan di grafik"
          aria-valuetext={`${month}, omzet ${formatIdr(point.salesValue)}, ${loss ? "rugi" : "untung"} ${formatIdr(point.contribution?.replace("-", ""))}`}
          onChange={(event) => setActive(Number(event.target.value))}
          className="pointer-events-none absolute inset-0 opacity-0"
        />
        <div aria-hidden="true" className="relative flex-1">
          {scale.ticks.map((tick) => (
            <span
              key={tick}
              className={cx(
                "absolute right-0 left-13 border-t",
                tick === 0 ? "border-border-control/60" : "border-hairline",
              )}
              style={{ bottom: `${heightOf(tick, scale)}%` }}
            >
              <span className="absolute top-0 -left-13 w-11 -translate-y-1/2 text-right text-xs leading-4 whitespace-nowrap text-text-secondary tabular-nums">
                {tick === 0 ? "0" : formatIdrShort(tick).replace("Rp", "")}
              </span>
            </span>
          ))}

          <div
            className="absolute inset-y-0 right-5 left-18 touch-pan-y"
            onPointerMove={pick}
            onPointerDown={(event) => {
              pick(event);
              requestAnimationFrame(() => sliderRef.current?.focus({ preventScroll: true }));
            }}
            onPointerLeave={(event) => event.pointerType === "mouse" && setActive(last)}
          >
            {/* Sasaran tunjuknya melebar ke tepi, supaya bulan pertama dan terakhir mudah dipilih. */}
            <span className="absolute -inset-x-5 inset-y-0" />
            <svg
              viewBox="0 0 100 100"
              preserveAspectRatio="none"
              className="absolute inset-0 h-full w-full overflow-visible"
            >
              <defs>
                <clipPath id={`${clipId}-gain`}>
                  <rect x="-10" y="-10" width="120" height={110 - zero} />
                </clipPath>
                <clipPath id={`${clipId}-loss`}>
                  <rect x="-10" y={100 - zero} width="120" height={zero + 10} />
                </clipPath>
              </defs>
              {unbrokenRuns(sales).map((run) => {
                const top = curve(run.values, run.start);
                const bottom = curve(
                  profits
                    .slice(run.start, run.start + run.values.length)
                    .map((value) => value ?? 0),
                  run.start,
                );
                const [start, end] = [top[0], top.at(-1)];
                if (!start || !end) return null;
                const spent = bottom.map(({ x, y }) => ({ x, y: Math.max(y, zero) }));
                const toZero = [...bottom, { x: end.x, y: zero }, { x: start.x, y: zero }];
                return (
                  <g key={run.start}>
                    <path
                      d={`M${path([...top, ...spent.toReversed()])}Z`}
                      className="fill-chart-thin/15"
                    />
                    {PROFIT_SIDES.map(({ side, fill, stroke }) => (
                      <g key={side} clipPath={`url(#${clipId}-${side})`}>
                        <path d={`M${path(toZero)}Z`} className={fill} />
                        <path d={`M${path(bottom)}`} className={stroke} {...LINE} />
                      </g>
                    ))}
                    <path d={`M${path(top)}`} className="fill-none stroke-chart-thin" {...LINE} />
                  </g>
                );
              })}
            </svg>
            {sale !== null && profit !== null && (
              <Marker
                x={xOf(index)}
                sale={heightOf(sale, scale)}
                profit={heightOf(profit, scale)}
                zero={zero}
                loss={loss}
              >
                {loss ? "Rugi" : "Untung"} {formatIdrShort(Math.abs(profit))}
              </Marker>
            )}
          </div>
        </div>
      </div>

      <div aria-hidden="true" className="relative mt-3 mr-5 ml-18 h-5 text-[13px] leading-5">
        {points.map(({ month: value }, position) => (
          <span
            key={value}
            className={cx(
              "absolute -translate-x-1/2",
              position === index ? "font-bold" : "text-text-secondary",
            )}
            style={{ left: `${xOf(position)}%` }}
          >
            {formatMonthId(value, "short")}
          </span>
        ))}
      </div>
    </figure>
  );
}

function Figure({
  swatch,
  label,
  month,
  note,
  children,
}: {
  readonly swatch: string;
  readonly label: string;
  readonly month: string;
  readonly note?: string | null;
  readonly children: ReactNode;
}) {
  return (
    <div>
      <p className="flex items-center gap-2 text-sm leading-5 text-text-secondary">
        <span aria-hidden="true" className={cx("h-3 w-3 shrink-0 rounded-[4px]", swatch)} />
        <span>
          {label} {formatMonthId(month, "short")}
          <span className="@max-lg:sr-only"> {month.slice(0, 4)}</span>
        </span>
      </p>
      <p className="mt-1 text-xl leading-7 font-extrabold tracking-[-0.03em] tabular-nums @lg:text-[28px] @lg:leading-9">
        {children}
      </p>
      {note && <p className="text-[13px] leading-[18px] text-text-secondary">{note}</p>}
    </div>
  );
}

/** Garis tegak hitam di bulan yang dipilih, dengan titik di kedua garis dan gelembung untungnya. */
function Marker({
  x,
  sale,
  profit,
  zero,
  loss,
  children,
}: {
  readonly x: number;
  readonly sale: number;
  readonly profit: number;
  readonly zero: number;
  readonly loss: boolean;
  readonly children: ReactNode;
}) {
  const dot =
    "absolute h-3.5 w-3.5 -translate-x-1/2 translate-y-1/2 rounded-full ring-3 ring-surface-card transition-[left,bottom] duration-150";
  return (
    <div className="pointer-events-none">
      <span
        className="absolute w-0.5 -translate-x-1/2 bg-text-primary transition-[left] duration-150"
        style={{
          left: `${x}%`,
          bottom: `${Math.min(profit, zero)}%`,
          height: `${sale - Math.min(profit, zero)}%`,
        }}
      />
      <span className={cx(dot, "bg-text-primary")} style={{ left: `${x}%`, bottom: `${sale}%` }} />
      <span
        className={cx(dot, loss ? "bg-chart-loss" : "bg-chart-good")}
        style={{ left: `${x}%`, bottom: `${profit}%` }}
      />
      <span
        className="absolute w-max rounded-lg bg-text-primary px-3 py-1.5 text-[13px] leading-[18px] font-semibold text-surface-card tabular-nums transition-[left,bottom] duration-150"
        style={{
          left: `${x}%`,
          bottom: `${(sale + profit) / 2}%`,
          transform: `translate(-${x}%, 50%)`,
        }}
      >
        {children}
      </span>
    </div>
  );
}
