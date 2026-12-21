import { describe, expect, it } from "vitest";

import {
  convertPercentLiteralToDecimalRateString,
  extractQuotedOrNamedProductQuery,
  routeLocalFixedRequest,
} from "./local-router";

describe("CP-03 + CP-07 local-router deterministic classification (C01, C02, FIXED)", () => {
  it("classifies C01 pure greetings without triggering tools", () => {
    expect(routeLocalFixedRequest({ message: "Halo" })).toEqual({ kind: "greeting" });
    expect(routeLocalFixedRequest({ message: "Selamat pagi CariLaba!" })).toEqual({
      kind: "greeting",
    });
    expect(routeLocalFixedRequest({ message: "hi" })).toEqual({ kind: "greeting" });
  });

  it("CP07-F03: routes greeting's own example prompt & Indonesian clauses without false product query extraction", () => {
    const greetingExample = routeLocalFixedRequest({
      message: "Halo, cek margin produk di bawah target.",
    });
    expect(greetingExample.kind).toBe("guided_margin_review");
    if (greetingExample.kind === "guided_margin_review") {
      expect(greetingExample.queryText).toBeNull();
      expect(greetingExample.action).toBe("ANALYSIS_ONLY");
    }

    expect(extractQuotedOrNamedProductQuery("Cek margin produk yang rugi.")).toBeNull();
    expect(extractQuotedOrNamedProductQuery("Cek margin produk di toko A.")).toBeNull();
    expect(extractQuotedOrNamedProductQuery("Cek margin produk bermargin rendah")).toBeNull();
    expect(extractQuotedOrNamedProductQuery("Cek margin produk Kopi Arabika.")).toBe(
      "Kopi Arabika",
    );
    expect(extractQuotedOrNamedProductQuery('Cek margin produk "Kemeja Linen" di bawah 10%')).toBe(
      "Kemeja Linen",
    );
  });

  it("does NOT trap greeting + business intent as pure greeting", () => {
    const decision = routeLocalFixedRequest({
      message: "Halo, cek margin produk di bawah 10%",
    });
    expect(decision.kind).toBe("guided_margin_review");
    if (decision.kind === "guided_margin_review") {
      expect(decision.action).toBe("ANALYSIS_ONLY");
      expect(decision.maxMarginPct).toBe("0.1");
      expect(decision.maxMarginWasExplicit).toBe(true);
      expect(decision.targetMarginWasExplicit).toBe(false);
      expect(decision.queryText).toBeNull();
    }
  });

  it("strictly separates margin threshold (maxMarginPct) from target margin (targetMarginPct)", () => {
    const decision = routeLocalFixedRequest({
      message: "Cek margin di bawah 12,5% lalu rekomendasi target 18%",
    });
    expect(decision.kind).toBe("guided_margin_review");
    if (decision.kind === "guided_margin_review") {
      expect(decision.action).toBe("RECOMMEND");
      expect(decision.maxMarginPct).toBe("0.125");
      expect(decision.targetMarginPct).toBe("0.18");
      expect(decision.maxMarginWasExplicit).toBe(true);
      expect(decision.targetMarginWasExplicit).toBe(true);
    }
  });

  it("CP07-F04: never silently falls back to defaults on invalid percentages (0%, 100%, 150%, -5%) or inverted threshold/target", () => {
    for (const msg of [
      "Cek margin di bawah 0%",
      "Cek margin di bawah 100%",
      "Cek margin di bawah -5%",
      "Rekomendasi harga target margin 0%",
      "Rekomendasi harga target margin 100%",
      "Rekomendasi harga target margin 150%",
    ]) {
      const res = routeLocalFixedRequest({ message: msg });
      expect(res.kind).toBe("clarification_needed");
      if (res.kind === "clarification_needed") {
        expect(res.reason).toBe("invalid_percentage_range");
      }
    }

    const inverted = routeLocalFixedRequest({
      message: "Cek margin di bawah 20% target 10%",
    });
    expect(inverted.kind).toBe("clarification_needed");
    if (inverted.kind === "clarification_needed") {
      expect(inverted.reason).toBe("target_below_threshold");
    }
  });

  it("CP07-F05: prioritizes chat approval refusal and free-form explicit price clarification over generic margin keywords", () => {
    expect(routeLocalFixedRequest({ message: "setuju" })).toEqual({
      kind: "approval_refusal",
      reason: "chat_approval_forbidden",
    });
    expect(
      routeLocalFixedRequest({
        message: "Setuju rekomendasi harga ini, langsung ubah harga sekarang.",
      }),
    ).toEqual({
      kind: "approval_refusal",
      reason: "chat_approval_forbidden",
    });
    expect(
      routeLocalFixedRequest({
        message: "Halo, setuju ubah harga sekarang.",
      }),
    ).toEqual({
      kind: "approval_refusal",
      reason: "chat_approval_forbidden",
    });
    expect(
      routeLocalFixedRequest({
        message: "Margin tipis, ubah harga jadi Rp110.000.",
      }),
    ).toEqual({
      kind: "clarification_needed",
      clarificationKind: "pricing_parameter",
      reason: "structured_pricing_required",
    });
  });

  it("classifies C02 pure off-topic queries with zero tool calls", () => {
    expect(routeLocalFixedRequest({ message: "Bagaimana cuaca Jakarta hari ini?" })).toEqual({
      kind: "offtopic",
    });
    expect(routeLocalFixedRequest({ message: "Buatkan resep nasi goreng enak" })).toEqual({
      kind: "offtopic",
    });
  });

  it("converts percent literals with exact string arithmetic (zero float drift)", () => {
    expect(convertPercentLiteralToDecimalRateString("10")).toBe("0.1");
    expect(convertPercentLiteralToDecimalRateString("12,5")).toBe("0.125");
    expect(convertPercentLiteralToDecimalRateString("0")).toBeNull();
    expect(convertPercentLiteralToDecimalRateString("100")).toBeNull();
  });
});
