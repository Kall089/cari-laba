"use client";

import type {
  AgentDataTableBlock as AgentDataTableBlockData,
  AgentDataTableColumn,
  AgentInsightListBlock as AgentInsightListBlockData,
  AgentMetricGridBlock as AgentMetricGridBlockData,
  AgentRankedListBlock as AgentRankedListBlockData,
  AgentRecommendationBlock as AgentRecommendationBlockData,
  AgentSemanticTone,
  AgentTextBlock as AgentTextBlockData,
  AgentWarningBlock as AgentWarningBlockData,
} from "@carilaba/domain";
import { AlertTriangle, CheckCircle2, Info, Sparkles } from "lucide-react";
import { useState } from "react";

import { AgentInlineMarkdown, AgentMarkdown } from "@/components/agent/agent-markdown";
import { formatChartValue } from "@/components/agent/blocks/agent-chart-block";
import { Button, cx } from "@/components/ui/primitives";
import { formatIdr } from "@/lib/ui/format";

const TONE_VALUE_CLASS: Record<AgentSemanticTone, string> = {
  default: "text-text-primary",
  good: "text-status-ok",
  thin: "text-warn",
  warn: "text-warn",
  danger: "text-danger",
  info: "text-info",
};

export function AgentTextBlock({ block }: { readonly block: AgentTextBlockData }) {
  return (
    <AgentMarkdown
      content={block.content}
      className={cx(
        block.emphasis === "lead"
          ? "font-medium text-text-primary"
          : block.emphasis === "muted"
            ? "text-sm text-text-secondary"
            : "text-text-primary",
      )}
    />
  );
}

export function AgentMetricGrid({ block }: { readonly block: AgentMetricGridBlockData }) {
  return (
    <section aria-label={block.title ?? "Ringkasan metrik"}>
      {block.title && (
        <h3 className="mb-2 text-xs font-semibold tracking-wide text-text-secondary uppercase">
          {block.title}
        </h3>
      )}
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        {block.items.map((item) => (
          <div
            key={item.id}
            className="rounded-xl border border-hairline bg-surface-subtle/60 px-3 py-2.5"
          >
            <div className="flex items-center justify-between gap-1">
              <span className="truncate text-xs text-text-secondary">{item.label}</span>
              {item.estimated && (
                <span className="shrink-0 rounded bg-warn-bg px-1.5 py-0.5 text-[10px] font-semibold text-warn">
                  Perkiraan
                </span>
              )}
            </div>
            <p
              className={cx(
                "mt-1 text-base leading-5 font-bold tabular-nums",
                item.missing || item.value === null
                  ? "text-text-secondary italic"
                  : TONE_VALUE_CLASS[item.tone ?? "default"],
              )}
            >
              {item.formattedValue}
            </p>
            {item.delta && (
              <p className="mt-0.5 truncate text-xs text-text-secondary">{item.delta}</p>
            )}
            <p className="mt-1 truncate text-[11px] text-text-secondary/80">{item.sourceRef}</p>
          </div>
        ))}
      </div>
    </section>
  );
}

function formatTableCell(
  raw: string | number | boolean | null | undefined,
  col: AgentDataTableColumn,
): string {
  if (raw === null || raw === undefined) {
    return "Belum tersedia";
  }
  if (typeof raw === "boolean") {
    return raw ? "Ya" : "Tidak";
  }
  if (col.type === "IDR") {
    return formatIdr(typeof raw === "number" ? String(Math.round(raw)) : raw);
  }
  if (col.type === "PERCENT") {
    return formatChartValue(raw, "PERCENT");
  }
  if (col.type === "COUNT") {
    return formatChartValue(raw, "COUNT");
  }
  return String(raw);
}

function statusPillTone(value: string): string {
  const upper = value.toUpperCase();
  if (upper.includes("COMPLETE") && !upper.includes("INCOMPLETE")) {
    return "bg-status-ok-bg text-status-ok";
  }
  if (upper.includes("VERIFIED") || upper.includes("FRESH")) {
    return "bg-status-ok-bg text-status-ok";
  }
  if (upper.includes("INCOMPLETE") || upper.includes("FAILED") || upper.includes("UNVERIFIED")) {
    return "bg-danger-bg text-danger";
  }
  if (upper.includes("ESTIMATED") || upper.includes("STALE") || upper.includes("UNKNOWN")) {
    return "bg-warn-bg text-warn";
  }
  return "bg-surface-subtle text-text-secondary";
}

export function AgentDataTable({ block }: { readonly block: AgentDataTableBlockData }) {
  const initialLimit = block.initialVisibleRows ?? 10;
  const [expanded, setExpanded] = useState(false);
  const visibleRows = expanded ? block.rows : block.rows.slice(0, initialLimit);

  return (
    <section className="rounded-xl border border-hairline bg-surface-card">
      {(block.title || block.description) && (
        <div className="border-b border-hairline px-3.5 py-2.5">
          {block.title && (
            <h3 className="text-sm leading-5 font-bold text-text-primary">{block.title}</h3>
          )}
          {block.description && (
            <p className="mt-0.5 text-xs text-text-secondary">{block.description}</p>
          )}
        </div>
      )}

      {block.rows.length === 0 ? (
        <p className="px-3.5 py-4 text-sm text-text-secondary">
          Tidak ada baris data untuk ditampilkan.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs tabular-nums">
            <thead>
              <tr className="border-b border-hairline bg-surface-subtle/60 text-text-secondary">
                {block.columns.map((col) => (
                  <th
                    key={col.key}
                    scope="col"
                    className={cx(
                      "px-3 py-2 font-semibold whitespace-nowrap",
                      col.align === "right" ? "text-right" : "text-left",
                    )}
                  >
                    {col.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-hairline">
              {visibleRows.map((row, rIdx) => (
                <tr key={rIdx} className="hover:bg-surface-subtle/40">
                  {block.columns.map((col) => {
                    const cellVal = row[col.key];
                    const isMissing = cellVal === null || cellVal === undefined;
                    const formatted = formatTableCell(cellVal, col);
                    return (
                      <td
                        key={col.key}
                        className={cx(
                          "px-3 py-2",
                          col.align === "right" ? "text-right" : "text-left",
                          isMissing ? "text-text-secondary italic" : "text-text-primary",
                        )}
                      >
                        {col.type === "STATUS" && !isMissing ? (
                          <span
                            className={cx(
                              "inline-block rounded-md px-2 py-0.5 text-[11px] font-semibold",
                              statusPillTone(formatted),
                            )}
                          >
                            {formatted}
                          </span>
                        ) : (
                          formatted
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
            {block.totalRow && (
              <tfoot>
                <tr className="border-t-2 border-hairline bg-surface-subtle/80 font-bold">
                  {block.columns.map((col) => (
                    <td
                      key={col.key}
                      className={cx(
                        "px-3 py-2",
                        col.align === "right" ? "text-right" : "text-left",
                      )}
                    >
                      {formatTableCell(block.totalRow?.[col.key], col)}
                    </td>
                  ))}
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      )}

      {(block.rows.length > visibleRows.length || block.provenance.truncated) && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-hairline px-3.5 py-2 text-xs text-text-secondary">
          <span>
            Menampilkan {visibleRows.length} dari {block.provenance.totalRowCount} baris
            {block.provenance.truncated ? " (data terpaginasi — masih ada halaman berikutnya)" : ""}
            .
          </span>
          {block.rows.length > visibleRows.length && (
            <Button variant="quiet" onClick={() => setExpanded(true)}>
              Lihat semua {block.rows.length} baris
            </Button>
          )}
        </div>
      )}
    </section>
  );
}

export function AgentRankedList({ block }: { readonly block: AgentRankedListBlockData }) {
  return (
    <section className="rounded-xl border border-hairline bg-surface-card p-3.5">
      {block.title && (
        <div className="mb-2.5 flex items-baseline justify-between gap-2">
          <h3 className="text-sm leading-5 font-bold text-text-primary">{block.title}</h3>
          <span className="text-xs text-text-secondary">{block.metricLabel}</span>
        </div>
      )}
      <ol className="divide-y divide-hairline">
        {block.items.map((item) => (
          <li
            key={item.id}
            className="flex items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0"
          >
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-surface-subtle text-xs font-bold text-text-secondary tabular-nums">
                {item.rank}
              </span>
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold text-text-primary">
                  {item.label}
                  {item.estimated && (
                    <span className="ml-1.5 rounded bg-warn-bg px-1.5 py-0.5 text-[10px] font-semibold text-warn">
                      Perkiraan
                    </span>
                  )}
                </p>
                {item.sublabel && (
                  <p className="truncate text-xs text-text-secondary">{item.sublabel}</p>
                )}
              </div>
            </div>
            <span
              className={cx(
                "shrink-0 text-sm font-bold tabular-nums",
                TONE_VALUE_CLASS[item.tone ?? "default"],
              )}
            >
              {item.formattedValue}
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}

export function AgentInsightList({ block }: { readonly block: AgentInsightListBlockData }) {
  return (
    <section className="rounded-xl border border-hairline bg-surface-subtle/60 p-3.5">
      {block.title && (
        <h3 className="mb-2 text-sm leading-5 font-bold text-text-primary">{block.title}</h3>
      )}
      <ul className="space-y-2">
        {block.items.map((item) => {
          const Icon =
            item.tone === "good"
              ? CheckCircle2
              : item.tone === "danger" || item.tone === "warn"
                ? AlertTriangle
                : Info;
          return (
            <li key={item.id} className="flex items-start gap-2.5 text-sm">
              <Icon
                aria-hidden="true"
                className={cx(
                  "mt-0.5 h-4 w-4 shrink-0",
                  item.tone === "good"
                    ? "text-status-ok"
                    : item.tone === "danger"
                      ? "text-danger"
                      : item.tone === "warn"
                        ? "text-warn"
                        : "text-text-secondary",
                )}
              />
              <div className="min-w-0">
                <span className="font-semibold text-text-primary">{item.label}: </span>
                <AgentInlineMarkdown content={item.detail} className="text-text-secondary" />
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function AgentRecommendationCard({
  block,
}: {
  readonly block: AgentRecommendationBlockData;
}) {
  return (
    <section className="rounded-xl border border-hairline bg-surface-card p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Sparkles className="h-4 w-4 text-text-primary" aria-hidden="true" />
          <h3 className="text-sm leading-5 font-bold text-text-primary">{block.title}</h3>
        </div>
        {block.isSimulation && (
          <span className="rounded-md bg-info-bg px-2 py-0.5 text-[11px] font-semibold text-info">
            Simulasi — belum mengubah harga toko
          </span>
        )}
      </div>
      <p className="mt-1 text-xs leading-5 text-text-secondary">
        <AgentInlineMarkdown content={block.summary} />
      </p>
      <ul className="mt-3 divide-y divide-hairline border-t border-hairline">
        {block.items.map((item) => (
          <li key={item.id} className="py-2.5 last:pb-0">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-text-primary">
                  {item.label}
                  {item.estimated && (
                    <span className="ml-1.5 rounded bg-warn-bg px-1.5 py-0.5 text-[10px] font-semibold text-warn">
                      Perkiraan
                    </span>
                  )}
                </p>
                {item.sublabel && <p className="text-xs text-text-secondary">{item.sublabel}</p>}
              </div>
              {item.currentPrice && item.targetPrice && (
                <p className="text-xs font-semibold text-text-primary tabular-nums">
                  {item.currentPrice} → <span className="text-status-ok">{item.targetPrice}</span>
                  {item.currentMargin && item.targetMargin && (
                    <span className="ml-1.5 font-normal text-text-secondary">
                      ({item.currentMargin} → {item.targetMargin})
                    </span>
                  )}
                </p>
              )}
            </div>
            <p className="mt-1 text-xs text-text-secondary">
              <AgentInlineMarkdown content={item.reason} />
            </p>
            {item.monthlyDelta !== undefined && (
              <p className="mt-0.5 text-xs text-text-secondary tabular-nums">
                Simulasi dampak bulanan:{" "}
                <span className="font-semibold text-text-primary">
                  {item.monthlyDelta ?? "Belum tersedia"}
                </span>
              </p>
            )}
          </li>
        ))}
      </ul>
      <p className="mt-3 border-t border-hairline pt-2 text-[11px] leading-4 text-text-secondary">
        {block.disclaimer}
      </p>
    </section>
  );
}

export function AgentWarningBlock({ block }: { readonly block: AgentWarningBlockData }) {
  const palette =
    block.tone === "danger"
      ? "border-danger/30 bg-danger-bg text-danger"
      : block.tone === "warn"
        ? "border-warn/30 bg-warn-bg text-warn"
        : "border-hairline bg-surface-subtle text-text-primary";

  return (
    <section role="note" className={cx("rounded-xl border px-3.5 py-3", palette)}>
      <div className="flex items-center gap-2">
        <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
        <h3 className="text-xs font-bold">{block.title}</h3>
      </div>
      <ul className="mt-1.5 list-disc space-y-1 pl-5 text-xs leading-5">
        {block.items.map((item, idx) => (
          <li key={idx}>
            <AgentInlineMarkdown content={item} />
          </li>
        ))}
      </ul>
    </section>
  );
}
