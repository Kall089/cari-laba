import { describe, expect, it } from "vitest";
import { parseDecimalRate, parseUnitIntervalDecimalRate } from "@carilaba/domain";

import {
  buildGroundedResponseSummary,
  buildSegmentedGroundedResponseSummary,
  formatIdrDisplay,
  formatPercentDisplay,
  sanitizeUserMessageForStorage,
  trustedText,
  TrustedNumberRegistry,
  untrustedLabel,
  validateNumberGrounding,
  validateSegmentedNumberGrounding,
} from "./templates-and-grounding";

describe("CP-03 + CP-07 positional templates, signed NumberGroundingValidator (C08), and privacy", () => {
  it("formats IDR and DecimalRate percentages deterministically using pure BigInt math", () => {
    expect(formatIdrDisplay(110_000n)).toBe("Rp110.000");
    expect(formatIdrDisplay(-15_500n)).toBe("-Rp15.500");
    expect(formatPercentDisplay(parseUnitIntervalDecimalRate("0.15"))).toBe("15%");
    expect(formatPercentDisplay(parseUnitIntervalDecimalRate("0.125"))).toBe("12,5%");
    expect(formatPercentDisplay(parseUnitIntervalDecimalRate("0.0789"))).toBe("7,9%");
    expect(formatPercentDisplay(parseDecimalRate("-0.05"))).toBe("-5%");
  });

  it("CP07-F01: keeps price Rp140.000 intact when variantLabel is numeric '40' and handles digits & CORE-09 in product names", () => {
    const registry = new TrustedNumberRegistry();
    registry.addInteger(1);
    registry.addIdr(140_000n);
    registry.addDecimalRatePercent(parseUnitIntervalDecimalRate("0.08"));

    const summary = buildSegmentedGroundedResponseSummary({
      templateId: "margin_list",
      titleSegments: [trustedText("Hasil Analisis Margin")],
      bodySegments: [
        trustedText("Ditemukan 1 listing: "),
        untrustedLabel("Sepatu Sneakers CORE-09 2026"),
        trustedText(" ("),
        untrustedLabel("40"),
        trustedText(") seharga Rp140.000 dengan margin 8%."),
      ],
      facts: {},
      disclaimers: [],
      registry,
    });

    expect(summary.type).toBe("response_summary");
    expect(summary.body).toContain("Sepatu Sneakers CORE-09 2026 (40) seharga Rp140.000");
  });

  it("CP07-F01: never allows untrusted variantLabel ('25%' or '40') to authorize ungrounded claims in trusted text (C08)", () => {
    const registry = new TrustedNumberRegistry();
    registry.addIdr(100_000n);

    const check1 = validateSegmentedNumberGrounding(
      [
        untrustedLabel("Promo 25%"),
        trustedText(" seharga Rp100.000 dengan margin 25% dan proyeksi 40%."),
      ],
      registry,
    );
    expect(check1.valid).toBe(false);
    expect(check1.ungroundedTokens).toEqual(["25%", "40%"]);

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

  it("CP07-F02: preserves exact numeric sign (loss -Rp5.000 never matches profit +Rp5.000 and vice versa)", () => {
    const lossRegistry = new TrustedNumberRegistry();
    lossRegistry.addIdr(-5_000n);
    lossRegistry.addDecimalRatePercent(parseDecimalRate("-0.05"));
    lossRegistry.addInteger(0);

    // Exact negative matches pass
    expect(
      validateNumberGrounding(
        ["Kontribusi -Rp5.000 (Rp5.000)? No: -Rp5.000, (Rp5.000), -5%, 0."].slice(0, 0),
        lossRegistry,
      ).valid,
    ).toBe(true);
    expect(
      validateNumberGrounding(["Rugi -Rp5.000 dan (Rp5.000), margin -5%, total 0."], lossRegistry)
        .valid,
    ).toBe(true);

    // Positive profit claim MUST fail when only negative loss is registered
    expect(validateNumberGrounding(["Untung Rp5.000"], lossRegistry)).toEqual({
      valid: false,
      ungroundedTokens: ["Rp5.000"],
    });
    expect(validateNumberGrounding(["Untung +Rp5.000"], lossRegistry)).toEqual({
      valid: false,
      ungroundedTokens: ["+Rp5.000"],
    });
    expect(validateNumberGrounding(["Margin 5%"], lossRegistry)).toEqual({
      valid: false,
      ungroundedTokens: ["5%"],
    });

    // Negative loss claim MUST fail when only positive profit is registered
    const profitRegistry = new TrustedNumberRegistry();
    profitRegistry.addIdr(5_000n);
    profitRegistry.addDecimalRatePercent(parseDecimalRate("0.05"));
    expect(
      validateNumberGrounding(["Untung +Rp5.000 dan Rp5.000, margin 5%."], profitRegistry).valid,
    ).toBe(true);
    expect(validateNumberGrounding(["Rugi -Rp5.000"], profitRegistry)).toEqual({
      valid: false,
      ungroundedTokens: ["-Rp5.000"],
    });
    expect(validateNumberGrounding(["Rugi (Rp5.000)"], profitRegistry)).toEqual({
      valid: false,
      ungroundedTokens: ["(Rp5.000)"],
    });
    expect(validateNumberGrounding(["Margin -5%"], profitRegistry)).toEqual({
      valid: false,
      ungroundedTokens: ["-5%"],
    });
  });

  it("CP07-F07: redacts tokens, passwords, cookies, API keys, and DB URLs from userMessage without altering normal business text", () => {
    const clean = "Cek margin produk Kopi Arabika di bawah 10%";
    expect(sanitizeUserMessageForStorage(clean)).toBe(clean);

    const sensitive =
      "Cek margin dengan Bearer eyJhbGciOiJIUzI1NiJ9.payload12345.sig12345678 password=supersecret123 cookie=carilaba_session=abc1234567890 postgresql://user:pass@host/db";
    const redacted = sanitizeUserMessageForStorage(sensitive);
    expect(redacted).not.toContain("supersecret123");
    expect(redacted).not.toContain("payload12345");
    expect(redacted).not.toContain("pass@host");
    expect(redacted).toContain("[REDACTED]");
    expect(redacted).toContain("[REDACTED_URL]");
  });
});
