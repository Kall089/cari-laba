import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { AgentInlineMarkdown, AgentMarkdown, isSafeMarkdownHref } from "./agent-markdown";

describe("AgentMarkdown & AgentInlineMarkdown — Safe Markdown Rendering & Anti-XSS (PART E §8)", () => {
  it("renders headings, bold, italic, ordered/unordered lists, paragraphs, inline code, code blocks, and safe links without raw markdown syntax", () => {
    const sample = [
      "### Ringkasan Keuangan",
      "",
      "Produk **Kopi Arabika Gayo** memiliki margin *tipis* di `Simulator A`.",
      "",
      "- Periksa **HPP** dan kemasan terlebih dahulu",
      "- Bandingkan fee dengan [halaman Toko](/toko) atau [panduan](https://example.com/guide)",
      "",
      "1. Audit komponen biaya",
      "2. Simulasikan kenaikan 10%",
      "",
      "```text",
      "margin = (P * (1 - r) - C) / P",
      "```",
    ].join("\n");

    const html = renderToStaticMarkup(createElement(AgentMarkdown, { content: sample }));

    expect(html).toContain("<h4");
    expect(html).toContain("Ringkasan Keuangan");
    expect(html).toContain("<strong");
    expect(html).toContain("Kopi Arabika Gayo");
    expect(html).toContain("<em");
    expect(html).toContain("tipis");
    expect(html).toContain("<code");
    expect(html).toContain("Simulator A");
    expect(html).toContain("<ul");
    expect(html).toContain("<ol");
    expect(html).toContain("<pre");
    expect(html).toContain('href="/toko"');
    expect(html).toContain('href="https://example.com/guide"');
    expect(html).toContain('rel="noopener noreferrer"');
    // Must never leak raw markdown bold markers
    expect(html).not.toContain("**Kopi");
    expect(html).not.toContain("**HPP**");
    expect(html).not.toContain("### Ringkasan");
  });

  it("blocks XSS payloads (raw script/img tags and unsafe javascript:/data:/protocol-relative URLs)", () => {
    const malicious = [
      '<script>alert("xss")</script>',
      '<img src="x" onerror="alert(1)" />',
      "Klik [promo](javascript:alert(1)) atau [data](data:text/html,<script>1</script>) atau [proto](//evil.example/x).",
    ].join("\n\n");

    const html = renderToStaticMarkup(createElement(AgentMarkdown, { content: malicious }));

    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<img ");
    expect(html).not.toContain('href="javascript:');
    expect(html).not.toContain('href="data:');
    expect(html).not.toContain('href="//evil');
    // Escaped raw text and plain-text downgraded labels stay safely visible
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("promo");

    expect(isSafeMarkdownHref("https://carilaba.id/docs")).toBe(true);
    expect(isSafeMarkdownHref("/persetujuan")).toBe(true);
    expect(isSafeMarkdownHref("javascript:alert(1)")).toBe(false);
    expect(isSafeMarkdownHref("data:text/html,hi")).toBe(false);
    expect(isSafeMarkdownHref("//evil.example")).toBe(false);
    // Finding #6 regression: backslash open-redirect `/\evil.com` & control chars must be blocked
    expect(isSafeMarkdownHref("/\\evil.example/phish")).toBe(false);
    expect(isSafeMarkdownHref("https://carilaba.id/\u0000bad")).toBe(false);
  });

  it("preserves financial multiplication formulas without turning `*` operators into italic spans (Finding #6)", () => {
    const formula =
      "Rumus: 100.000 * (1 - 0,19) dan 50.000 * 0,15 tetap utuh, sedangkan *catatan penting* miring.";
    const html = renderToStaticMarkup(createElement(AgentMarkdown, { content: formula }));
    expect(html).toContain("100.000 * (1 - 0,19) dan 50.000 * 0,15");
    expect(html).toContain("<em");
    expect(html).toContain("catatan penting");
  });

  it("renders inline markdown cleanly without double-escaping Indonesian punctuation", () => {
    const html = renderToStaticMarkup(
      createElement(AgentInlineMarkdown, {
        content: "Margin **5%** (bukan *laba bersih*) — cek `SKU-01` & biaya.",
      }),
    );
    expect(html).toContain("<strong");
    expect(html).toContain("5%");
    expect(html).toContain("<em");
    expect(html).toContain("laba bersih");
    expect(html).toContain("<code");
    expect(html).toContain("SKU-01");
    expect(html).not.toContain("**5%**");
  });
});
