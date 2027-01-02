"use client";

import type {
  AgentChartBlock as AgentChartBlockData,
  AgentChartSeriesTone,
  AgentChartValueFormat,
} from "@carilaba/domain";
import { useId, useState } from "react";

import { cx } from "@/components/ui/primitives";
import { formatCount, formatIdr, formatIdrShort } from "@/lib/ui/format";

const TONE_COLOR_MAP: Record<AgentChartSeriesTone, string> = {
  good: "var(--chart-good)",
  thin: "var(--chart-thin)",
  unsure: "var(--chart-unsure)",
  loss: "var(--chart-loss)",
  cost: "var(--chart-cost)",
  fee: "var(--chart-fee)",
  step1: "var(--chart-step-1)",
  step2: "var(--chart-step-2)",
  step3: "var(--chart-step-3)",
  step4: "var(--chart-step-4)",
};

const PALETTE_FALLBACK: readonly string[] = [
  "var(--chart-good)",
  "var(--chart-thin)",
  "var(--chart-step-2)",
  "var(--chart-unsure)",
  "var(--chart-cost)",
  "var(--chart-loss)",
];

function seriesColor(tone: AgentChartSeriesTone | undefined, index: number): string {
  if (tone && TONE_COLOR_MAP[tone]) {
    return TONE_COLOR_MAP[tone];
  }
  return PALETTE_FALLBACK[index % PALETTE_FALLBACK.length] ?? "var(--chart-good)";
}

function toFiniteNumber(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  const trimmed = raw.trim().replace(",", ".");
  if (trimmed === "") return null;
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : null;
}

const countDecimalFormatter = new Intl.NumberFormat("id-ID", {
  minimumFractionDigits: 0,
  maximumFractionDigits: 3,
});

export function formatChartValue(
  raw: string | number | null | undefined,
  format: AgentChartValueFormat,
  compact = false,
): string {
  if (raw === null || raw === undefined) {
    return "Belum tersedia";
  }
  if (format === "IDR") {
    const str = typeof raw === "number" ? String(Math.round(raw)) : raw.trim();
    if (!/^-?\d+$/.test(str)) {
      const n = toFiniteNumber(raw);
      return n === null
        ? "Belum tersedia"
        : compact
          ? formatIdrShort(n)
          : formatIdr(String(Math.round(n)));
    }
    return compact ? formatIdrShort(str) : formatIdr(str);
  }
  const num = toFiniteNumber(raw);
  if (num === null) return "Belum tersedia";
  if (format === "PERCENT") {
    const formatted = new Intl.NumberFormat("id-ID", {
      minimumFractionDigits: Number.isInteger(num) ? 0 : 1,
      maximumFractionDigits: 1,
    }).format(num);
    return `${formatted}%`;
  }
  return Number.isInteger(num) ? formatCount(num) : countDecimalFormatter.format(num);
}

function buildDeduplicatedYTicks(
  minVal: number,
  maxVal: number,
  format: AgentChartValueFormat,
): readonly number[] {
  const candidates =
    minVal < 0 && maxVal > 0
      ? [maxVal, 0, minVal]
      : [maxVal, minVal + (maxVal - minVal) / 2, minVal];
  const seenLabels = new Set<string>();
  const ticks: number[] = [];
  for (const t of candidates) {
    const lbl = formatChartValue(t, format, true);
    if (!seenLabels.has(lbl)) {
      seenLabels.add(lbl);
      ticks.push(t);
    }
  }
  return ticks;
}

function polarToCartesian(cxPos: number, cyPos: number, radius: number, angleDeg: number) {
  const rad = ((angleDeg - 90) * Math.PI) / 180;
  return {
    x: cxPos + radius * Math.cos(rad),
    y: cyPos + radius * Math.sin(rad),
  };
}

function describeArcSlice(
  cxPos: number,
  cyPos: number,
  outerRadius: number,
  innerRadius: number,
  startAngle: number,
  endAngle: number,
): string {
  const sweep = Math.min(359.99, Math.max(0.01, endAngle - startAngle));
  const clampedEnd = startAngle + sweep;
  const outerStart = polarToCartesian(cxPos, cyPos, outerRadius, clampedEnd);
  const outerEnd = polarToCartesian(cxPos, cyPos, outerRadius, startAngle);
  const largeArcFlag = sweep > 180 ? 1 : 0;

  if (innerRadius <= 0) {
    return [
      `M ${cxPos} ${cyPos}`,
      `L ${outerEnd.x} ${outerEnd.y}`,
      `A ${outerRadius} ${outerRadius} 0 ${largeArcFlag} 1 ${outerStart.x} ${outerStart.y}`,
      "Z",
    ].join(" ");
  }

  const innerStart = polarToCartesian(cxPos, cyPos, innerRadius, clampedEnd);
  const innerEnd = polarToCartesian(cxPos, cyPos, innerRadius, startAngle);
  return [
    `M ${outerEnd.x} ${outerEnd.y}`,
    `A ${outerRadius} ${outerRadius} 0 ${largeArcFlag} 1 ${outerStart.x} ${outerStart.y}`,
    `L ${innerStart.x} ${innerStart.y}`,
    `A ${innerRadius} ${innerRadius} 0 ${largeArcFlag} 0 ${innerEnd.x} ${innerEnd.y}`,
    "Z",
  ].join(" ");
}

/**
 * Interactive, responsive, accessible SVG chart renderer supporting all 6+ CariLaba chart types:
 * `LINE`, `AREA`, `BAR`, `HORIZONTAL_BAR`, `PIE`, `DONUT`, and `MULTI_SERIES`.
 */
export function AgentChartBlock({ block }: { readonly block: AgentChartBlockData }) {
  const titleId = useId();
  const [selection, setSelection] = useState<{
    readonly blockRef: AgentChartBlockData;
    readonly index: number | null;
  }>({ blockRef: block, index: null });
  const activeIndex = selection.blockRef === block ? selection.index : null;
  const setActiveIndex = (index: number | null) => setSelection({ blockRef: block, index });

  const hasAnyNumericValue = block.data.some((row) =>
    block.series.some((s) => toFiniteNumber(row[s.key]) !== null),
  );

  return (
    <figure
      aria-labelledby={titleId}
      className="rounded-xl border border-hairline bg-surface-subtle/60 p-4"
    >
      <figcaption className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 id={titleId} className="text-[15px] leading-5 font-bold text-text-primary">
            {block.title}
          </h3>
          {block.description && (
            <p className="mt-0.5 text-[13px] leading-[18px] text-text-secondary">
              {block.description}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {block.periodLabel && (
            <span className="rounded-md bg-surface-card px-2 py-0.5 text-xs font-medium text-text-secondary ring-1 ring-hairline">
              {block.periodLabel}
            </span>
          )}
          {block.provenance.isEstimated && (
            <span className="rounded-md bg-warn-bg px-2 py-0.5 text-xs font-semibold text-warn">
              Perkiraan
            </span>
          )}
          {block.provenance.isStale && (
            <span className="rounded-md bg-warn-bg px-2 py-0.5 text-xs font-semibold text-warn">
              Data belum terbaru
            </span>
          )}
        </div>
      </figcaption>

      {/* Legend for multi-series or single-series Cartesian charts */}
      {block.chartType !== "PIE" && block.chartType !== "DONUT" && block.series.length > 0 && (
        <ul className="mt-3 flex flex-wrap gap-x-4 gap-y-1.5 text-xs text-text-secondary">
          {block.series.map((s, idx) => (
            <li key={s.key} className="inline-flex items-center gap-1.5">
              <span
                aria-hidden="true"
                className="inline-block h-2.5 w-2.5 rounded-xs"
                style={{ backgroundColor: seriesColor(s.tone, idx) }}
              />
              <span>{s.label}</span>
            </li>
          ))}
        </ul>
      )}

      <div className="mt-3">
        {!hasAnyNumericValue ? (
          <p className="rounded-lg border border-dashed border-hairline bg-surface-card px-3 py-5 text-center text-sm text-text-secondary">
            Data numerik belum cukup untuk menampilkan grafik.
          </p>
        ) : block.chartType === "HORIZONTAL_BAR" ? (
          <HorizontalBarChartView
            block={block}
            activeIndex={activeIndex}
            onSelect={setActiveIndex}
          />
        ) : block.chartType === "PIE" || block.chartType === "DONUT" ? (
          <PieDonutChartView block={block} activeIndex={activeIndex} onSelect={setActiveIndex} />
        ) : block.chartType === "LINE" || block.chartType === "AREA" ? (
          <LineAreaChartView block={block} activeIndex={activeIndex} onSelect={setActiveIndex} />
        ) : (
          <VerticalBarChartView block={block} activeIndex={activeIndex} onSelect={setActiveIndex} />
        )}
      </div>

      {/* Interactive selected datum readout */}
      {activeIndex !== null && block.data[activeIndex] && (
        <div
          role="status"
          aria-live="polite"
          className="mt-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-hairline bg-surface-card px-3 py-2 text-xs"
        >
          <span className="font-semibold text-text-primary">
            {String(
              block.data[activeIndex]?.fullLabel ?? block.data[activeIndex]?.[block.xKey] ?? "",
            )}
          </span>
          <div className="flex flex-wrap gap-3 tabular-nums">
            {block.series.map((s, idx) => (
              <span key={s.key} className="inline-flex items-center gap-1.5">
                <span
                  aria-hidden="true"
                  className="inline-block h-2 w-2 rounded-xs"
                  style={{ backgroundColor: seriesColor(s.tone, idx) }}
                />
                <span className="text-text-secondary">{s.label}:</span>
                <span className="font-semibold text-text-primary">
                  {formatChartValue(block.data[activeIndex]?.[s.key], s.format)}
                </span>
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Accessible text & table alternative */}
      <details className="mt-3 border-t border-hairline pt-2">
        <summary className="text-xs font-semibold text-text-secondary hover:text-text-primary">
          Lihat ringkasan teks &amp; angka grafik
        </summary>
        <p className="mt-1.5 text-xs leading-5 text-text-secondary">{block.accessibleSummary}</p>
        <div className="mt-2 overflow-x-auto">
          <table className="w-full text-left text-xs tabular-nums">
            <thead>
              <tr className="border-b border-hairline text-text-secondary">
                <th className="py-1 pr-3 font-semibold">{block.xLabel ?? "Kategori"}</th>
                {block.series.map((s) => (
                  <th key={s.key} className="py-1 pl-3 text-right font-semibold">
                    {s.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-hairline">
              {block.data.map((row, idx) => (
                <tr key={idx}>
                  <td className="py-1 pr-3 text-text-primary">
                    {String(row.fullLabel ?? row[block.xKey] ?? "-")}
                  </td>
                  {block.series.map((s) => (
                    <td key={s.key} className="py-1 pl-3 text-right font-medium text-text-primary">
                      {formatChartValue(row[s.key], s.format)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </figure>
  );
}

function HorizontalBarChartView({
  block,
  activeIndex,
  onSelect,
}: {
  readonly block: AgentChartBlockData;
  readonly activeIndex: number | null;
  readonly onSelect: (idx: number | null) => void;
}) {
  const primary = block.series[0]!;
  const values = block.data.map((d) => toFiniteNumber(d[primary.key]));
  const finite = values.filter((v): v is number => v !== null);
  const hasNegative = finite.some((v) => v < 0);
  const maxAbs = Math.max(1, ...finite.map((v) => Math.abs(v)));

  return (
    <div role="group" aria-label={block.accessibleSummary} className="space-y-2.5">
      {block.data.map((row, idx) => {
        const val = values[idx] ?? null;
        const magnitudePct =
          val === null || val === 0
            ? 0
            : Math.min(100, Math.max(2, (Math.abs(val) / maxAbs) * 100));
        const barFill =
          val === null
            ? "var(--chart-track)"
            : val < 0
              ? "var(--chart-loss)"
              : block.valueFormat === "PERCENT" && val < 15
                ? "var(--chart-thin)"
                : seriesColor(primary.tone, 0);
        const label = String(row[block.xKey] ?? "-");
        const formatted = formatChartValue(row[primary.key], primary.format);
        const isActive = activeIndex === idx;

        return (
          <button
            key={`${label}-${idx}`}
            type="button"
            aria-label={`${label}: ${formatted}`}
            onMouseEnter={() => onSelect(idx)}
            onFocus={() => onSelect(idx)}
            onBlur={() => onSelect(null)}
            onMouseLeave={() => onSelect(null)}
            className={cx(
              "block w-full rounded-lg p-1.5 text-left transition-colors",
              isActive ? "bg-surface-card ring-1 ring-hairline" : "hover:bg-surface-card/70",
            )}
          >
            <div className="flex items-baseline justify-between gap-2 text-xs">
              <span className="truncate font-medium text-text-primary">{label}</span>
              <span
                className={cx(
                  "shrink-0 font-semibold tabular-nums",
                  val !== null && val < 0 ? "text-danger" : "text-text-primary",
                )}
              >
                {formatted}
              </span>
            </div>
            {hasNegative ? (
              <div className="relative mt-1 flex h-2.5 w-full items-center overflow-hidden rounded-full bg-chart-track">
                <div className="flex h-full w-1/2 justify-end border-r border-text-secondary/50">
                  {val !== null && val < 0 && (
                    <div
                      className="h-full rounded-l-full transition-all"
                      style={{ width: `${magnitudePct}%`, backgroundColor: barFill }}
                    />
                  )}
                </div>
                <div className="flex h-full w-1/2 justify-start">
                  {val !== null && val > 0 && (
                    <div
                      className="h-full rounded-r-full transition-all"
                      style={{ width: `${magnitudePct}%`, backgroundColor: barFill }}
                    />
                  )}
                </div>
              </div>
            ) : (
              <div className="mt-1 h-2.5 w-full overflow-hidden rounded-full bg-chart-track">
                {magnitudePct > 0 && (
                  <div
                    className="h-full rounded-full transition-all"
                    style={{ width: `${magnitudePct}%`, backgroundColor: barFill }}
                  />
                )}
              </div>
            )}
          </button>
        );
      })}
    </div>
  );
}

function VerticalBarChartView({
  block,
  activeIndex,
  onSelect,
}: {
  readonly block: AgentChartBlockData;
  readonly activeIndex: number | null;
  readonly onSelect: (idx: number | null) => void;
}) {
  const width = 560;
  const height = 220;
  const pad = { top: 18, right: 16, bottom: 44, left: 56 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const allVals: number[] = [];
  for (const row of block.data) {
    for (const s of block.series) {
      const v = toFiniteNumber(row[s.key]);
      if (v !== null) allVals.push(v);
    }
  }
  const minVal = Math.min(0, ...allVals);
  let maxVal = Math.max(0, ...allVals);
  if (maxVal === minVal) {
    maxVal = minVal + 1;
  }
  const span = Math.max(1e-6, maxVal - minVal);

  const yOf = (v: number) => pad.top + ((maxVal - v) / span) * plotH;
  const zeroY = yOf(0);
  const groupW = plotW / Math.max(1, block.data.length);
  const innerGroupW = Math.min(groupW * 0.72, block.series.length * 32);
  const barW = Math.max(8, innerGroupW / Math.max(1, block.series.length) - 3);
  const yTicks = buildDeduplicatedYTicks(minVal, maxVal, block.valueFormat);

  return (
    <div className="w-full overflow-x-auto">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        role="group"
        aria-label={block.accessibleSummary}
        className="h-auto w-full min-w-[320px]"
      >
        {yTicks.map((tick, i) => {
          const y = yOf(tick);
          return (
            <g key={i}>
              <line
                x1={pad.left}
                x2={width - pad.right}
                y1={y}
                y2={y}
                stroke={tick === 0 ? "var(--border-control)" : "var(--hairline)"}
                strokeDasharray={tick === 0 ? undefined : "3 3"}
              />
              <text
                x={pad.left - 8}
                y={y + 4}
                textAnchor="end"
                fontSize="11"
                fill="var(--text-secondary)"
              >
                {formatChartValue(tick, block.valueFormat, true)}
              </text>
            </g>
          );
        })}

        {block.data.map((row, idx) => {
          const centerX = pad.left + groupW * idx + groupW / 2;
          const startX = centerX - (block.series.length * (barW + 3) - 3) / 2;
          const label = String(row[block.xKey] ?? "");
          const shortLabel = label.length > 14 ? `${label.slice(0, 12)}…` : label;
          const ariaSummary = `${label}: ${block.series.map((s) => `${s.label} ${formatChartValue(row[s.key], s.format)}`).join(", ")}`;

          return (
            <g
              key={idx}
              tabIndex={0}
              role="button"
              aria-label={ariaSummary}
              onMouseEnter={() => onSelect(idx)}
              onFocus={() => onSelect(idx)}
              onBlur={() => onSelect(null)}
              onMouseLeave={() => onSelect(null)}
              className="cursor-pointer outline-none"
            >
              {activeIndex === idx && (
                <rect
                  x={pad.left + groupW * idx + 2}
                  y={pad.top}
                  width={Math.max(4, groupW - 4)}
                  height={plotH}
                  rx={6}
                  fill="var(--surface-card)"
                  opacity={0.7}
                />
              )}
              {block.series.map((s, sIdx) => {
                const v = toFiniteNumber(row[s.key]);
                if (v === null) return null;
                const yTop = v >= 0 ? yOf(v) : zeroY;
                const barH = v === 0 ? 0 : Math.max(2, Math.abs(yOf(v) - zeroY));
                const x = startX + sIdx * (barW + 3);
                return (
                  <rect
                    key={s.key}
                    x={x}
                    y={yTop}
                    width={barW}
                    height={barH}
                    rx={3}
                    fill={v < 0 ? "var(--chart-loss)" : seriesColor(s.tone, sIdx)}
                  >
                    <title>{`${label} — ${s.label}: ${formatChartValue(row[s.key], s.format)}`}</title>
                  </rect>
                );
              })}
              <text
                x={centerX}
                y={height - 14}
                textAnchor="middle"
                fontSize="11"
                fill="var(--text-secondary)"
              >
                {shortLabel}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

function LineAreaChartView({
  block,
  activeIndex,
  onSelect,
}: {
  readonly block: AgentChartBlockData;
  readonly activeIndex: number | null;
  readonly onSelect: (idx: number | null) => void;
}) {
  const gradId = useId();
  const width = 560;
  const height = 220;
  const pad = { top: 18, right: 20, bottom: 42, left: 56 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const allVals: number[] = [];
  for (const row of block.data) {
    for (const s of block.series) {
      const v = toFiniteNumber(row[s.key]);
      if (v !== null) allVals.push(v);
    }
  }
  const minVal = Math.min(0, ...allVals);
  let maxVal = Math.max(0, ...allVals);
  if (maxVal === minVal) {
    maxVal = minVal + 1;
  }
  const span = Math.max(1e-6, maxVal - minVal);

  const xOf = (i: number) =>
    block.data.length <= 1
      ? pad.left + plotW / 2
      : pad.left + (i / (block.data.length - 1)) * plotW;
  const yOf = (v: number) => pad.top + ((maxVal - v) / span) * plotH;
  const baselineY = yOf(Math.max(0, minVal));
  const yTicks = buildDeduplicatedYTicks(minVal, maxVal, block.valueFormat);

  return (
    <div className="w-full overflow-x-auto">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        role="group"
        aria-label={block.accessibleSummary}
        className="h-auto w-full min-w-[320px]"
      >
        <defs>
          {block.series.map((s, sIdx) => (
            <linearGradient key={s.key} id={`${gradId}-${sIdx}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={seriesColor(s.tone, sIdx)} stopOpacity="0.28" />
              <stop offset="100%" stopColor={seriesColor(s.tone, sIdx)} stopOpacity="0.02" />
            </linearGradient>
          ))}
        </defs>

        {yTicks.map((tick, i) => {
          const y = yOf(tick);
          return (
            <g key={i}>
              <line
                x1={pad.left}
                x2={width - pad.right}
                y1={y}
                y2={y}
                stroke={tick === 0 ? "var(--border-control)" : "var(--hairline)"}
                strokeDasharray={tick === 0 ? undefined : "3 3"}
              />
              <text
                x={pad.left - 8}
                y={y + 4}
                textAnchor="end"
                fontSize="11"
                fill="var(--text-secondary)"
              >
                {formatChartValue(tick, block.valueFormat, true)}
              </text>
            </g>
          );
        })}

        {block.series.map((s, sIdx) => {
          const pts = block.data
            .map((row, idx) => {
              const v = toFiniteNumber(row[s.key]);
              return v === null ? null : { x: xOf(idx), y: yOf(v), idx, v, raw: row[s.key] };
            })
            .filter((p): p is NonNullable<typeof p> => p !== null);

          if (pts.length === 0) return null;
          const stroke = seriesColor(s.tone, sIdx);
          const linePath = pts.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x} ${p.y}`).join(" ");
          const areaPath =
            block.chartType === "AREA" && pts.length >= 2
              ? `${linePath} L ${pts[pts.length - 1]!.x} ${baselineY} L ${pts[0]!.x} ${baselineY} Z`
              : null;

          return (
            <g key={s.key}>
              {areaPath && <path d={areaPath} fill={`url(#${gradId}-${sIdx})`} />}
              <path
                d={linePath}
                fill="none"
                stroke={stroke}
                strokeWidth={2.5}
                strokeLinejoin="round"
              />
              {pts.map((p) => {
                const pointLabel = `${String(block.data[p.idx]?.[block.xKey] ?? "")} — ${s.label}: ${formatChartValue(p.raw, s.format)}`;
                return (
                  <circle
                    key={p.idx}
                    cx={p.x}
                    cy={p.y}
                    r={activeIndex === p.idx ? 5.5 : 4}
                    fill="var(--surface-card)"
                    stroke={stroke}
                    strokeWidth={2.5}
                    tabIndex={0}
                    role="button"
                    aria-label={pointLabel}
                    onMouseEnter={() => onSelect(p.idx)}
                    onFocus={() => onSelect(p.idx)}
                    onBlur={() => onSelect(null)}
                    onMouseLeave={() => onSelect(null)}
                    className="cursor-pointer outline-none"
                  >
                    <title>{pointLabel}</title>
                  </circle>
                );
              })}
            </g>
          );
        })}

        {block.data.map((row, idx) => (
          <text
            key={idx}
            x={xOf(idx)}
            y={height - 14}
            textAnchor="middle"
            fontSize="11"
            fill="var(--text-secondary)"
          >
            {String(row[block.xKey] ?? "").slice(0, 12)}
          </text>
        ))}
      </svg>
    </div>
  );
}

function PieDonutChartView({
  block,
  activeIndex,
  onSelect,
}: {
  readonly block: AgentChartBlockData;
  readonly activeIndex: number | null;
  readonly onSelect: (idx: number | null) => void;
}) {
  const primary = block.series[0]!;
  const parsedRows = block.data.map((row, idx) => ({
    idx,
    label: String(row[block.xKey] ?? "-"),
    raw: row[primary.key],
    val: toFiniteNumber(row[primary.key]),
  }));

  if (parsedRows.some((r) => r.val !== null && r.val < 0)) {
    return (
      <p className="rounded-lg border border-dashed border-hairline bg-surface-card px-3 py-4 text-center text-sm text-text-secondary">
        Diagram lingkaran tidak dapat menampilkan nilai negatif secara proporsional. Lihat tabel
        angka di bawah.
      </p>
    );
  }

  const slices = parsedRows.filter(
    (
      s,
    ): s is {
      readonly idx: number;
      readonly label: string;
      readonly raw: string | number | null;
      readonly val: number;
    } => s.val !== null && s.val > 0,
  );

  const total = slices.reduce((acc, s) => acc + s.val, 0);
  if (total <= 0) {
    return (
      <p className="rounded-lg border border-dashed border-hairline bg-surface-card px-3 py-4 text-center text-sm text-text-secondary">
        Tidak ada nilai positif untuk ditampilkan pada diagram.
      </p>
    );
  }

  const innerRadius = block.chartType === "DONUT" ? 46 : 0;
  const arcs = slices.reduce<
    readonly {
      readonly slice: (typeof slices)[number];
      readonly path: string;
      readonly color: string;
      readonly endAngle: number;
    }[]
  >((acc, slice, i) => {
    const startAngle = acc.length > 0 ? acc[acc.length - 1]!.endAngle : 0;
    const sweep = (slice.val / total) * 360;
    const endAngle = startAngle + sweep;
    return [
      ...acc,
      {
        slice,
        path: describeArcSlice(90, 90, 78, innerRadius, startAngle, endAngle),
        color: PALETTE_FALLBACK[i % PALETTE_FALLBACK.length]!,
        endAngle,
      },
    ];
  }, []);

  return (
    <div className="flex flex-col items-center gap-4 sm:flex-row sm:items-center">
      <svg
        viewBox="0 0 180 180"
        role="img"
        aria-label={block.accessibleSummary}
        className="h-44 w-44 shrink-0"
      >
        {arcs.map(({ slice, path, color }) => {
          const isActive = activeIndex === slice.idx;
          return (
            <path
              key={slice.idx}
              d={path}
              fill={color}
              opacity={activeIndex === null || isActive ? 1 : 0.45}
              stroke="var(--surface-card)"
              strokeWidth={1.5}
              onMouseEnter={() => onSelect(slice.idx)}
              onMouseLeave={() => onSelect(null)}
              className="cursor-pointer transition-opacity"
            >
              <title>{`${slice.label}: ${formatChartValue(slice.raw, primary.format)}`}</title>
            </path>
          );
        })}
        {block.chartType === "DONUT" && (
          <g>
            <text x={90} y={86} textAnchor="middle" fontSize="11" fill="var(--text-secondary)">
              Total
            </text>
            <text
              x={90}
              y={104}
              textAnchor="middle"
              fontSize="14"
              fontWeight="700"
              fill="var(--text-primary)"
            >
              {formatChartValue(total, primary.format, true)}
            </text>
          </g>
        )}
      </svg>

      <ul className="min-w-0 flex-1 space-y-2 text-xs">
        {slices.map((slice, i) => {
          const share = Math.round((slice.val / total) * 100);
          const color = PALETTE_FALLBACK[i % PALETTE_FALLBACK.length]!;
          return (
            <li key={slice.idx}>
              <button
                type="button"
                aria-label={`${slice.label}: ${formatChartValue(slice.raw, primary.format)} (${share}%)`}
                onMouseEnter={() => onSelect(slice.idx)}
                onFocus={() => onSelect(slice.idx)}
                onBlur={() => onSelect(null)}
                onMouseLeave={() => onSelect(null)}
                className={cx(
                  "flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1 text-left transition-colors",
                  activeIndex === slice.idx
                    ? "bg-surface-card ring-1 ring-hairline"
                    : "hover:bg-surface-card/70",
                )}
              >
                <span className="inline-flex min-w-0 items-center gap-2">
                  <span
                    aria-hidden="true"
                    className="h-2.5 w-2.5 shrink-0 rounded-xs"
                    style={{ backgroundColor: color }}
                  />
                  <span className="truncate font-medium text-text-primary">{slice.label}</span>
                </span>
                <span className="shrink-0 font-semibold text-text-primary tabular-nums">
                  {formatChartValue(slice.raw, primary.format)}{" "}
                  <span className="font-normal text-text-secondary">({share}%)</span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
