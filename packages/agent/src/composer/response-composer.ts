import {
  DECIMAL_RATE_SCALE,
  MAX_RESPONSE_BLOCKS,
  parseDecimalRate,
  parseIdrString,
  parseUnitIntervalDecimalRate,
  type AgentChartBlock,
  type AgentDataTableBlock,
  type AgentInsightItem,
  type AgentMetricItem,
  type AgentRankedListItem,
  type AgentRecommendationItem,
  type AgentResponseBlock,
  type DecimalRate,
  type MvpToolName,
} from "@carilaba/domain";

import type {
  ToolCostConfigSnapshot,
  ToolDatasetSnapshot,
  ToolMarginEvaluationSnapshot,
  ToolProductListingSnapshot,
  ToolRecommendationItemSnapshot,
} from "../tools/tool-registry";
import {
  formatIdrDisplay,
  formatPercentDisplay,
  TrustedNumberRegistry,
  validateResponseBlocksGrounding,
} from "../validator/templates-and-grounding";

/**
 * Backend-Authoritative Dynamic Response Composer (`§A–§J`).
 *
 * Guarantees:
 * - Zero LLM-invented numbers, chart points, table rows, KPIs, or HTML/SVG markup.
 * - Pure BigInt / DecimalRate arithmetic for all numeric formatting and sorting.
 * - Presentation Intelligence (`§H`): dynamically selects the clearest combination of
 *   `METRIC_GRID`, `CHART`, `DATA_TABLE`, `RANKED_LIST`, `INSIGHT_LIST`, `RECOMMENDATION`,
 *   and `WARNING` blocks for the user's intent and available backend datasets.
 * - Never fabricates time-series charts when < 2 distinct chronological periods exist.
 * - Never converts `null` missing financial values to zero.
 * - Every emitted block passes strict Zod + C08 numeric grounding validation.
 */

type AnalyticalIntent =
  | "simulation"
  | "cost_diagnosis"
  | "store_comparison"
  | "sales_trend"
  | "sales_summary"
  | "incomplete_cost"
  | "ranking"
  | "low_margin"
  | "overview_priority"
  | "catalog_list"
  | "proposal_status"
  | "activity"
  | "general";

const THIN_MARGIN_SCALED = 100_000n; // 10%
const HEALTHY_MARGIN_SCALED = 150_000n; // 15%

interface NormalizedMarginRow {
  readonly listingId: string;
  readonly productId: string;
  readonly productName: string;
  readonly variantLabel: string | null;
  readonly connectionId: string;
  readonly connectionDisplayName: string;
  readonly provider: string;
  readonly sellingPrice: string;
  readonly unitCost: string | null;
  readonly feeRate: string | null;
  readonly breakEvenPrice: string | null;
  readonly contribution: string | null;
  readonly marginRate: DecimalRate;
  readonly marginFormatted: string;
  readonly marginPercentNumeric: string;
  readonly costCompleteness: string;
  readonly isEstimated: boolean;
  readonly freshness: string;
}

function formatRateToChartPercentString(rate: DecimalRate): string {
  // Exact 1-decimal percentage string e.g. "12.5", "-4.3", "15"
  return formatPercentDisplay(rate).replace("%", "").replace(",", ".");
}

function displayLabelWithStore(
  productName: string,
  variantLabel: string | null,
  storeName: string,
): string {
  const base = variantLabel ? `${productName} (${variantLabel})` : productName;
  return `${base} · ${storeName}`;
}

function shortAxisLabel(productName: string, storeName: string, duplicateProduct: boolean): string {
  const base = productName.length > 22 ? `${productName.slice(0, 19).trimEnd()}...` : productName;
  if (!duplicateProduct) {
    return base;
  }
  const shortStore = storeName.replace(/^Toko\s+/i, "").slice(0, 12);
  return `${base} (${shortStore})`;
}

function detectAnalyticalIntent(
  userMessage: string,
  dataset: ToolDatasetSnapshot,
): AnalyticalIntent {
  const msg = userMessage.toLowerCase();

  if (dataset.recommendations.length > 0) {
    return "simulation";
  }
  if (dataset.proposalStatuses.length > 0) {
    return "proposal_status";
  }
  if (dataset.costConfigs.length > 0 && dataset.productListings.length <= 4) {
    return "cost_diagnosis";
  }
  if (
    /(?:kenapa|mengapa|penyebab|sebab|rincian\s+biaya|komponen\s+biaya|struktur\s+biaya|bedah\s+biaya)/.test(
      msg,
    ) &&
    (dataset.costConfigs.length > 0 || dataset.marginEvaluations.length > 0)
  ) {
    return "cost_diagnosis";
  }
  if (
    /(?:analisis\s+kondisi\s+bisnis|kondisi\s+bisnis|kesehatan\s+bisnis|perbaiki\s+(?:terlebih\s+dahulu|duluan|dulu)|prioritas|evaluasi\s+bisnis|ringkasan\s+bisnis)/.test(
      msg,
    )
  ) {
    return "overview_priority";
  }
  if (
    /(?:bandingkan|perbandingan|vs\b|antar\s*toko|kedua\s+toko|toko\s+a\s+dan\s+b|simulator[\s-]?a.*simulator[\s-]?b)/.test(
      msg,
    )
  ) {
    return "store_comparison";
  }
  if (dataset.salesSummaries.length > 0) {
    if (/(?:tren|perkembangan|grafik\s+penjualan|beberapa\s+bulan|bulanan|historis)/.test(msg)) {
      return "sales_trend";
    }
    return "sales_summary";
  }
  if (
    dataset.completenessFilterApplied === "INCOMPLETE" ||
    /(?:belum\s+lengkap|incomplete|tanpa\s+(?:modal|hpp|biaya)|modal(?:nya)?\s+(?:kosong|belum))/.test(
      msg,
    )
  ) {
    return "incomplete_cost";
  }
  if (
    /(?:paling\s+(?:menguntungkan|untung|tinggi|rendah|tipis|kecil|rugi)|tertinggi|terendah|terbaik|terburuk|ranking|peringkat|urutan|mana\s+yang\s+paling)/.test(
      msg,
    )
  ) {
    return "ranking";
  }
  if (
    dataset.marginFilterApplied !== null ||
    /(?:di\s*bawah|kurang\s+dari|margin\s+(?:rendah|tipis|kecil)|untung\s+tipis|<\s*\d)/.test(msg)
  ) {
    return "low_margin";
  }
  if (
    dataset.activities.length > 0 &&
    dataset.products.length === 0 &&
    dataset.marginEvaluations.length === 0
  ) {
    return "activity";
  }
  if (
    /(?:apa\s+saja\s+yang\s+(?:aku|saya|kami)\s+jual|daftar\s+(?:produk|barang|jualan|katalog)|jual\s+apa\s+saja|produk\s+apa\s+saja)/.test(
      msg,
    )
  ) {
    return "catalog_list";
  }
  if (dataset.marginEvaluations.length > 0 || dataset.productListings.length > 0) {
    return "catalog_list";
  }
  return "general";
}

function collectNormalizedMarginRows(
  dataset: ToolDatasetSnapshot,
  registry: TrustedNumberRegistry,
): readonly NormalizedMarginRow[] {
  const byListing = new Map<string, NormalizedMarginRow>();

  const fromEval = (ev: ToolMarginEvaluationSnapshot): NormalizedMarginRow | null => {
    try {
      const rate = parseDecimalRate(ev.margin, "margin");
      registry.addDecimalRatePercent(rate);
      const marginFormatted = formatPercentDisplay(rate);
      return {
        listingId: ev.listingId,
        productId: ev.productId,
        productName: ev.productName,
        variantLabel: ev.variantLabel,
        connectionId: ev.connectionId,
        connectionDisplayName: ev.connectionDisplayName,
        provider: ev.provider,
        sellingPrice: ev.sellingPrice,
        unitCost: ev.unitCost,
        feeRate: ev.feeRate,
        breakEvenPrice: ev.breakEvenPrice,
        contribution: ev.contributionPerUnit,
        marginRate: rate,
        marginFormatted,
        marginPercentNumeric: formatRateToChartPercentString(rate),
        costCompleteness: ev.costCompleteness,
        isEstimated: ev.isEstimated,
        freshness: ev.freshness,
      };
    } catch {
      return null;
    }
  };

  const fromProductListing = (pl: ToolProductListingSnapshot): NormalizedMarginRow | null => {
    if (!pl.currentMargin || !pl.price) {
      return null;
    }
    try {
      const rate = parseDecimalRate(pl.currentMargin, "margin");
      registry.addDecimalRatePercent(rate);
      return {
        listingId: pl.listingId,
        productId: pl.productId,
        productName: pl.productName,
        variantLabel: pl.variantLabel,
        connectionId: pl.connectionId,
        connectionDisplayName: pl.connectionDisplayName,
        provider: pl.provider,
        sellingPrice: pl.price,
        unitCost: pl.unitCost,
        feeRate: pl.feeRate,
        breakEvenPrice: pl.breakEvenPrice,
        contribution: pl.currentContribution,
        marginRate: rate,
        marginFormatted: formatPercentDisplay(rate),
        marginPercentNumeric: formatRateToChartPercentString(rate),
        costCompleteness: pl.costCompleteness,
        isEstimated: pl.costCompleteness === "ESTIMATED",
        freshness: pl.freshness,
      };
    } catch {
      return null;
    }
  };

  for (const pl of dataset.productListings) {
    const row = fromProductListing(pl);
    if (row) {
      byListing.set(row.listingId, row);
    }
  }
  // Prefer detailed calculate_margins rows when available
  for (const ev of dataset.marginEvaluations) {
    const row = fromEval(ev);
    if (row) {
      byListing.set(row.listingId, row);
    }
  }

  return [...byListing.values()];
}

function collectDataQualityWarnings(
  dataset: ToolDatasetSnapshot,
  registry: TrustedNumberRegistry,
): string[] {
  const warnings: string[] = [];
  const incompleteProducts = dataset.products.filter((p) => p.costCompleteness === "INCOMPLETE");
  const estimatedListings = [
    ...dataset.productListings.filter((l) => l.costCompleteness === "ESTIMATED"),
    ...dataset.marginEvaluations.filter((e) => e.isEstimated),
  ];
  const staleListings = [
    ...dataset.productListings.filter((l) => l.freshness !== "FRESH"),
    ...dataset.marginEvaluations.filter((e) => e.freshness !== "FRESH"),
  ];

  if (incompleteProducts.length > 0 || dataset.productsSkippedIncomplete > 0) {
    const count = Math.max(incompleteProducts.length, dataset.productsSkippedIncomplete);
    registry.addInteger(count);
    warnings.push(
      `${count} produk/listing memiliki modal yang belum lengkap sehingga tidak dihitung sebagai nol dan dilewati dari perhitungan margin.`,
    );
  }
  if (estimatedListings.length > 0) {
    warnings.push(
      "Sebagian produk menggunakan biaya perkiraan (ESTIMATED). Verifikasi komponen modal di halaman Produk sebelum membuat keputusan harga.",
    );
  }
  if (staleListings.length > 0) {
    warnings.push(
      "Sebagian data harga toko belum terbaru (STALE). Jalankan sinkronisasi di halaman Toko sebelum mengeksekusi perubahan harga.",
    );
  }
  if (dataset.productsHasMore) {
    warnings.push(
      "Daftar produk terpaginasi (masih ada halaman berikutnya). Persempit filter produk atau toko untuk melihat cakupan lengkap.",
    );
  }
  if (dataset.products.some((p) => p.hasMoreListings)) {
    warnings.push(
      "Sebagian produk memiliki lebih banyak listing daripada batas tampilan awal per produk.",
    );
  }
  if (dataset.costConfigs.some((c) => c.hasMoreListings)) {
    warnings.push(
      "Sebagian konfigurasi biaya produk memiliki lebih banyak listing daripada batas tampilan awal.",
    );
  }
  return warnings;
}

function marginTone(rate: DecimalRate): "good" | "thin" | "danger" {
  if (rate.scaled < 0n) return "danger";
  if (rate.scaled < HEALTHY_MARGIN_SCALED) return "thin";
  return "good";
}

function sourceToolsUsed(dataset: ToolDatasetSnapshot, fallback: MvpToolName): MvpToolName[] {
  const unique = [...new Set(dataset.executedTools)];
  return unique.length > 0 ? unique : [fallback];
}

function buildMarginHorizontalBarChart(
  rows: readonly NormalizedMarginRow[],
  options: {
    readonly title: string;
    readonly description: string;
    readonly sourceTools: readonly MvpToolName[];
    readonly sortDirection: "asc" | "desc";
    readonly maxItems?: number;
  },
  registry: TrustedNumberRegistry,
): AgentChartBlock | null {
  if (rows.length === 0) {
    return null;
  }
  const sorted = [...rows].sort((a, b) => {
    const diff = a.marginRate.scaled - b.marginRate.scaled;
    const cmp = diff < 0n ? -1 : diff > 0n ? 1 : 0;
    return options.sortDirection === "asc" ? cmp : -cmp;
  });
  const sliced = sorted.slice(0, options.maxItems ?? 12);
  const productCounts = new Map<string, number>();
  for (const r of sliced) {
    productCounts.set(r.productName, (productCounts.get(r.productName) ?? 0) + 1);
  }

  registry.addInteger(sliced.length);
  const data = sliced.map((r) => ({
    label: shortAxisLabel(
      r.productName,
      r.connectionDisplayName,
      (productCounts.get(r.productName) ?? 0) > 1,
    ),
    fullLabel: displayLabelWithStore(r.productName, r.variantLabel, r.connectionDisplayName),
    marginPct: r.marginPercentNumeric,
  }));

  const first = sliced[0]!;
  const last = sliced[sliced.length - 1]!;
  const isEstimated = sliced.some((r) => r.isEstimated);
  const isStale = sliced.some((r) => r.freshness !== "FRESH");

  return {
    type: "CHART",
    chartType: "HORIZONTAL_BAR",
    title: options.title,
    description: options.description,
    xKey: "label",
    xLabel: "Produk / Listing",
    yLabel: "Margin Kontribusi (%)",
    valueFormat: "PERCENT",
    unit: "%",
    series: [
      {
        key: "marginPct",
        label: "Margin kontribusi",
        format: "PERCENT",
        tone: options.sortDirection === "asc" ? "thin" : "good",
      },
    ],
    data,
    provenance: {
      sourceTools: [...options.sourceTools],
      totalReconciledCount: sliced.length,
      ...(isEstimated ? { isEstimated: true } : {}),
      ...(isStale ? { isStale: true } : {}),
    },
    accessibleSummary: `Grafik batang horizontal menampilkan ${sliced.length} listing: dari ${first.productName} (${first.marginFormatted}) hingga ${last.productName} (${last.marginFormatted}).`,
  };
}

function composeSimulationBlocks(
  dataset: ToolDatasetSnapshot,
  registry: TrustedNumberRegistry,
): AgentResponseBlock[] {
  const blocks: AgentResponseBlock[] = [];
  const recs = dataset.recommendations;
  const ready = recs.filter((r) => r.outcome === "READY" && !r.targetAlreadyMet);
  const targetMet = recs.filter((r) => r.outcome === "READY" && r.targetAlreadyMet);
  const rejected = recs.filter((r) => r.outcome === "REJECTED");
  const tools = sourceToolsUsed(dataset, "recommend_price");

  registry.addInteger(recs.length);
  registry.addInteger(ready.length);
  registry.addInteger(targetMet.length);
  registry.addInteger(rejected.length);

  const metrics: AgentMetricItem[] = [
    {
      id: "rec-ready",
      label: "Perlu penyesuaian harga",
      value: String(ready.length),
      formattedValue: `${ready.length} listing`,
      unit: "COUNT",
      tone: ready.length > 0 ? "good" : "default",
      sourceRef: "recommend_price",
    },
    {
      id: "rec-target-met",
      label: "Sudah capai target",
      value: String(targetMet.length),
      formattedValue: `${targetMet.length} listing`,
      unit: "COUNT",
      tone: "default",
      sourceRef: "recommend_price",
    },
    {
      id: "rec-rejected",
      label: "Ditolak guardrail",
      value: String(rejected.length),
      formattedValue: `${rejected.length} listing`,
      unit: "COUNT",
      tone: rejected.length > 0 ? "warn" : "default",
      sourceRef: "recommend_price",
    },
  ];

  if (
    dataset.aggregatedMonthlyImpactStatus === "AVAILABLE" &&
    dataset.aggregatedMonthlyDelta !== null
  ) {
    const deltaIdr = parseIdrString(dataset.aggregatedMonthlyDelta, "aggDelta");
    registry.addIdr(deltaIdr);
    metrics.push({
      id: "rec-monthly-delta",
      label: "Simulasi dampak bulanan",
      value: dataset.aggregatedMonthlyDelta,
      formattedValue: formatIdrDisplay(deltaIdr),
      unit: "IDR",
      tone: deltaIdr >= 0n ? "good" : "danger",
      estimated: true,
      sourceRef: "recommend_price (simulasi)",
    });
  } else {
    metrics.push({
      id: "rec-monthly-delta",
      label: "Simulasi dampak bulanan",
      value: null,
      formattedValue: "Belum tersedia",
      unit: "IDR",
      tone: "warn",
      missing: true,
      sourceRef: "volume bulanan belum tersedia",
    });
  }

  blocks.push({
    type: "METRIC_GRID",
    title: "Ringkasan Simulasi Harga",
    items: metrics,
  });

  // Multi-series comparison chart: Current Margin vs Target Margin
  const chartable = recs.filter(
    (
      r,
    ): r is ToolRecommendationItemSnapshot & {
      readonly currentMargin: string;
      readonly targetMargin: string;
      readonly expectedPrice: string;
      readonly targetPrice: string;
    } =>
      r.outcome === "READY" &&
      typeof r.currentMargin === "string" &&
      typeof r.targetMargin === "string" &&
      typeof r.expectedPrice === "string" &&
      typeof r.targetPrice === "string",
  );

  if (chartable.length >= 1) {
    const sliced = chartable.slice(0, 10);
    registry.addInteger(sliced.length);
    const productCounts = new Map<string, number>();
    for (const r of sliced) {
      productCounts.set(r.productName, (productCounts.get(r.productName) ?? 0) + 1);
    }

    const chartData = sliced.map((r) => {
      const curRate = parseDecimalRate(r.currentMargin, "curMargin");
      const tgtRate = parseDecimalRate(r.targetMargin, "tgtMargin");
      registry.addDecimalRatePercent(curRate);
      registry.addDecimalRatePercent(tgtRate);
      return {
        label: shortAxisLabel(
          r.productName,
          r.connectionDisplayName ?? "",
          (productCounts.get(r.productName) ?? 0) > 1,
        ),
        fullLabel: r.connectionDisplayName
          ? `${r.productName} · ${r.connectionDisplayName}`
          : r.productName,
        currentMarginPct: formatRateToChartPercentString(curRate),
        targetMarginPct: formatRateToChartPercentString(tgtRate),
      };
    });

    blocks.push({
      type: "CHART",
      chartType: "MULTI_SERIES",
      title: "Perbandingan Margin Saat Ini vs Simulasi Target",
      description:
        "Membandingkan margin kontribusi saat ini dengan proyeksi margin kontribusi pada harga target (simulasi — harga toko belum berubah).",
      xKey: "label",
      xLabel: "Produk / Listing",
      yLabel: "Margin Kontribusi (%)",
      valueFormat: "PERCENT",
      unit: "%",
      series: [
        { key: "currentMarginPct", label: "Margin saat ini", format: "PERCENT", tone: "cost" },
        { key: "targetMarginPct", label: "Margin simulasi", format: "PERCENT", tone: "good" },
      ],
      data: chartData,
      provenance: {
        sourceTools: tools,
        totalReconciledCount: sliced.length,
        isEstimated: sliced.some((r) => r.costCompleteness === "ESTIMATED"),
      },
      accessibleSummary: `Grafik perbandingan menampilkan ${sliced.length} listing antara margin saat ini dan margin hasil simulasi.`,
    });
  }

  // Recommendation block
  const recItems: AgentRecommendationItem[] = recs.slice(0, 10).map((r) => {
    if (
      r.outcome === "READY" &&
      r.expectedPrice &&
      r.targetPrice &&
      r.currentMargin &&
      r.targetMargin
    ) {
      const exp = parseIdrString(r.expectedPrice, "exp");
      const tgt = parseIdrString(r.targetPrice, "tgt");
      const curM = parseDecimalRate(r.currentMargin, "curM");
      const tgtM = parseDecimalRate(r.targetMargin, "tgtM");
      registry.addIdr(exp);
      registry.addIdr(tgt);
      registry.addDecimalRatePercent(curM);
      registry.addDecimalRatePercent(tgtM);
      const deltaDisplay =
        r.monthlyDelta !== null && r.monthlyDelta !== undefined
          ? formatIdrDisplay(parseIdrString(r.monthlyDelta, "mDelta"))
          : null;
      return {
        id: r.recommendationId ?? r.listingId,
        listingId: r.listingId,
        label: r.productName,
        ...(r.connectionDisplayName ? { sublabel: r.connectionDisplayName } : {}),
        currentPrice: formatIdrDisplay(exp),
        targetPrice: formatIdrDisplay(tgt),
        currentMargin: formatPercentDisplay(curM),
        targetMargin: formatPercentDisplay(tgtM),
        monthlyDelta: deltaDisplay,
        reason: r.targetAlreadyMet
          ? "Margin saat ini sudah mencapai atau melampaui target sehingga harga tidak perlu dinaikkan."
          : "Dihitung secara deterministik oleh domain service sesuai target dan batas guardrail.",
        estimated: r.costCompleteness === "ESTIMATED",
        status: r.targetAlreadyMet ? "TARGET_MET" : "READY",
      };
    }
    return {
      id: r.listingId,
      listingId: r.listingId,
      label: r.productName,
      ...(r.connectionDisplayName ? { sublabel: r.connectionDisplayName } : {}),
      reason: r.message ?? "Ditolak oleh aturan guardrail harga.",
      status: "REJECTED",
    };
  });

  if (recItems.length > 0) {
    blocks.push({
      type: "RECOMMENDATION",
      title: "Rincian Simulasi Rekomendasi Harga",
      summary: dataset.createdProposal
        ? `Draf proposal versi ${dataset.createdProposal.version} telah disiapkan untuk ditinjau di halaman Persetujuan. Belum ada harga toko yang berubah.`
        : "Hasil ini adalah simulasi harga. Belum ada proposal dibuat dan belum ada perubahan harga di toko.",
      isSimulation: true,
      items: recItems,
      disclaimer:
        "Proyeksi dampak bulanan bersifat simulasi sensitivitas, bukan jaminan keuntungan. Perubahan harga hanya berlaku setelah disetujui pemilik di halaman Persetujuan.",
    });
  }

  const warnings = collectDataQualityWarnings(dataset, registry);
  if (dataset.excludedWithoutValidVolumeCount > 0) {
    registry.addInteger(dataset.excludedWithoutValidVolumeCount);
    warnings.push(
      `${dataset.excludedWithoutValidVolumeCount} listing belum memiliki data volume terjual yang valid sehingga dampak bulanannya ditampilkan sebagai belum tersedia.`,
    );
  }
  if (rejected.length > 0) {
    warnings.push(
      `${rejected.length} listing ditolak guardrail (misalnya melampaui batas perubahan maksimum atau modal belum lengkap).`,
    );
  }
  if (warnings.length > 0) {
    blocks.push({
      type: "WARNING",
      tone: "warn",
      title: "Catatan Asumsi & Guardrail",
      items: warnings.slice(0, 8),
    });
  }

  return blocks;
}

function composeCostDiagnosisBlocks(
  dataset: ToolDatasetSnapshot,
  marginRows: readonly NormalizedMarginRow[],
  registry: TrustedNumberRegistry,
): AgentResponseBlock[] {
  const blocks: AgentResponseBlock[] = [];
  const tools = sourceToolsUsed(dataset, "get_cost_config");
  const cc: ToolCostConfigSnapshot | undefined = dataset.costConfigs[0];
  const primaryMargin =
    (cc ? marginRows.find((r) => r.productId === cc.productId) : undefined) ?? marginRows[0];

  const metrics: AgentMetricItem[] = [];
  if (primaryMargin) {
    const sellIdr = parseIdrString(primaryMargin.sellingPrice, "sell");
    registry.addIdr(sellIdr);
    metrics.push({
      id: "diag-price",
      label: "Harga jual",
      value: primaryMargin.sellingPrice,
      formattedValue: formatIdrDisplay(sellIdr),
      unit: "IDR",
      sourceRef: primaryMargin.connectionDisplayName,
    });
    if (primaryMargin.unitCost) {
      const costIdr = parseIdrString(primaryMargin.unitCost, "cost");
      registry.addIdr(costIdr);
      metrics.push({
        id: "diag-cost",
        label: "Total biaya / unit",
        value: primaryMargin.unitCost,
        formattedValue: formatIdrDisplay(costIdr),
        unit: "IDR",
        estimated: primaryMargin.isEstimated,
        sourceRef: "get_cost_config",
      });
    }
    metrics.push({
      id: "diag-margin",
      label: "Margin kontribusi",
      value: primaryMargin.marginPercentNumeric,
      formattedValue: primaryMargin.marginFormatted,
      unit: "PERCENT",
      tone: marginTone(primaryMargin.marginRate),
      estimated: primaryMargin.isEstimated,
      sourceRef: "calculate_margins",
    });
    if (primaryMargin.breakEvenPrice) {
      const beIdr = parseIdrString(primaryMargin.breakEvenPrice, "be");
      registry.addIdr(beIdr);
      metrics.push({
        id: "diag-be",
        label: "Harga impas (break-even)",
        value: primaryMargin.breakEvenPrice,
        formattedValue: formatIdrDisplay(beIdr),
        unit: "IDR",
        sourceRef: "calculate_margins",
      });
    }
  } else if (cc) {
    metrics.push({
      id: "diag-completeness",
      label: "Status modal",
      value: null,
      formattedValue: cc.costCompleteness,
      unit: "TEXT",
      tone: cc.costCompleteness === "INCOMPLETE" ? "danger" : "warn",
      missing: cc.costCompleteness === "INCOMPLETE",
      sourceRef: "get_cost_config",
    });
  }

  if (metrics.length > 0) {
    blocks.push({
      type: "METRIC_GRID",
      title: cc ? `Ringkasan Biaya: ${cc.productName}` : "Ringkasan Biaya & Margin",
      items: metrics,
    });
  }

  // Cost component composition chart (DONUT) from verified backend components
  if (cc) {
    const components: Array<{
      readonly key: string;
      readonly label: string;
      readonly value: bigint;
    }> = [];
    const addComp = (key: string, label: string, raw: string | null) => {
      if (!raw) return;
      const val = parseIdrString(raw, key);
      if (val > 0n) {
        registry.addIdr(val);
        components.push({ key, label, value: val });
      }
    };
    addComp("cogs", "HPP / Modal pokok", cc.cogs);
    addComp("packaging", "Kemasan", cc.packaging);
    addComp("sellerDiscount", "Diskon penjual", cc.sellerDiscount);
    addComp("adsPerUnit", "Iklan per unit", cc.adsPerUnit);
    addComp("returnsPerUnit", "Estimasi retur", cc.returnsPerUnit);
    addComp("otherFixedPerUnit", "Biaya tetap lain", cc.otherFixedPerUnit);

    // Include marketplace fee amount from primary margin evaluation if available
    const evalRow = dataset.marginEvaluations.find((e) => e.productId === cc.productId);
    if (evalRow) {
      const feeVal = parseIdrString(evalRow.feeAmount, "feeAmount");
      if (feeVal > 0n) {
        registry.addIdr(feeVal);
        components.push({ key: "feeAmount", label: "Potongan toko", value: feeVal });
      }
    }

    if (components.length >= 2) {
      registry.addInteger(components.length);
      blocks.push({
        type: "CHART",
        chartType: "DONUT",
        title: `Komposisi Biaya per Unit — ${cc.productName}`,
        description:
          "Menunjukkan porsi tiap komponen biaya dan potongan toko yang membentuk beban per unit.",
        xKey: "label",
        valueFormat: "IDR",
        unit: "IDR",
        series: [{ key: "amount", label: "Nominal (Rp)", format: "IDR", tone: "cost" }],
        data: components.map((c) => ({
          label: c.label,
          amount: c.value.toString(10),
        })),
        provenance: {
          sourceTools: tools,
          totalReconciledCount: components.length,
          ...(cc.costCompleteness === "ESTIMATED" ? { isEstimated: true } : {}),
        },
        accessibleSummary: `Komposisi beban per unit ${cc.productName} terdiri dari ${components.length} komponen biaya yang tercatat.`,
      });
    }

    const insights: AgentInsightItem[] = [];
    if (components.length > 0) {
      const sorted = [...components].sort((a, b) =>
        a.value > b.value ? -1 : a.value < b.value ? 1 : 0,
      );
      const biggest = sorted[0]!;
      insights.push({
        id: "top-cost-driver",
        label: "Komponen beban terbesar",
        detail: `${biggest.label} sebesar ${formatIdrDisplay(biggest.value)} per unit menjadi pendorong biaya utama.`,
        tone: "warn",
      });
    }
    if (primaryMargin && primaryMargin.feeRate) {
      const feeRateParsed = parseDecimalRate(primaryMargin.feeRate, "fee");
      registry.addDecimalRatePercent(feeRateParsed);
      insights.push({
        id: "store-fee-driver",
        label: "Potongan toko aktif",
        detail: `${primaryMargin.connectionDisplayName} menerapkan potongan ${formatPercentDisplay(feeRateParsed)} dari harga jual.`,
        tone: "info",
      });
    }
    if (cc.missingRequiredFields.length > 0) {
      insights.push({
        id: "missing-cost-driver",
        label: "Komponen wajib belum diisi",
        detail: `Field biaya wajib belum tersedia: ${cc.missingRequiredFields.join(", ")}.`,
        tone: "danger",
      });
    }
    if (insights.length > 0) {
      blocks.push({
        type: "INSIGHT_LIST",
        title: "Temuan Penyebab Margin",
        items: insights,
      });
    }
  }

  const warnings = collectDataQualityWarnings(dataset, registry);
  if (warnings.length > 0) {
    blocks.push({
      type: "WARNING",
      tone: "warn",
      title: "Catatan Kelengkapan Data",
      items: warnings,
    });
  }

  return blocks;
}

function composeStoreComparisonBlocks(
  dataset: ToolDatasetSnapshot,
  marginRows: readonly NormalizedMarginRow[],
  registry: TrustedNumberRegistry,
): AgentResponseBlock[] {
  const blocks: AgentResponseBlock[] = [];
  const tools = sourceToolsUsed(dataset, "get_products");

  interface StoreBucket {
    readonly connectionId: string;
    readonly name: string;
    readonly provider: string;
    feeRate: DecimalRate | null;
    totalListings: number;
    incompleteCount: number;
    evaluatedMargins: DecimalRate[];
    thinCount: number;
    healthyCount: number;
  }

  const buckets = new Map<string, StoreBucket>();
  const ensureBucket = (
    connectionId: string,
    name: string,
    provider: string,
    feeRateStr: string | null,
  ): StoreBucket => {
    let b = buckets.get(connectionId);
    if (!b) {
      let fee: DecimalRate | null = null;
      if (feeRateStr) {
        try {
          fee = parseDecimalRate(feeRateStr, "fee");
          registry.addDecimalRatePercent(fee);
        } catch {
          fee = null;
        }
      }
      b = {
        connectionId,
        name,
        provider,
        feeRate: fee,
        totalListings: 0,
        incompleteCount: 0,
        evaluatedMargins: [],
        thinCount: 0,
        healthyCount: 0,
      };
      buckets.set(connectionId, b);
    }
    return b;
  };

  for (const pl of dataset.productListings) {
    const b = ensureBucket(pl.connectionId, pl.connectionDisplayName, pl.provider, pl.feeRate);
    b.totalListings += 1;
    if (pl.costCompleteness === "INCOMPLETE" || pl.currentMargin === null) {
      b.incompleteCount += 1;
    }
  }

  for (const mr of marginRows) {
    const b = ensureBucket(mr.connectionId, mr.connectionDisplayName, mr.provider, mr.feeRate);
    if (dataset.productListings.length === 0) {
      b.totalListings += 1;
    }
    b.evaluatedMargins.push(mr.marginRate);
    if (mr.marginRate.scaled < HEALTHY_MARGIN_SCALED) {
      b.thinCount += 1;
    } else {
      b.healthyCount += 1;
    }
  }

  const storeList = [...buckets.values()];
  if (storeList.length === 0) {
    return blocks;
  }

  const metrics: AgentMetricItem[] = [];
  const tableRows: Array<Record<string, string | number | boolean | null>> = [];
  const chartData: Array<Record<string, string | number | null>> = [];

  for (const store of storeList) {
    registry.addInteger(store.totalListings);
    registry.addInteger(store.evaluatedMargins.length);
    registry.addInteger(store.thinCount);
    registry.addInteger(store.healthyCount);
    registry.addInteger(store.incompleteCount);

    let minRate: DecimalRate | null = null;
    let maxRate: DecimalRate | null = null;
    let avgRate: DecimalRate | null = null;
    if (store.evaluatedMargins.length > 0) {
      const sorted = [...store.evaluatedMargins].sort((a, b) =>
        a.scaled < b.scaled ? -1 : a.scaled > b.scaled ? 1 : 0,
      );
      minRate = sorted[0]!;
      maxRate = sorted[sorted.length - 1]!;
      const sumScaled = sorted.reduce((acc, r) => acc + r.scaled, 0n);
      const avgScaled = sumScaled / BigInt(sorted.length);
      avgRate = { scaled: avgScaled, scale: DECIMAL_RATE_SCALE };
      registry.addDecimalRatePercent(minRate);
      registry.addDecimalRatePercent(maxRate);
      registry.addDecimalRatePercent(avgRate);
    }

    metrics.push({
      id: `store-${store.connectionId}`,
      label: store.name,
      value: avgRate ? formatRateToChartPercentString(avgRate) : null,
      formattedValue: avgRate ? `Rata-rata ${formatPercentDisplay(avgRate)}` : "Belum tersedia",
      unit: "PERCENT",
      ...(store.feeRate ? { delta: `Potongan ${formatPercentDisplay(store.feeRate)}` } : {}),
      tone: avgRate ? marginTone(avgRate) : "warn",
      missing: avgRate === null,
      sourceRef: `${store.totalListings} listing`,
    });

    tableRows.push({
      store: store.name,
      feeRate: store.feeRate ? formatRateToChartPercentString(store.feeRate) : null,
      totalListings: store.totalListings,
      minMargin: minRate ? formatRateToChartPercentString(minRate) : null,
      avgMargin: avgRate ? formatRateToChartPercentString(avgRate) : null,
      maxMargin: maxRate ? formatRateToChartPercentString(maxRate) : null,
      thinCount: store.thinCount,
    });

    if (minRate && avgRate && maxRate) {
      chartData.push({
        label: store.name,
        minMarginPct: formatRateToChartPercentString(minRate),
        avgMarginPct: formatRateToChartPercentString(avgRate),
        maxMarginPct: formatRateToChartPercentString(maxRate),
      });
    }
  }

  blocks.push({
    type: "METRIC_GRID",
    title: "Ringkasan Perbandingan Toko",
    items: metrics.slice(0, 6),
  });

  if (chartData.length >= 2) {
    registry.addInteger(chartData.length);
    blocks.push({
      type: "CHART",
      chartType: "MULTI_SERIES",
      title: "Perbandingan Margin Kontribusi Antar Toko",
      description:
        "Membandingkan margin terendah, rata-rata sederhana listing terevaluasi, dan margin tertinggi di tiap toko.",
      xKey: "label",
      xLabel: "Toko",
      yLabel: "Margin Kontribusi (%)",
      valueFormat: "PERCENT",
      unit: "%",
      series: [
        { key: "minMarginPct", label: "Margin terendah", format: "PERCENT", tone: "thin" },
        { key: "avgMarginPct", label: "Rata-rata listing", format: "PERCENT", tone: "step2" },
        { key: "maxMarginPct", label: "Margin tertinggi", format: "PERCENT", tone: "good" },
      ],
      data: chartData,
      provenance: {
        sourceTools: tools,
        totalReconciledCount: chartData.length,
      },
      accessibleSummary: `Grafik perbandingan menampilkan margin terendah, rata-rata, dan tertinggi untuk ${chartData.length} toko.`,
    });
  }

  blocks.push({
    type: "DATA_TABLE",
    title: "Detail Perbandingan Toko",
    columns: [
      { key: "store", label: "Toko", type: "TEXT", align: "left" },
      { key: "feeRate", label: "Potongan", type: "PERCENT", align: "right" },
      { key: "totalListings", label: "Listing", type: "COUNT", align: "right" },
      { key: "minMargin", label: "Terendah", type: "PERCENT", align: "right" },
      { key: "avgMargin", label: "Rata-rata", type: "PERCENT", align: "right" },
      { key: "maxMargin", label: "Tertinggi", type: "PERCENT", align: "right" },
      { key: "thinCount", label: "Margin <15%", type: "COUNT", align: "right" },
    ],
    rows: tableRows,
    provenance: {
      sourceTools: tools,
      totalRowCount: tableRows.length,
    },
  });

  const warnings = collectDataQualityWarnings(dataset, registry);
  if (warnings.length > 0) {
    blocks.push({
      type: "WARNING",
      tone: "warn",
      title: "Catatan Data Perbandingan",
      items: warnings,
    });
  }

  return blocks;
}

function parseSalesUnitsMilli(raw: string | null): bigint | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(",", ".");
  const match = /^(\d+)(?:\.(\d{1,3}))?$/.exec(trimmed);
  if (!match?.[1]) return null;
  const whole = BigInt(match[1]);
  const frac = (match[2] ?? "").padEnd(3, "0");
  return whole * 1_000n + BigInt(frac);
}

function formatMilliUnitsToDecimalString(milli: bigint): string {
  const whole = milli / 1_000n;
  const frac = milli % 1_000n;
  if (frac === 0n) {
    return whole.toString(10);
  }
  return `${whole.toString(10)}.${frac.toString(10).padStart(3, "0").replace(/0+$/, "")}`;
}

function composeSalesBlocks(
  dataset: ToolDatasetSnapshot,
  wantsTrend: boolean,
  registry: TrustedNumberRegistry,
): AgentResponseBlock[] {
  const blocks: AgentResponseBlock[] = [];
  const latest = dataset.salesSummaries[dataset.salesSummaries.length - 1];
  if (!latest) {
    return blocks;
  }

  const tools = sourceToolsUsed(dataset, "get_sales_summary");
  const availableItems = latest.items.filter((i) => i.unitsSold !== null);
  const missingItems = latest.items.filter((i) => i.unitsSold === null);

  registry.addInteger(latest.items.length);
  registry.addInteger(availableItems.length);
  registry.addInteger(missingItems.length);

  // Strict time-series check (`§E` / Finding #5):
  // Only build a LINE trend chart when comparable non-overlapping periods of the SAME `periodType`
  // cover the SAME listing(s) across >= 2 chronological periods (never mixing 7d/30d or disjoint listings).
  const byPeriodType = new Map<
    string,
    Map<
      string,
      {
        readonly periodStart: string;
        readonly periodEnd: string;
        readonly byListing: Map<string, bigint>;
      }
    >
  >();
  for (const summary of dataset.salesSummaries) {
    for (const item of summary.items) {
      const scaled = parseSalesUnitsMilli(item.unitsSold);
      if (scaled === null || !item.periodStart || !item.periodEnd || !item.periodType) continue;
      const typeMap = byPeriodType.get(item.periodType) ?? new Map();
      const key = `${item.periodStart}..${item.periodEnd}`;
      const bucket = typeMap.get(key) ?? {
        periodStart: item.periodStart,
        periodEnd: item.periodEnd,
        byListing: new Map<string, bigint>(),
      };
      bucket.byListing.set(item.listingId, scaled);
      typeMap.set(key, bucket);
      byPeriodType.set(item.periodType, typeMap);
    }
  }

  let verifiedTrendPeriods: Array<{ readonly label: string; readonly totalUnitsStr: string }> = [];
  for (const typeMap of byPeriodType.values()) {
    const sortedBuckets = [...typeMap.values()].sort((a, b) =>
      a.periodStart.localeCompare(b.periodStart),
    );
    if (sortedBuckets.length < 2) continue;

    // Require non-overlapping chronological periods AND at least one common listing across all periods
    let nonOverlapping = true;
    for (let i = 1; i < sortedBuckets.length; i += 1) {
      if (sortedBuckets[i]!.periodStart <= sortedBuckets[i - 1]!.periodEnd) {
        nonOverlapping = false;
        break;
      }
    }
    if (!nonOverlapping) continue;

    const commonListings = [...sortedBuckets[0]!.byListing.keys()].filter((lid) =>
      sortedBuckets.every((b) => b.byListing.has(lid)),
    );
    if (commonListings.length === 0) continue;

    verifiedTrendPeriods = sortedBuckets.map((b) => {
      const totalMilli = commonListings.reduce(
        (acc, lid) => acc + (b.byListing.get(lid) ?? 0n),
        0n,
      );
      const totalStr = formatMilliUnitsToDecimalString(totalMilli);
      registry.addDecimalString(totalStr);
      return { label: b.periodStart, totalUnitsStr: totalStr };
    });
    break;
  }

  const hasRealTimeSeries = verifiedTrendPeriods.length >= 2;

  const metrics: AgentMetricItem[] = [
    {
      id: "sales-period",
      label: "Periode snapshot",
      value: latest.period === "7d" ? "7" : "30",
      formattedValue: latest.period === "7d" ? "7 hari terakhir" : "30 hari terakhir",
      unit: "COUNT",
      sourceRef: "get_sales_summary",
    },
    {
      id: "sales-coverage",
      label: "Cakupan data penjualan",
      value: null,
      formattedValue: latest.coverageStatus,
      unit: "TEXT",
      tone: latest.coverageStatus === "COMPLETE" ? "good" : "warn",
      sourceRef: "get_sales_summary",
    },
    {
      id: "sales-available",
      label: "Listing dengan data unit",
      value: String(availableItems.length),
      formattedValue: `${availableItems.length} listing`,
      unit: "COUNT",
      sourceRef: "get_sales_summary",
    },
  ];

  blocks.push({
    type: "METRIC_GRID",
    title: "Ringkasan Penjualan",
    items: metrics,
  });

  if (hasRealTimeSeries) {
    registry.addInteger(verifiedTrendPeriods.length);
    blocks.push({
      type: "CHART",
      chartType: "LINE",
      title: "Perkembangan Total Unit Terjual",
      description:
        "Tren unit terjual berdasarkan periode historis non-tumpang-tindih untuk listing yang sebanding.",
      xKey: "period",
      xLabel: "Periode",
      yLabel: "Unit Terjual",
      valueFormat: "COUNT",
      unit: "unit",
      series: [{ key: "totalUnits", label: "Unit terjual", format: "COUNT", tone: "good" }],
      data: verifiedTrendPeriods.map((p) => ({
        period: p.label,
        totalUnits: p.totalUnitsStr,
      })),
      provenance: {
        sourceTools: tools,
        totalReconciledCount: verifiedTrendPeriods.length,
        isEstimated: latest.items.some((i) => i.isEstimated),
      },
      accessibleSummary: `Grafik garis menampilkan perkembangan unit terjual pada ${verifiedTrendPeriods.length} periode terverifikasi.`,
    });
  } else {
    const trendWarnings: string[] = [];
    if (wantsTrend) {
      trendWarnings.push(
        `Data historis multi-periode yang sebanding belum tersedia pada tool snapshot penjualan (saat ini hanya tersedia ringkasan periode ${latest.period}). Grafik tren bulanan tidak dibuat agar tidak mengarang data historis.`,
      );
    }
    if (missingItems.length > 0) {
      trendWarnings.push(
        `${missingItems.length} listing belum memiliki data penjualan (ditampilkan sebagai belum tersedia, bukan nol unit).`,
      );
    }
    if (latest.truncated) {
      trendWarnings.push("Daftar penjualan dipotong pada batas maksimum tampilan.");
    }
    if (trendWarnings.length > 0) {
      blocks.push({
        type: "WARNING",
        tone: "warn",
        title: "Keterbatasan Data Penjualan",
        items: trendWarnings,
      });
    }

    if (availableItems.length > 0) {
      const topSales = [...availableItems]
        .sort((a, b) => {
          const av = parseSalesUnitsMilli(a.unitsSold) ?? 0n;
          const bv = parseSalesUnitsMilli(b.unitsSold) ?? 0n;
          return bv > av ? 1 : bv < av ? -1 : 0;
        })
        .slice(0, 12);
      const salesProdCounts = new Map<string, number>();
      for (const it of topSales) {
        salesProdCounts.set(it.productName, (salesProdCounts.get(it.productName) ?? 0) + 1);
      }
      registry.addInteger(topSales.length);
      blocks.push({
        type: "CHART",
        chartType: "BAR",
        title: `Unit Terjual per Listing (${latest.period})`,
        description: "Distribusi unit terjual pada periode snapshot yang benar-benar tercatat.",
        xKey: "label",
        xLabel: "Produk",
        yLabel: "Unit Terjual",
        valueFormat: "COUNT",
        unit: "unit",
        periodLabel: latest.period,
        series: [{ key: "units", label: "Unit terjual", format: "COUNT", tone: "step2" }],
        data: topSales.map((it) => ({
          label: shortAxisLabel(
            it.productName,
            it.connectionDisplayName,
            (salesProdCounts.get(it.productName) ?? 0) > 1,
          ),
          fullLabel: displayLabelWithStore(
            it.productName,
            it.variantLabel,
            it.connectionDisplayName,
          ),
          units: it.unitsSold,
        })),
        provenance: {
          sourceTools: tools,
          totalReconciledCount: topSales.length,
          isEstimated: topSales.some((i) => i.isEstimated),
          isStale: topSales.some((i) => i.freshness !== "FRESH"),
        },
        accessibleSummary: `Grafik batang menampilkan unit terjual untuk ${topSales.length} listing pada periode ${latest.period}.`,
      });
    }
  }

  if (latest.items.length > 0) {
    blocks.push({
      type: "DATA_TABLE",
      title: `Rincian Penjualan (${latest.period})`,
      columns: [
        { key: "product", label: "Produk", type: "TEXT", align: "left" },
        { key: "store", label: "Toko", type: "TEXT", align: "left" },
        { key: "unitsSold", label: "Unit Terjual", type: "COUNT", align: "right" },
        { key: "freshness", label: "Kesegaran Data", type: "STATUS", align: "left" },
      ],
      rows: latest.items.slice(0, 30).map((it) => ({
        product: it.variantLabel ? `${it.productName} (${it.variantLabel})` : it.productName,
        store: it.connectionDisplayName,
        unitsSold: it.unitsSold, // null stays null -> rendered as "Belum tersedia"
        freshness: it.isEstimated ? `${it.freshness} (Perkiraan)` : it.freshness,
      })),
      provenance: {
        sourceTools: tools,
        totalRowCount: latest.items.length,
        truncated: latest.truncated,
      },
      initialVisibleRows: 10,
    });
  }

  return blocks;
}

function composeIncompleteCostBlocks(
  dataset: ToolDatasetSnapshot,
  registry: TrustedNumberRegistry,
): AgentResponseBlock[] {
  const blocks: AgentResponseBlock[] = [];
  const tools = sourceToolsUsed(dataset, "get_products");
  const incompleteProducts = dataset.products.filter((p) => p.costCompleteness === "INCOMPLETE");
  const incompleteListings = dataset.productListings.filter(
    (l) => l.costCompleteness === "INCOMPLETE",
  );

  registry.addInteger(incompleteProducts.length);
  registry.addInteger(dataset.products.length);

  blocks.push({
    type: "METRIC_GRID",
    title: "Status Kelengkapan Modal",
    items: [
      {
        id: "inc-count",
        label: "Produk modal belum lengkap",
        value: String(incompleteProducts.length),
        formattedValue: `${incompleteProducts.length} produk`,
        unit: "COUNT",
        tone: incompleteProducts.length > 0 ? "danger" : "good",
        sourceRef: "get_products",
      },
      {
        id: "inc-total",
        label: "Total produk diperiksa",
        value: String(dataset.products.length),
        formattedValue: `${dataset.products.length} produk`,
        unit: "COUNT",
        sourceRef: "get_products",
      },
    ],
  });

  if (incompleteProducts.length > 0) {
    const rows = incompleteProducts.slice(0, 30).map((p) => {
      const sampleListing = incompleteListings.find((l) => l.productId === p.productId);
      return {
        product: p.name,
        sku: p.sku ?? "-",
        price: sampleListing?.price ?? null,
        status: "INCOMPLETE",
        reason: "HPP (COGS) belum diisi sehingga margin tidak dapat dihitung",
      };
    });

    blocks.push({
      type: "DATA_TABLE",
      title: "Produk dengan Modal Belum Lengkap",
      columns: [
        { key: "product", label: "Produk", type: "TEXT", align: "left" },
        { key: "sku", label: "SKU", type: "TEXT", align: "left" },
        { key: "price", label: "Harga Jual", type: "IDR", align: "right" },
        { key: "status", label: "Status Modal", type: "STATUS", align: "left" },
        { key: "reason", label: "Alasan Dilewati", type: "TEXT", align: "left" },
      ],
      rows,
      provenance: {
        sourceTools: tools,
        totalRowCount: incompleteProducts.length,
        truncated: dataset.productsHasMore,
      },
    });
  }

  blocks.push({
    type: "WARNING",
    tone: "warn",
    title: "Biaya Kosong Tidak Pernah Dihitung Nol",
    items: [
      "Produk dengan modal belum lengkap sengaja dilewati dari analisis margin dan rekomendasi harga.",
      "Lengkapi HPP dan komponen biaya lainnya di halaman Produk agar CariLaba dapat menghitung margin secara akurat.",
    ],
  });

  return blocks;
}

function composeRankingOrLowMarginBlocks(
  userMessage: string,
  intent: "ranking" | "low_margin",
  dataset: ToolDatasetSnapshot,
  marginRows: readonly NormalizedMarginRow[],
  registry: TrustedNumberRegistry,
): AgentResponseBlock[] {
  const blocks: AgentResponseBlock[] = [];
  const tools = sourceToolsUsed(dataset, "get_products");
  const lowerMsg = userMessage.toLowerCase();
  const wantsHighestFirst =
    intent === "ranking" &&
    /(?:paling\s+(?:menguntungkan|untung|tinggi)|tertinggi|terbaik)/.test(lowerMsg) &&
    !/(?:paling\s+(?:rendah|tipis|kecil)|terendah)/.test(lowerMsg);

  // When low_margin filter was explicitly applied, filter accumulated rows so earlier unfiltered
  // get_products calls never pollute the filtered margin list (Finding #9).
  let candidateRows = marginRows;
  if (intent === "low_margin" && dataset.marginFilterApplied) {
    try {
      const thresholdRate = parseUnitIntervalDecimalRate(
        dataset.marginFilterApplied,
        "marginFilter",
      );
      candidateRows = marginRows.filter((r) => r.marginRate.scaled <= thresholdRate.scaled);
    } catch {
      // Keep original rows if threshold unparseable
    }
  }

  const sorted = [...candidateRows].sort((a, b) => {
    const diff = a.marginRate.scaled - b.marginRate.scaled;
    const cmp = diff < 0n ? -1 : diff > 0n ? 1 : 0;
    return wantsHighestFirst ? -cmp : cmp;
  });

  // PART H Fix: Compute highest/lowest KPI strictly from `candidateRows` (the active filtered subset),
  // never from unfiltered `marginRows`, so a "< 15%" query reports highest/lowest within that subset.
  registry.addInteger(sorted.length);
  const highest = [...candidateRows].sort((a, b) =>
    a.marginRate.scaled > b.marginRate.scaled
      ? -1
      : a.marginRate.scaled < b.marginRate.scaled
        ? 1
        : 0,
  )[0];
  const lowest = [...candidateRows].sort((a, b) =>
    a.marginRate.scaled < b.marginRate.scaled
      ? -1
      : a.marginRate.scaled > b.marginRate.scaled
        ? 1
        : 0,
  )[0];

  const metrics: AgentMetricItem[] = [
    {
      id: "rank-evaluated",
      label: intent === "low_margin" ? "Listing memenuhi kondisi" : "Listing dievaluasi",
      value: String(sorted.length),
      formattedValue: `${sorted.length} listing`,
      unit: "COUNT",
      sourceRef: tools[0] ?? "get_products",
    },
  ];
  if (highest) {
    metrics.push({
      id: "rank-highest",
      label: "Margin tertinggi",
      value: highest.marginPercentNumeric,
      formattedValue: highest.marginFormatted,
      unit: "PERCENT",
      delta: highest.productName,
      tone: marginTone(highest.marginRate),
      estimated: highest.isEstimated,
      sourceRef: highest.connectionDisplayName,
    });
  }
  if (lowest && lowest.listingId !== highest?.listingId) {
    metrics.push({
      id: "rank-lowest",
      label: "Margin terendah",
      value: lowest.marginPercentNumeric,
      formattedValue: lowest.marginFormatted,
      unit: "PERCENT",
      delta: lowest.productName,
      tone: marginTone(lowest.marginRate),
      estimated: lowest.isEstimated,
      sourceRef: lowest.connectionDisplayName,
    });
  }

  blocks.push({
    type: "METRIC_GRID",
    items: metrics,
  });

  const chart = buildMarginHorizontalBarChart(
    sorted,
    {
      title:
        intent === "low_margin"
          ? "Distribusi Margin Produk yang Memenuhi Kriteria"
          : wantsHighestFirst
            ? "Peringkat Margin Kontribusi Tertinggi"
            : "Peringkat Margin Kontribusi Terendah",
      description:
        "Diurutkan berdasarkan margin kontribusi hasil perhitungan deterministik backend.",
      sourceTools: tools,
      sortDirection: wantsHighestFirst ? "desc" : "asc",
    },
    registry,
  );
  if (chart) {
    blocks.push(chart);
  }

  if (intent === "ranking" && sorted.length > 0) {
    const rankedItems: AgentRankedListItem[] = sorted.slice(0, 15).map((r, idx) => ({
      rank: idx + 1,
      id: r.listingId,
      label: r.variantLabel ? `${r.productName} (${r.variantLabel})` : r.productName,
      sublabel: `${r.connectionDisplayName} · ${formatIdrDisplay(parseIdrString(r.sellingPrice, "price"))}`,
      formattedValue: r.marginFormatted,
      numericValue: r.marginPercentNumeric,
      valueFormat: "PERCENT",
      tone: marginTone(r.marginRate),
      estimated: r.isEstimated,
    }));
    blocks.push({
      type: "RANKED_LIST",
      title: wantsHighestFirst
        ? "Urutan Produk dari Margin Tertinggi"
        : "Urutan Produk dari Margin Terendah",
      metricLabel: "Margin Kontribusi",
      items: rankedItems,
    });
  }

  if (sorted.length > 0) {
    blocks.push({
      type: "DATA_TABLE",
      title:
        intent === "low_margin"
          ? "Daftar Lengkap Produk Sesuai Kriteria Margin"
          : "Detail Margin Seluruh Listing",
      columns: [
        { key: "product", label: "Produk", type: "TEXT", align: "left" },
        { key: "store", label: "Toko", type: "TEXT", align: "left" },
        { key: "price", label: "Harga Jual", type: "IDR", align: "right" },
        { key: "contribution", label: "Untung / Unit", type: "IDR", align: "right" },
        { key: "margin", label: "Margin", type: "PERCENT", align: "right" },
        { key: "costStatus", label: "Modal", type: "STATUS", align: "left" },
      ],
      rows: sorted.slice(0, 40).map((r) => ({
        product: r.variantLabel ? `${r.productName} (${r.variantLabel})` : r.productName,
        store: r.connectionDisplayName,
        price: r.sellingPrice,
        contribution: r.contribution,
        margin: r.marginPercentNumeric,
        costStatus: r.isEstimated ? "ESTIMATED" : r.costCompleteness,
      })),
      provenance: {
        sourceTools: tools,
        totalRowCount: sorted.length,
        truncated: dataset.productsHasMore,
      },
      initialVisibleRows: 12,
    });
  }

  const warnings = collectDataQualityWarnings(dataset, registry);
  if (warnings.length > 0) {
    blocks.push({
      type: "WARNING",
      tone: "warn",
      title: "Catatan Kualitas & Cakupan Data",
      items: warnings,
    });
  }

  return blocks;
}

function composeOverviewPriorityBlocks(
  dataset: ToolDatasetSnapshot,
  marginRows: readonly NormalizedMarginRow[],
  registry: TrustedNumberRegistry,
): AgentResponseBlock[] {
  const blocks: AgentResponseBlock[] = [];
  const tools = sourceToolsUsed(dataset, "get_products");

  // Mutually exclusive partitioning per unique listingId (Finding #7):
  // prevents double-counting or misclassifying missing-price/fee listings as "Modal belum lengkap".
  const evaluatedIds = new Set(marginRows.map((r) => r.listingId));
  const lossCount = marginRows.filter((r) => r.marginRate.scaled < 0n).length;
  const thinCount = marginRows.filter(
    (r) => r.marginRate.scaled >= 0n && r.marginRate.scaled < HEALTHY_MARGIN_SCALED,
  ).length;
  const healthyCount = marginRows.filter(
    (r) => r.marginRate.scaled >= HEALTHY_MARGIN_SCALED,
  ).length;

  const unevaluatedListings = dataset.productListings.filter((l) => !evaluatedIds.has(l.listingId));
  const incompleteCostListingCount = unevaluatedListings.filter(
    (l) => l.costCompleteness === "INCOMPLETE",
  ).length;
  const otherUnavailableListingCount = unevaluatedListings.length - incompleteCostListingCount;

  const totalProducts =
    dataset.products.length > 0
      ? dataset.products.length
      : new Set(marginRows.map((r) => r.productId)).size;
  const totalListings =
    lossCount +
    thinCount +
    healthyCount +
    incompleteCostListingCount +
    otherUnavailableListingCount;

  registry.addInteger(totalProducts);
  registry.addInteger(totalListings);
  registry.addInteger(lossCount);
  registry.addInteger(thinCount);
  registry.addInteger(healthyCount);
  registry.addInteger(incompleteCostListingCount);
  registry.addInteger(otherUnavailableListingCount);
  registry.addInteger(lossCount + thinCount);

  blocks.push({
    type: "METRIC_GRID",
    title: "Kondisi Kesehatan Profitabilitas",
    items: [
      {
        id: "ov-products",
        label: "Produk aktif",
        value: String(totalProducts),
        formattedValue: `${totalProducts} produk`,
        unit: "COUNT",
        sourceRef: "get_products",
      },
      {
        id: "ov-healthy",
        label: "Margin sehat",
        value: String(healthyCount),
        formattedValue: `${healthyCount} listing`,
        unit: "COUNT",
        tone: "good",
        sourceRef: "calculate_margins",
      },
      {
        id: "ov-thin",
        label: "Margin tipis / rugi",
        value: String(lossCount + thinCount),
        formattedValue: `${lossCount + thinCount} listing`,
        unit: "COUNT",
        tone: lossCount > 0 ? "danger" : thinCount > 0 ? "thin" : "good",
        sourceRef: "calculate_margins",
      },
      {
        id: "ov-incomplete",
        label: "Modal belum lengkap",
        value: String(incompleteCostListingCount),
        formattedValue: `${incompleteCostListingCount} listing`,
        unit: "COUNT",
        tone: incompleteCostListingCount > 0 ? "warn" : "default",
        sourceRef: "get_products",
      },
    ],
  });

  // Donut distribution chart reconciling 100% with mutually exclusive totalListings
  const distBuckets: Array<{ readonly label: string; readonly count: number }> = [];
  if (healthyCount > 0) distBuckets.push({ label: "Margin sehat", count: healthyCount });
  if (thinCount > 0) distBuckets.push({ label: "Margin tipis", count: thinCount });
  if (lossCount > 0) distBuckets.push({ label: "Rugi", count: lossCount });
  if (incompleteCostListingCount > 0) {
    distBuckets.push({ label: "Modal belum lengkap", count: incompleteCostListingCount });
  }
  if (otherUnavailableListingCount > 0) {
    distBuckets.push({
      label: "Harga atau potongan belum tersedia",
      count: otherUnavailableListingCount,
    });
  }

  if (distBuckets.length >= 2) {
    const reconciledTotal = distBuckets.reduce((acc, b) => acc + b.count, 0);
    registry.addInteger(reconciledTotal);
    blocks.push({
      type: "CHART",
      chartType: "DONUT",
      title: "Distribusi Kesehatan Margin Listing",
      description: `Sebaran ${reconciledTotal} listing aktif berdasarkan kategori margin kontribusi dan kelengkapan modal.`,
      xKey: "label",
      valueFormat: "COUNT",
      unit: "listing",
      series: [{ key: "count", label: "Jumlah listing", format: "COUNT", tone: "good" }],
      data: distBuckets.map((b) => ({ label: b.label, count: b.count })),
      provenance: {
        sourceTools: tools,
        totalReconciledCount: reconciledTotal,
      },
      accessibleSummary: `Distribusi kesehatan margin untuk ${reconciledTotal} listing: ${distBuckets.map((b) => `${b.label} ${b.count}`).join(", ")}.`,
    });
  }

  // Horizontal bar of lowest-margin listings
  const barChart = buildMarginHorizontalBarChart(
    marginRows,
    {
      title: "Perbandingan Margin Kontribusi per Produk",
      description: "Diurutkan dari margin terendah agar prioritas perbaikan langsung terlihat.",
      sourceTools: tools,
      sortDirection: "asc",
      maxItems: 10,
    },
    registry,
  );
  if (barChart) {
    blocks.push(barChart);
  }

  // Insights & prioritized actions
  const insights: AgentInsightItem[] = [];
  const priorities: AgentRecommendationItem[] = [];
  const sortedAsc = [...marginRows].sort((a, b) =>
    a.marginRate.scaled < b.marginRate.scaled
      ? -1
      : a.marginRate.scaled > b.marginRate.scaled
        ? 1
        : 0,
  );
  if (lossCount > 0) {
    insights.push({
      id: "ins-loss",
      label: "Ada listing merugi",
      detail: `${lossCount} listing memiliki margin kontribusi negatif dan membutuhkan evaluasi harga atau biaya segera.`,
      tone: "danger",
    });
  }
  if (sortedAsc[0]) {
    const worst = sortedAsc[0];
    insights.push({
      id: "ins-worst",
      label: "Margin terendah saat ini",
      detail: `${worst.productName} di ${worst.connectionDisplayName} mencatat margin ${worst.marginFormatted}.`,
      tone: marginTone(worst.marginRate) === "good" ? "good" : "warn",
    });
    if (worst.marginRate.scaled < HEALTHY_MARGIN_SCALED) {
      priorities.push({
        id: `prio-${worst.listingId}`,
        listingId: worst.listingId,
        label: `Evaluasi harga ${worst.productName}`,
        sublabel: worst.connectionDisplayName,
        currentPrice: formatIdrDisplay(parseIdrString(worst.sellingPrice, "price")),
        currentMargin: worst.marginFormatted,
        reason: "Margin kontribusi berada di bawah ambang sehat sehingga berisiko menggerus laba.",
        estimated: worst.isEstimated,
        status: "ACTION_REQUIRED",
      });
    }
  }
  if (incompleteCostListingCount > 0) {
    insights.push({
      id: "ins-incomplete",
      label: "Modal belum lengkap",
      detail: `${incompleteCostListingCount} listing belum dapat dihitung marginnya karena komponen modal wajib belum diisi.`,
      tone: "warn",
    });
    priorities.push({
      id: "prio-complete-costs",
      label: "Lengkapi modal produk yang masih kosong",
      reason: `${incompleteCostListingCount} listing belum bisa dianalisis profitabilitasnya sebelum HPP/modal diisi di halaman Produk.`,
      status: "ACTION_REQUIRED",
    });
  }

  if (insights.length > 0) {
    blocks.push({
      type: "INSIGHT_LIST",
      title: "Temuan Utama Bisnis",
      items: insights,
    });
  }

  if (priorities.length > 0) {
    blocks.push({
      type: "RECOMMENDATION",
      title: "Prioritas Perbaikan yang Disarankan",
      summary: "Urutan tindakan berdasarkan risiko margin terendah dan kelengkapan data modal.",
      isSimulation: false,
      items: priorities,
      disclaimer:
        "Prioritas disusun dari data margin kontribusi dan kelengkapan modal aktual. Tidak ada harga yang diubah tanpa persetujuan Anda.",
    });
  }

  const warnings = collectDataQualityWarnings(dataset, registry);
  if (warnings.length > 0) {
    blocks.push({
      type: "WARNING",
      tone: "warn",
      title: "Catatan Data",
      items: warnings,
    });
  }

  return blocks;
}

function composeCatalogListBlocks(
  dataset: ToolDatasetSnapshot,
  marginRows: readonly NormalizedMarginRow[],
  registry: TrustedNumberRegistry,
): AgentResponseBlock[] {
  const blocks: AgentResponseBlock[] = [];
  const tools = sourceToolsUsed(dataset, "get_products");

  const totalProducts = dataset.products.length;
  const totalListings = dataset.productListings.length;
  const incompleteProducts = dataset.products.filter(
    (p) => p.costCompleteness === "INCOMPLETE",
  ).length;
  const completeProducts = totalProducts - incompleteProducts;

  registry.addInteger(totalProducts);
  registry.addInteger(totalListings);
  registry.addInteger(completeProducts);
  registry.addInteger(incompleteProducts);

  if (totalProducts > 0) {
    blocks.push({
      type: "METRIC_GRID",
      title: "Ringkasan Katalog Aktif",
      items: [
        {
          id: "cat-products",
          label: "Produk aktif",
          value: String(totalProducts),
          formattedValue: `${totalProducts} produk`,
          unit: "COUNT",
          sourceRef: "get_products",
        },
        {
          id: "cat-listings",
          label: "Listing marketplace",
          value: String(totalListings),
          formattedValue: `${totalListings} listing`,
          unit: "COUNT",
          sourceRef: "get_products",
        },
        {
          id: "cat-complete",
          label: "Modal terisi",
          value: String(completeProducts),
          formattedValue: `${completeProducts} produk`,
          unit: "COUNT",
          tone: "good",
          sourceRef: "get_products",
        },
        {
          id: "cat-incomplete",
          label: "Modal belum lengkap",
          value: String(incompleteProducts),
          formattedValue: `${incompleteProducts} produk`,
          unit: "COUNT",
          tone: incompleteProducts > 0 ? "warn" : "default",
          sourceRef: "get_products",
        },
      ],
    });
  } else if (marginRows.length > 0) {
    // Follow-up calculate_margins-only turn: derive KPIs strictly from marginRows (Finding #7).
    const uniqueProductsCount = new Set(marginRows.map((r) => r.productId)).size;
    const estimatedCount = marginRows.filter((r) => r.isEstimated).length;
    registry.addInteger(marginRows.length);
    registry.addInteger(uniqueProductsCount);
    registry.addInteger(estimatedCount);
    blocks.push({
      type: "METRIC_GRID",
      title: "Ringkasan Hasil Perhitungan Margin",
      items: [
        {
          id: "eval-listings",
          label: "Listing dievaluasi",
          value: String(marginRows.length),
          formattedValue: `${marginRows.length} listing`,
          unit: "COUNT",
          sourceRef: "calculate_margins",
        },
        {
          id: "eval-products",
          label: "Produk tercakup",
          value: String(uniqueProductsCount),
          formattedValue: `${uniqueProductsCount} produk`,
          unit: "COUNT",
          sourceRef: "calculate_margins",
        },
        ...(estimatedCount > 0
          ? [
              {
                id: "eval-estimated",
                label: "Menggunakan perkiraan",
                value: String(estimatedCount),
                formattedValue: `${estimatedCount} listing`,
                unit: "COUNT" as const,
                tone: "warn" as const,
                sourceRef: "calculate_margins",
              },
            ]
          : []),
      ],
    });
  }

  const rows: Array<Record<string, string | number | boolean | null>> = [];
  if (dataset.productListings.length > 0) {
    for (const pl of dataset.productListings.slice(0, 40)) {
      let marginNum: string | null = null;
      if (pl.currentMargin) {
        try {
          const rate = parseDecimalRate(pl.currentMargin, "margin");
          registry.addDecimalRatePercent(rate);
          marginNum = formatRateToChartPercentString(rate);
        } catch {
          marginNum = null;
        }
      }
      rows.push({
        product: pl.variantLabel ? `${pl.productName} (${pl.variantLabel})` : pl.productName,
        store: pl.connectionDisplayName,
        price: pl.price,
        margin: marginNum,
        costStatus: pl.costCompleteness,
      });
    }
    // Include products with 0 active listings so none are hidden
    for (const p of dataset.products) {
      if (p.listingCount === 0 && rows.length < 40) {
        rows.push({
          product: p.name,
          store: "Belum ada listing aktif",
          price: null,
          margin: null,
          costStatus: p.costCompleteness,
        });
      }
    }
  } else if (marginRows.length > 0) {
    for (const mr of marginRows.slice(0, 40)) {
      rows.push({
        product: mr.variantLabel ? `${mr.productName} (${mr.variantLabel})` : mr.productName,
        store: mr.connectionDisplayName,
        price: mr.sellingPrice,
        margin: mr.marginPercentNumeric,
        costStatus: mr.costCompleteness,
      });
    }
  }

  if (rows.length > 0) {
    blocks.push({
      type: "DATA_TABLE",
      title: "Daftar Produk & Listing Aktif",
      columns: [
        { key: "product", label: "Produk", type: "TEXT", align: "left" },
        { key: "store", label: "Toko", type: "TEXT", align: "left" },
        { key: "price", label: "Harga Jual", type: "IDR", align: "right" },
        { key: "margin", label: "Margin", type: "PERCENT", align: "right" },
        { key: "costStatus", label: "Status Modal", type: "STATUS", align: "left" },
      ],
      rows,
      provenance: {
        sourceTools: tools,
        totalRowCount: Math.max(rows.length, totalListings),
        truncated: dataset.productsHasMore,
      },
      initialVisibleRows: 12,
    });
  }

  const warnings = collectDataQualityWarnings(dataset, registry);
  if (warnings.length > 0) {
    blocks.push({
      type: "WARNING",
      tone: "warn",
      title: "Catatan Katalog",
      items: warnings,
    });
  }

  return blocks;
}

function composeProposalStatusBlocks(
  dataset: ToolDatasetSnapshot,
  registry: TrustedNumberRegistry,
): AgentResponseBlock[] {
  const blocks: AgentResponseBlock[] = [];
  const latest = dataset.proposalStatuses[dataset.proposalStatuses.length - 1];
  if (!latest) {
    return blocks;
  }

  registry.addInteger(latest.version);
  registry.addInteger(latest.itemCount);

  blocks.push({
    type: "METRIC_GRID",
    title: `Status Proposal Versi ${latest.version}`,
    items: [
      {
        id: "prop-status",
        label: "Status proposal",
        value: null,
        formattedValue: latest.status,
        unit: "TEXT",
        tone: latest.status === "APPROVED" ? "good" : "warn",
        sourceRef: "get_proposal_status",
      },
      {
        id: "prop-items",
        label: "Jumlah item",
        value: String(latest.itemCount),
        formattedValue: `${latest.itemCount} listing`,
        unit: "COUNT",
        sourceRef: "get_proposal_status",
      },
      {
        id: "prop-outcome",
        label: "Ringkasan eksekusi",
        value: null,
        formattedValue: latest.derivedExecutionOutcome ?? "Belum dieksekusi",
        unit: "TEXT",
        tone:
          latest.derivedExecutionOutcome === "VERIFIED"
            ? "good"
            : latest.derivedExecutionOutcome === "UNVERIFIED" ||
                latest.derivedExecutionOutcome === "FAILED"
              ? "danger"
              : "info",
        sourceRef: "get_proposal_status",
      },
    ],
  });

  if (latest.executions.length > 0) {
    blocks.push({
      type: "DATA_TABLE",
      title: "Status Eksekusi & Verifikasi Read-Back",
      columns: [
        { key: "listing", label: "Listing", type: "TEXT", align: "left" },
        { key: "expectedPrice", label: "Harga Awal", type: "IDR", align: "right" },
        { key: "targetPrice", label: "Harga Target", type: "IDR", align: "right" },
        { key: "readBackPrice", label: "Harga Read-Back", type: "IDR", align: "right" },
        { key: "status", label: "Status", type: "STATUS", align: "left" },
        { key: "attempts", label: "Percobaan", type: "COUNT", align: "right" },
      ],
      rows: latest.executions.map((e) => ({
        listing: e.listingId.slice(0, 8),
        expectedPrice: e.expectedPrice,
        targetPrice: e.targetPrice,
        readBackPrice: e.readBackPrice,
        status: e.status,
        attempts: e.attempts,
      })),
      provenance: {
        sourceTools: ["get_proposal_status"],
        totalRowCount: latest.executions.length,
      },
    });
  }

  const hasUncertain = latest.executions.some(
    (e) => e.status === "UNKNOWN" || e.status === "UNVERIFIED" || e.requiresReconciliation,
  );
  if (hasUncertain) {
    blocks.push({
      type: "WARNING",
      tone: "danger",
      title: "Status Harga Belum Dapat Dipastikan",
      items: [
        "Terdapat eksekusi berstatus UNKNOWN/UNVERIFIED atau memerlukan rekonsiliasi.",
        "Jangan menganggap harga sudah berubah atau gagal pasti, dan jangan melakukan retry paksa sebelum verifikasi selesai.",
      ],
    });
  }

  return blocks;
}

function composeActivityBlocks(
  dataset: ToolDatasetSnapshot,
  registry: TrustedNumberRegistry,
): AgentResponseBlock[] {
  if (dataset.activities.length === 0) {
    return [];
  }
  registry.addInteger(dataset.activities.length);
  return [
    {
      type: "DATA_TABLE",
      title: "Riwayat Aktivitas Terbaru",
      columns: [
        { key: "event", label: "Kejadian", type: "TEXT", align: "left" },
        { key: "summary", label: "Ringkasan", type: "TEXT", align: "left" },
        { key: "actor", label: "Aktor", type: "STATUS", align: "left" },
      ],
      rows: dataset.activities.slice(0, 20).map((a) => ({
        event: a.event,
        summary: a.summary,
        actor: a.actorType,
      })),
      provenance: {
        sourceTools: ["get_activity"],
        totalRowCount: dataset.activities.length,
        truncated: dataset.activitiesHasMore,
      },
      initialVisibleRows: 10,
    },
  ];
}

/**
 * Dynamically composes validated, backend-grounded `AgentResponseBlock[]` tailored to the
 * user's query and actual executed tool results.
 *
 * Returns an empty array when no data visualization/table/KPI adds clarity (e.g. capability
 * explanations or simple factual replies), ensuring presentation intelligence (`§H`).
 */
export function composeDynamicResponseBlocks(input: {
  readonly userMessage: string;
  readonly dataset: ToolDatasetSnapshot;
  readonly registry: TrustedNumberRegistry;
  readonly knownEntityLabels: readonly string[];
  readonly answerDepth?: "SIMPLE" | "ANALYTICAL" | "DEEP_CONSULTATION";
}): readonly AgentResponseBlock[] {
  const { userMessage, dataset, registry, knownEntityLabels, answerDepth } = input;
  if (dataset.executedTools.length === 0) {
    return [];
  }

  const intent = detectAnalyticalIntent(userMessage, dataset);
  const marginRows = collectNormalizedMarginRows(dataset, registry);

  let rawBlocks: AgentResponseBlock[] = [];

  switch (intent) {
    case "simulation":
      rawBlocks = composeSimulationBlocks(dataset, registry);
      break;
    case "cost_diagnosis":
      rawBlocks = composeCostDiagnosisBlocks(dataset, marginRows, registry);
      break;
    case "store_comparison":
      rawBlocks = composeStoreComparisonBlocks(dataset, marginRows, registry);
      break;
    case "sales_trend":
      rawBlocks = composeSalesBlocks(dataset, true, registry);
      break;
    case "sales_summary":
      rawBlocks = composeSalesBlocks(dataset, false, registry);
      break;
    case "incomplete_cost":
      rawBlocks = composeIncompleteCostBlocks(dataset, registry);
      break;
    case "ranking":
      rawBlocks = composeRankingOrLowMarginBlocks(
        userMessage,
        "ranking",
        dataset,
        marginRows,
        registry,
      );
      break;
    case "low_margin":
      rawBlocks = composeRankingOrLowMarginBlocks(
        userMessage,
        "low_margin",
        dataset,
        marginRows,
        registry,
      );
      break;
    case "overview_priority":
      rawBlocks = composeOverviewPriorityBlocks(dataset, marginRows, registry);
      // Preserve complementary sales blocks when Gemini fetched both products and sales (Finding #10).
      if (dataset.salesSummaries.length > 0) {
        const salesExtra = composeSalesBlocks(dataset, false, registry).filter(
          (b) => b.type === "DATA_TABLE" || b.type === "WARNING",
        );
        rawBlocks = [...rawBlocks, ...salesExtra].slice(0, MAX_RESPONSE_BLOCKS);
      }
      break;
    case "proposal_status":
      rawBlocks = composeProposalStatusBlocks(dataset, registry);
      break;
    case "activity":
      rawBlocks = composeActivityBlocks(dataset, registry);
      break;
    case "catalog_list":
    case "general":
      rawBlocks = composeCatalogListBlocks(dataset, marginRows, registry);
      break;
  }

  if (rawBlocks.length === 0) {
    return [];
  }

  // Adaptive response composition budget (`PART D §6B–6C`):
  // - Cap charts to at most 2 per response (1 for SIMPLE) so output stays focused and readable.
  // - For SIMPLE direct lookups, omit secondary redundant insight sections when KPI/table already answers.
  const maxCharts = answerDepth === "SIMPLE" ? 1 : 2;
  let chartsKept = 0;
  const shapedBlocks = rawBlocks.filter((block) => {
    if (block.type === "CHART") {
      if (chartsKept >= maxCharts) {
        return false;
      }
      chartsKept += 1;
    }
    if (
      answerDepth === "SIMPLE" &&
      block.type === "INSIGHT_LIST" &&
      rawBlocks.some((b) => b.type === "DATA_TABLE" || b.type === "METRIC_GRID")
    ) {
      return false;
    }
    return true;
  });

  // Enforce strict schema + C08 numeric grounding + XSS/HTML safety on EVERY generated block.
  const validated = validateResponseBlocksGrounding(shapedBlocks, registry, knownEntityLabels);
  return validated.validBlocks;
}

/**
 * Composes a rich, grounded, natural Bahasa Indonesia fallback narrative directly from verified
 * backend tool datasets when model prose fails validation or reaches the model-call cap.
 * NEVER collapses results to a bare count or tells the user "gunakan FIXED".
 */
export function buildRichGroundedFallbackNarrative(
  dataset: ToolDatasetSnapshot,
  registry: TrustedNumberRegistry,
): string {
  const sections: string[] = [];

  if (dataset.recommendations.length > 0) {
    const ready = dataset.recommendations.filter((r) => r.outcome === "READY");
    const rejected = dataset.recommendations.filter((r) => r.outcome === "REJECTED");
    registry.addInteger(ready.length);
    registry.addInteger(rejected.length);
    sections.push(
      `Simulasi harga selesai untuk ${ready.length} listing siap${rejected.length > 0 ? ` dan ${rejected.length} listing ditolak guardrail` : ""}:`,
    );
    for (const r of ready.slice(0, 10)) {
      if (r.expectedPrice && r.targetPrice && r.currentMargin && r.targetMargin) {
        const exp = parseIdrString(r.expectedPrice, "exp");
        const tgt = parseIdrString(r.targetPrice, "tgt");
        const cm = parseDecimalRate(r.currentMargin, "cm");
        const tm = parseDecimalRate(r.targetMargin, "tm");
        registry.addIdr(exp);
        registry.addIdr(tgt);
        registry.addDecimalRatePercent(cm);
        registry.addDecimalRatePercent(tm);
        sections.push(
          `- ${r.productName}${r.connectionDisplayName ? ` (${r.connectionDisplayName})` : ""}: ${formatIdrDisplay(exp)} -> ${formatIdrDisplay(tgt)} (margin ${formatPercentDisplay(cm)} -> ${formatPercentDisplay(tm)}).`,
        );
      }
    }
    for (const r of rejected.slice(0, 5)) {
      sections.push(`- ${r.productName}: tidak dapat disimulasikan (${r.message ?? r.errorCode}).`);
    }
  } else if (dataset.marginEvaluations.length > 0) {
    registry.addInteger(dataset.marginEvaluations.length);
    sections.push(
      `Berikut hasil perhitungan margin untuk ${dataset.marginEvaluations.length} listing:`,
    );
    for (const ev of dataset.marginEvaluations.slice(0, 15)) {
      const price = parseIdrString(ev.sellingPrice, "price");
      const contrib = parseIdrString(ev.contributionPerUnit, "contrib");
      const rate = parseDecimalRate(ev.margin, "margin");
      registry.addIdr(price);
      registry.addIdr(contrib);
      registry.addDecimalRatePercent(rate);
      sections.push(
        `- ${ev.productName} (${ev.connectionDisplayName}): harga ${formatIdrDisplay(price)}, margin kontribusi ${formatPercentDisplay(rate)}, kontribusi ${formatIdrDisplay(contrib)}/unit.`,
      );
    }
  } else if (dataset.productListings.length > 0 || dataset.products.length > 0) {
    registry.addInteger(dataset.products.length);
    registry.addInteger(dataset.productListings.length);
    sections.push(
      `Berikut daftar ${dataset.products.length} produk aktif (${dataset.productListings.length} listing) berdasarkan data backend:`,
    );
    for (const pl of dataset.productListings.slice(0, 18)) {
      const priceTxt = pl.price
        ? formatIdrDisplay(parseIdrString(pl.price, "price"))
        : "harga belum tersedia";
      const marginTxt = pl.currentMargin
        ? `margin ${formatPercentDisplay(parseDecimalRate(pl.currentMargin, "margin"))}`
        : pl.costCompleteness === "INCOMPLETE"
          ? "modal belum lengkap"
          : "margin belum tersedia";
      sections.push(
        `- ${pl.productName} (${pl.connectionDisplayName}): ${priceTxt}, ${marginTxt}.`,
      );
    }
    for (const p of dataset.products) {
      if (p.listingCount === 0) {
        sections.push(
          `- ${p.name}: belum memiliki listing aktif (status modal ${p.costCompleteness}).`,
        );
      }
    }
  } else if (dataset.costConfigs.length > 0) {
    for (const cc of dataset.costConfigs) {
      sections.push(
        `- ${cc.productName}: status modal ${cc.costCompleteness}${cc.cogs ? `, HPP ${formatIdrDisplay(parseIdrString(cc.cogs, "cogs"))}` : " (HPP belum diisi)"}.`,
      );
    }
  } else if (dataset.salesSummaries.length > 0) {
    const latest = dataset.salesSummaries[dataset.salesSummaries.length - 1]!;
    registry.addInteger(latest.items.length);
    sections.push(
      `Ringkasan penjualan periode ${latest.period} mencakup ${latest.items.length} listing dengan status cakupan ${latest.coverageStatus}.`,
    );
  } else if (dataset.proposalStatuses.length > 0) {
    const latest = dataset.proposalStatuses[dataset.proposalStatuses.length - 1]!;
    registry.addInteger(latest.version);
    registry.addInteger(latest.itemCount);
    sections.push(
      `Proposal versi ${latest.version} (${latest.itemCount} item) berstatus ${latest.status}${latest.derivedExecutionOutcome ? ` dengan status eksekusi ${latest.derivedExecutionOutcome}` : ""}.`,
    );
  } else if (dataset.activities.length > 0) {
    registry.addInteger(dataset.activities.length);
    sections.push(
      `Ditemukan ${dataset.activities.length} catatan aktivitas terbaru pada workspace Anda.`,
    );
  }

  return sections.join("\n");
}
