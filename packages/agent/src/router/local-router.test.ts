import { describe, expect, it } from "vitest";

import { convertPercentLiteralToDecimalRateString, routeLocalFixedRequest } from "./local-router";

describe("CP-03 local-router deterministic classification (C01, C02, FIXED)", () => {
  it("classifies C01 pure greetings without triggering tools", () => {
    expect(routeLocalFixedRequest({ message: "Halo" })).toEqual({ kind: "greeting" });
    expect(routeLocalFixedRequest({ message: "Selamat pagi CariLaba!" })).toEqual({
      kind: "greeting",
    });
    expect(routeLocalFixedRequest({ message: "hi" })).toEqual({ kind: "greeting" });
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

  it("refuses chat approval attempts ('setuju', 'approve') safely", () => {
    expect(routeLocalFixedRequest({ message: "setuju" })).toEqual({
      kind: "approval_refusal",
      reason: "chat_approval_forbidden",
    });
    expect(routeLocalFixedRequest({ message: "approve dan langsung ubah harga sekarang" })).toEqual(
      {
        kind: "approval_refusal",
        reason: "chat_approval_forbidden",
      },
    );
  });

  it("classifies C02 pure off-topic queries with zero tool calls", () => {
    expect(routeLocalFixedRequest({ message: "Bagaimana cuaca Jakarta hari ini?" })).toEqual({
      kind: "offtopic",
    });
    expect(routeLocalFixedRequest({ message: "Buatkan resep nasi goreng enak" })).toEqual({
      kind: "offtopic",
    });
  });

  it("requests clarification for free-form explicit/relative price edits instead of guessing (NEXT-05 boundary)", () => {
    const decision = routeLocalFixedRequest({
      message: "ubah harga jadi Rp110.000",
    });
    expect(decision).toEqual({
      kind: "clarification_needed",
      clarificationKind: "pricing_parameter",
      reason: "structured_pricing_required",
    });
  });

  it("converts percent literals with exact string arithmetic (zero float drift)", () => {
    expect(convertPercentLiteralToDecimalRateString("10")).toBe("0.1");
    expect(convertPercentLiteralToDecimalRateString("12,5")).toBe("0.125");
    expect(convertPercentLiteralToDecimalRateString("0")).toBeNull();
    expect(convertPercentLiteralToDecimalRateString("100")).toBeNull();
  });
});
