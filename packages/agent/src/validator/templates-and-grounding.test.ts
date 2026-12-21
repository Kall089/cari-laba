import { describe, expect, it } from "vitest";
import { parseUnitIntervalDecimalRate } from "@carilaba/domain";

import {
  buildGroundedResponseSummary,
  formatIdrDisplay,
  formatPercentDisplay,
  TrustedNumberRegistry,
  validateNumberGrounding,
} from "./templates-and-grounding";

describe("CP-03 templates and NumberGroundingValidator (C08)", () => {
  it("formats IDR and DecimalRate percentages deterministically using pure BigInt math", () => {
    expect(formatIdrDisplay(110_000n)).toBe("Rp110.000");
    expect(formatIdrDisplay(-15_500n)).toBe("-Rp15.500");
    expect(formatPercentDisplay(parseUnitIntervalDecimalRate("0.15"))).toBe("15%");
    expect(formatPercentDisplay(parseUnitIntervalDecimalRate("0.125"))).toBe("12,5%");
    expect(formatPercentDisplay(parseUnitIntervalDecimalRate("0.0789"))).toBe("7,9%");
  });

  it("passes grounded numbers and masks backend entity labels like 'Kopi 250g' safely", () => {
    const registry = new TrustedNumberRegistry();
    registry.addInteger(1);
    registry.addIdr(100_000n);
    registry.addDecimalRatePercent(parseUnitIntervalDecimalRate("0.08"));

    const summary = buildGroundedResponseSummary({
      templateId: "margin_list",
      title: "Hasil Analisis Margin",
      body: "Ditemukan 1 listing: Kopi Arabika 250g seharga Rp100.000 dengan margin 8%.",
      facts: {},
      disclaimers: [],
      registry,
      trustedEntityLabels: ["Kopi Arabika 250g"],
    });
    expect(summary.type).toBe("response_summary");
  });

  it("rejects ungrounded fabricated numbers even if a digit appears inside a product label (C08)", () => {
    const registry = new TrustedNumberRegistry();
    registry.addIdr(100_000n);

    const result = validateNumberGrounding(
      [
        "Kopi Arabika 250g dijual seharga Rp100.000 dengan proyeksi untung Rp250.000 dan margin 25%.",
      ],
      registry,
      ["Kopi Arabika 250g"],
    );
    expect(result.valid).toBe(false);
    expect(result.ungroundedTokens).toEqual(["Rp250.000", "25%"]);

    expect(() =>
      buildGroundedResponseSummary({
        templateId: "margin_list",
        title: "Analisis",
        body: "Harga naik menjadi Rp999.000 dengan margin 45%.",
        facts: {},
        disclaimers: [],
        registry,
      }),
    ).toThrow(/tidak berasal dari backend/);
  });
});
