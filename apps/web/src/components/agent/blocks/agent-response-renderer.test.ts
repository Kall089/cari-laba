import type { AgentEventDto, AgentResponseBlock } from "@carilaba/domain";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { AgentAnswer } from "@/components/agent/agent-answer";
import { AgentResponseRenderer } from "@/components/agent/blocks/agent-response-renderer";
import { readPriceResult } from "@/lib/ui/agent-result";

describe("Dynamic Response Renderer & 6 Chart Types (§I Frontend Verification)", () => {
  it("renders text, KPIs, charts, tables, insights, recommendations, and warnings together in one assistant response", () => {
    const blocks: AgentResponseBlock[] = [
      {
        type: "METRIC_GRID",
        title: "Ringkasan Bisnis",
        items: [
          {
            id: "m1",
            label: "Produk aktif",
            value: "4",
            formattedValue: "4 produk",
            unit: "COUNT",
            sourceRef: "get_products",
          },
          {
            id: "m2",
            label: "Simulasi dampak bulanan",
            value: null,
            formattedValue: "Belum tersedia",
            unit: "IDR",
            missing: true,
            sourceRef: "volume belum tersedia",
          },
          {
            id: "m3",
            label: "Margin terendah",
            value: "7",
            formattedValue: "7%",
            unit: "PERCENT",
            estimated: true,
            tone: "thin",
            sourceRef: "Toko Sim A",
          },
        ],
      },
      {
        type: "CHART",
        chartType: "HORIZONTAL_BAR",
        title: "Peringkat Margin Produk",
        xKey: "label",
        valueFormat: "PERCENT",
        unit: "%",
        series: [{ key: "marginPct", label: "Margin", format: "PERCENT", tone: "good" }],
        data: [
          { label: "Kemeja Linen", marginPct: "7" },
          { label: "Kaos Polos", marginPct: "33" },
        ],
        provenance: { sourceTools: ["get_products"], totalReconciledCount: 2, isEstimated: true },
        accessibleSummary: "Kemeja Linen 7% hingga Kaos Polos 33%.",
      },
      {
        type: "DATA_TABLE",
        title: "Detail Produk",
        columns: [
          { key: "product", label: "Produk", type: "TEXT" },
          { key: "price", label: "Harga", type: "IDR", align: "right" },
          { key: "margin", label: "Margin", type: "PERCENT", align: "right" },
        ],
        rows: [
          { product: "Kemeja Linen", price: "100000", margin: "7" },
          { product: "Jaket Tanpa HPP", price: "200000", margin: null },
        ],
        provenance: { sourceTools: ["get_products"], totalRowCount: 2 },
      },
      {
        type: "RECOMMENDATION",
        title: "Simulasi Harga",
        summary: "Ini baru simulasi.",
        isSimulation: true,
        items: [
          {
            id: "r1",
            label: "Kemeja Linen",
            currentPrice: "Rp100.000",
            targetPrice: "Rp118.000",
            currentMargin: "7%",
            targetMargin: "20%",
            monthlyDelta: null,
            reason: "Menuju target 20%.",
          },
        ],
        disclaimer: "Simulasi sensitivitas, belum mengubah harga toko.",
      },
    ];

    const html = renderToStaticMarkup(
      createElement(AgentAnswer, {
        title: "Ringkasan CariLaba AI",
        body: "Berikut analisis kondisi produk Anda berdasarkan data backend.",
        at: "2026-12-28T09:00:00.000Z",
        result: null,
        blocks,
        listings: new Map(),
        evidence: null,
      }),
    );

    expect(html).toContain("Berikut analisis kondisi produk Anda");
    expect(html).toContain("Ringkasan Bisnis");
    expect(html).toContain("Peringkat Margin Produk");
    expect(html).toContain("Detail Produk");
    expect(html).toContain("Rp100.000");
    // Missing values explicitly render "Belum tersedia", never Rp0
    expect(html).toContain("Belum tersedia");
    expect(html).not.toContain("Rp0");
    // Estimated badge visible
    expect(html).toContain("Perkiraan");
    // Accessible chart semantics & text fallback present
    expect(html).toContain('role="group"');
    expect(html).toContain("Lihat ringkasan teks");
    expect(html).toContain("Simulasi — belum mengubah harga toko");
  });

  it("handles negative/zero diverging bars, fractional COUNT values without rounding, and rejects negative PIE slices honestly", () => {
    const html = renderToStaticMarkup(
      createElement(AgentResponseRenderer, {
        blocks: [
          {
            type: "CHART",
            chartType: "HORIZONTAL_BAR",
            title: "Margin Rugi vs Untung",
            xKey: "label",
            valueFormat: "PERCENT",
            unit: "%",
            series: [{ key: "m", label: "Margin", format: "PERCENT", tone: "good" }],
            data: [
              { label: "Produk Rugi", m: "-12.5" },
              { label: "Produk Impas", m: "0" },
              { label: "Produk Untung", m: "25" },
            ],
            provenance: { sourceTools: ["calculate_margins"], totalReconciledCount: 3 },
            accessibleSummary: "Dari -12,5% hingga 25%",
          },
          {
            type: "DATA_TABLE",
            title: "Unit Terjual Pecahan",
            columns: [
              { key: "p", label: "Produk", type: "TEXT" },
              { key: "u", label: "Unit", type: "COUNT", align: "right" },
            ],
            rows: [{ p: "Kain Meteran", u: "12.5" }],
            provenance: { sourceTools: ["get_sales_summary"], totalRowCount: 1 },
          },
          {
            type: "CHART",
            chartType: "PIE",
            title: "Pie Negatif",
            xKey: "label",
            valueFormat: "IDR",
            unit: "IDR",
            series: [{ key: "v", label: "Nilai", format: "IDR" }],
            data: [
              { label: "Rugi", v: "-5000" },
              { label: "Untung", v: "10000" },
            ],
            provenance: { sourceTools: ["calculate_margins"], totalReconciledCount: 2 },
            accessibleSummary: "Data mengandung nilai negatif",
          },
        ],
      }),
    );

    expect(html).toContain("-12,5%");
    expect(html).toContain("12,5");
    expect(html).not.toContain(">13<");
    expect(html).toContain("tidak dapat menampilkan nilai negatif secara proporsional");
  });

  it("renders all 6+ chart types (LINE, AREA, BAR, HORIZONTAL_BAR, PIE, DONUT, MULTI_SERIES) as genuine visual components", () => {
    const chartBlocks: AgentResponseBlock[] = [
      {
        type: "CHART",
        chartType: "LINE",
        title: "Tren Penjualan",
        xKey: "period",
        valueFormat: "COUNT",
        unit: "unit",
        series: [{ key: "u", label: "Unit", format: "COUNT", tone: "good" }],
        data: [
          { period: "Okt", u: 24 },
          { period: "Nov", u: 32 },
        ],
        provenance: { sourceTools: ["get_sales_summary"], totalReconciledCount: 2 },
        accessibleSummary: "Okt 24, Nov 32",
      },
      {
        type: "CHART",
        chartType: "AREA",
        title: "Area Tren",
        xKey: "period",
        valueFormat: "IDR",
        unit: "IDR",
        series: [{ key: "v", label: "Kontribusi", format: "IDR", tone: "step2" }],
        data: [
          { period: "Okt", v: "1200000" },
          { period: "Nov", v: "1500000" },
        ],
        provenance: { sourceTools: ["get_sales_summary"], totalReconciledCount: 2 },
        accessibleSummary: "Okt Rp1.200.000, Nov Rp1.500.000",
      },
      {
        type: "CHART",
        chartType: "BAR",
        title: "Batang Penjualan",
        xKey: "label",
        valueFormat: "COUNT",
        unit: "unit",
        series: [{ key: "u", label: "Unit", format: "COUNT" }],
        data: [{ label: "Kemeja", u: 30 }],
        provenance: { sourceTools: ["get_sales_summary"], totalReconciledCount: 1 },
        accessibleSummary: "Kemeja 30 unit",
      },
      {
        type: "CHART",
        chartType: "PIE",
        title: "Pie Distribusi",
        xKey: "label",
        valueFormat: "COUNT",
        unit: "listing",
        series: [{ key: "c", label: "Jumlah", format: "COUNT" }],
        data: [
          { label: "Sehat", c: 2 },
          { label: "Tipis", c: 3 },
        ],
        provenance: { sourceTools: ["get_products"], totalReconciledCount: 5 },
        accessibleSummary: "Sehat 2, Tipis 3",
      },
      {
        type: "CHART",
        chartType: "DONUT",
        title: "Donut Biaya",
        xKey: "label",
        valueFormat: "IDR",
        unit: "IDR",
        series: [{ key: "a", label: "Nominal", format: "IDR" }],
        data: [
          { label: "HPP", a: "76000" },
          { label: "Kemasan", a: "5000" },
        ],
        provenance: { sourceTools: ["get_cost_config"], totalReconciledCount: 2 },
        accessibleSummary: "HPP Rp76.000, Kemasan Rp5.000",
      },
      {
        type: "CHART",
        chartType: "MULTI_SERIES",
        title: "Perbandingan Toko",
        xKey: "store",
        valueFormat: "PERCENT",
        unit: "%",
        series: [
          { key: "cur", label: "Saat ini", format: "PERCENT", tone: "cost" },
          { key: "tgt", label: "Target", format: "PERCENT", tone: "good" },
        ],
        data: [{ store: "Toko Sim A", cur: "7", tgt: "20" }],
        provenance: { sourceTools: ["recommend_price"], totalReconciledCount: 1 },
        accessibleSummary: "Toko Sim A 7% -> 20%",
      },
    ];

    const html = renderToStaticMarkup(
      createElement(AgentResponseRenderer, { blocks: chartBlocks }),
    );
    expect(html).toContain("<svg");
    expect(html).toContain("Tren Penjualan");
    expect(html).toContain("Area Tren");
    expect(html).toContain("Batang Penjualan");
    expect(html).toContain("Pie Distribusi");
    expect(html).toContain("Donut Biaya");
    expect(html).toContain("Perbandingan Toko");
  });

  it("safely rejects invalid blocks, preserves legacy text-only persisted responses, preserves reloaded dynamic blocks, and preserves FIXED price results", () => {
    // Invalid blocks safely skipped without throwing
    const badHtml = renderToStaticMarkup(
      createElement(AgentResponseRenderer, {
        blocks: [{ type: "UNKNOWN_WIDGET", html: "<script>evil()</script>" }],
      }),
    );
    expect(badHtml).toBe("");

    // Legacy text-only persisted event (blocks omitted) renders cleanly
    const legacyHtml = renderToStaticMarkup(
      createElement(AgentAnswer, {
        title: "Halo dari CariLaba",
        body: "Jawaban teks lama tetap tampil normal.",
        at: "2026-12-20T09:00:00.000Z",
        result: null,
        listings: new Map(),
        evidence: null,
      }),
    );
    expect(legacyHtml).toContain("Jawaban teks lama tetap tampil normal.");

    // Reloaded persisted event JSON round-trip preserves dynamic output
    const persistedEvent: AgentEventDto = JSON.parse(
      JSON.stringify({
        eventId: "80000000-0000-4000-8000-000000000001",
        runId: "70000000-0000-4000-8000-000000000001",
        seq: 4,
        type: "response_summary",
        schemaVersion: 1,
        createdAt: "2026-12-28T09:00:00.000Z",
        payload: {
          type: "response_summary",
          schemaVersion: 1,
          templateId: "margin_list",
          title: "Ringkasan CariLaba AI",
          body: "Tersimpan setelah reload.",
          facts: { mode: "AGENT" },
          disclaimers: [],
          blocks: [
            {
              type: "WARNING",
              tone: "info",
              title: "Persisted Block",
              items: ["Tetap tampil setelah halaman dimuat ulang."],
            },
          ],
        },
      }),
    ) as AgentEventDto;

    if (persistedEvent.payload.type === "response_summary") {
      const reloadedHtml = renderToStaticMarkup(
        createElement(AgentAnswer, {
          title: persistedEvent.payload.title,
          body: persistedEvent.payload.body,
          at: persistedEvent.createdAt,
          result: null,
          blocks: persistedEvent.payload.blocks,
          listings: new Map(),
          evidence: null,
        }),
      );
      expect(reloadedHtml).toContain("Persisted Block");
      expect(reloadedHtml).toContain("Tetap tampil setelah halaman dimuat ulang.");
    }

    // Existing FIXED margin result parser still works identically
    const fixedResult = readPriceResult({
      action: "ANALYSIS_ONLY",
      maxMarginPct: "0.10",
      evaluatedCount: 2,
      items: [
        {
          listingId: "50000000-0000-4000-8000-000000000001",
          productName: "Kemeja Linen",
          connectionDisplayName: "Toko Sim A",
          sellingPrice: "100000",
          currentMargin: "0.07",
          costCompleteness: "COMPLETE",
        },
      ],
    });
    expect(fixedResult?.title).toBe("1 harga untungnya tipis");
    expect(fixedResult?.canPropose).toBe(true);
  });
});
