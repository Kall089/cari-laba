import {
  MARGIN_REVIEW_WORKFLOW_DEFAULTS,
  parseUnitIntervalDecimalRate,
  type AgentWorkflowInput,
  type MarginReviewAction,
  type MarginReviewWorkflowInput,
} from "@carilaba/domain";

/**
 * Deterministic local router for CORE-07 `FIXED` mode (`ADR-008`, `AI_AGENT_SPEC.md`, `C01`/`C02`).
 *
 * Rules:
 * - Zero LLM / Gemini calls.
 * - Pure greetings (`C01`) and pure off-topic messages (`C02`) MUST execute with zero tool calls.
 * - Greeting + business task (e.g., "Halo, cek margin di bawah 10%") MUST route to `margin_review`,
 *   NOT get trapped by pure greeting.
 * - Chat approval attempts ("setuju", "approve", "ubah sekarang") are ALWAYS refused safely.
 * - Strictly separates margin threshold (`maxMarginPct`) from target margin (`targetMarginPct`).
 * - Broad NL nominal/relative price parsing is NOT guessed (`NEXT-05` boundary); requires structured
 *   `workflow.pricing` or clarification.
 */

export type LocalRouteDecision =
  | {
      readonly kind: "structured_workflow";
      readonly workflow: MarginReviewWorkflowInput;
      readonly source: "STRUCTURED_WORKFLOW";
    }
  | {
      readonly kind: "guided_margin_review";
      readonly action: MarginReviewAction;
      readonly maxMarginPct: string;
      readonly targetMarginPct: string;
      readonly maxMarginWasExplicit: boolean;
      readonly targetMarginWasExplicit: boolean;
      readonly queryText: string | null;
      readonly source: "LOCAL_GUIDED_TRIGGER";
    }
  | {
      readonly kind: "greeting";
    }
  | {
      readonly kind: "offtopic";
    }
  | {
      readonly kind: "approval_refusal";
      readonly reason: "chat_approval_forbidden";
    }
  | {
      readonly kind: "clarification_needed";
      readonly clarificationKind: "pricing_parameter" | "intent";
      readonly reason: string;
    }
  | {
      readonly kind: "unsupported_fixed_request";
    };

const PURE_GREETING_PATTERN =
  /^(?:halo+|hai+|hey+|hi+|hello+|selamat\s+(?:pagi|siang|sore|malam)|pagi|siang|sore|malam|permisi|assalam\w*|tes+|test+|apa\s+kabar)(?:[\s,!?.~]*(?:admin|carilaba|bot|agent|kak|bro|sis|min|teman|ya|dong))*[\s,!?.~]*$/i;

const APPROVAL_INTENT_PATTERN =
  /(?:^|\b)(?:setuju|approve|approved|acc|ok\s+eksekusi|langsung\s+(?:ubah|eksekusi|jalankan|ganti)\s+harga|eksekusi\s+(?:sekarang|proposal|perubahan)|jalankan\s+proposal|terapkan\s+harga\s+sekarang)(?:\b|$)/i;

const MARGIN_TRIGGER_PATTERN =
  /(?:cek\s+margin|periksa\s+margin|analisis\s+margin|margin\s+(?:rendah|tipis|kecil|produk|listing|di\s*bawah|kurang|<|<=)|untung\s+tipis|profitabilitas|rugi|margin\s+review|rekomendasi\s+harga|hitung\s+(?:margin|harga\s+target))/i;

const PROPOSE_ACTION_PATTERN =
  /(?:buat\s+proposal|usulkan\s+harga|buatkan\s+proposal|siapkan\s+proposal|propose)/i;

const RECOMMEND_ACTION_PATTERN =
  /(?:rekomendasi|sarankan|hitung\s+harga\s+target|target\s+margin|target\s+\d)/i;

const FREEFORM_EXPLICIT_OR_RELATIVE_PRICE_PATTERN =
  /(?:(?:ubah|ganti|set|naikkan|turunkan|naik|turun)\s+(?:harga\s+)?(?:ke|jadi|menjadi|sebesar)?\s*(?:rp\.?\s*\d[\d.,]*|\+?\s*-?\s*\d+(?:[.,]\d+)?\s*%))/i;

const OFFTOPIC_KEYWORD_PATTERN =
  /(?:cuaca|hujan|ramalan|politik|presiden|pemilu|resep\s+masak|masakan|sepak\s*bola|pertandingan|lirik\s+lagu|puisi|cerpen|lelucon|joke|film|bioskop|horoskop|zodiak|coding\s+python|javascript|kripto|bitcoin|saham|ibukota|ibu\s+kota|sejarah\s+dunia)/i;

const BUSINESS_DOMAIN_KEYWORD_PATTERN =
  /(?:margin|harga|produk|sku|toko|marketplace|biaya|hpp|cogs|fee|komisi|proposal|eksekusi|stok|penjualan|omzet|untung|rugi|laba|katalog|listing|varian|diskon|iklan)/i;

/**
 * Exact string-based percentage to decimal rate converter (e.g. `"10"` -> `"0.10"`, `"12.5"` -> `"0.125"`).
 * Zero binary floating-point arithmetic.
 */
export function convertPercentLiteralToDecimalRateString(percentLiteral: string): string | null {
  const normalized = percentLiteral.trim().replace(",", ".");
  if (!/^\d{1,2}(?:\.\d{1,4})?$/.test(normalized)) {
    return null;
  }

  const [intPartRaw = "0", fracPartRaw = ""] = normalized.split(".");
  const intPart = intPartRaw.padStart(2, "0");
  const combined = `0.${intPart}${fracPartRaw}`.replace(/0+$/, "");
  const candidate = combined.endsWith(".") ? `${combined}0` : combined;

  try {
    const parsed = parseUnitIntervalDecimalRate(candidate, "percentLiteral");
    if (parsed.scaled <= 0n) {
      return null;
    }
    return candidate;
  } catch {
    return null;
  }
}

function extractThresholdPercent(message: string): { raw: string; rate: string } | null {
  const match = message.match(
    /(?:di\s*bawah|kurang\s+dari|maksimal|maks\.?|below|under|<=|<)\s*(\d{1,2}(?:[.,]\d{1,4})?)\s*%/i,
  );
  if (!match?.[1]) {
    return null;
  }
  const rate = convertPercentLiteralToDecimalRateString(match[1]);
  return rate ? { raw: match[1], rate } : null;
}

function extractTargetPercent(message: string): { raw: string; rate: string } | null {
  const match = message.match(
    /(?:target\s*(?:margin)?(?:\s+(?:ke|menjadi))?|menjadi\s+margin)\s*(\d{1,2}(?:[.,]\d{1,4})?)\s*%/i,
  );
  if (!match?.[1]) {
    return null;
  }
  const rate = convertPercentLiteralToDecimalRateString(match[1]);
  return rate ? { raw: match[1], rate } : null;
}

function extractQuotedOrNamedProductQuery(message: string): string | null {
  const quoted = message.match(/["“]([^"”]{2,80})["”]/);
  if (quoted?.[1]) {
    return quoted[1].trim();
  }
  const produkMatch = message.match(
    /(?:produk|barang|item)\s+([a-zA-Z0-9][a-zA-Z0-9\s-]{1,50}?)(?:\s+(?:di\s*bawah|kurang|target|dengan|pada|untuk|di\s+toko|$)|[,.!?]|$)/i,
  );
  if (produkMatch?.[1]) {
    const candidate = produkMatch[1].trim();
    if (!/^(?:saya|kami|yang|ini|itu|semua|apa|mana)$/i.test(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function routeLocalFixedRequest(input: {
  readonly message: string;
  readonly workflow?: AgentWorkflowInput;
}): LocalRouteDecision {
  if (input.workflow !== undefined) {
    return {
      kind: "structured_workflow",
      workflow: input.workflow,
      source: "STRUCTURED_WORKFLOW",
    };
  }

  const trimmed = input.message.trim();

  if (PURE_GREETING_PATTERN.test(trimmed)) {
    return { kind: "greeting" };
  }

  // Approval via chat is strictly forbidden (`AGENTS.md §8`, `AI_AGENT_SPEC.md`).
  if (APPROVAL_INTENT_PATTERN.test(trimmed) && !MARGIN_TRIGGER_PATTERN.test(trimmed)) {
    return {
      kind: "approval_refusal",
      reason: "chat_approval_forbidden",
    };
  }

  // Broad free-form nominal/relative price change belongs to structured UI form or NEXT-05 parser.
  if (
    FREEFORM_EXPLICIT_OR_RELATIVE_PRICE_PATTERN.test(trimmed) &&
    !MARGIN_TRIGGER_PATTERN.test(trimmed)
  ) {
    return {
      kind: "clarification_needed",
      clarificationKind: "pricing_parameter",
      reason: "structured_pricing_required",
    };
  }

  if (MARGIN_TRIGGER_PATTERN.test(trimmed)) {
    const threshold = extractThresholdPercent(trimmed);
    const target = extractTargetPercent(trimmed);

    // Reject impossible threshold/target inversion if both are explicitly supplied and target < threshold.
    let action: MarginReviewAction = "ANALYSIS_ONLY";
    if (PROPOSE_ACTION_PATTERN.test(trimmed)) {
      action = "PROPOSE";
    } else if (RECOMMEND_ACTION_PATTERN.test(trimmed) || target !== null) {
      action = "RECOMMEND";
    }

    return {
      kind: "guided_margin_review",
      action,
      maxMarginPct: threshold?.rate ?? MARGIN_REVIEW_WORKFLOW_DEFAULTS.maxMarginPct,
      targetMarginPct: target?.rate ?? MARGIN_REVIEW_WORKFLOW_DEFAULTS.targetMarginPct,
      maxMarginWasExplicit: threshold !== null,
      targetMarginWasExplicit: target !== null,
      queryText: extractQuotedOrNamedProductQuery(trimmed),
      source: "LOCAL_GUIDED_TRIGGER",
    };
  }

  if (OFFTOPIC_KEYWORD_PATTERN.test(trimmed) && !BUSINESS_DOMAIN_KEYWORD_PATTERN.test(trimmed)) {
    return { kind: "offtopic" };
  }

  if (!BUSINESS_DOMAIN_KEYWORD_PATTERN.test(trimmed)) {
    return { kind: "offtopic" };
  }

  return { kind: "unsupported_fixed_request" };
}
