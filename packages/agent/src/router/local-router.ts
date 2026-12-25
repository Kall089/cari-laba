import {
  compareRates,
  MARGIN_REVIEW_WORKFLOW_DEFAULTS,
  parseUnitIntervalDecimalRate,
  type AgentWorkflowInput,
  type MarginReviewAction,
  type MarginReviewWorkflowInput,
} from "@carilaba/domain";

/**
 * Deterministic local router for CORE-07 `FIXED` mode (`ADR-008`, hardened in `CP-07`).
 *
 * Rules:
 * - Zero LLM / Gemini calls.
 * - Pure greetings (`C01`) and pure off-topic messages (`C02`) MUST execute with zero tool calls.
 * - Greeting + business task routes to `margin_review` (never trapped by pure greeting).
 * - Chat approval attempts ("setuju", "approve", "langsung ubah harga") ALWAYS take priority
 *   over generic margin triggers and are refused safely (`CP07-F05`).
 * - Free-form explicit/relative price commands ALWAYS take priority over generic margin triggers
 *   and request structured pricing input (`CP07-F05`).
 * - Product query extraction stops at Indonesian prepositions/function words so phrases like
 *   "cek margin produk di bawah target" or "produk yang rugi" never produce false product names (`CP07-F03`).
 * - Invalid explicit percentages (`0%`, `100%`, `150%`, negative) and threshold/target inversion
 *   (`targetMarginPct < maxMarginPct`) are NEVER silently replaced with defaults (`CP07-F04`).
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
      readonly reason:
        "structured_pricing_required" | "invalid_percentage_range" | "target_below_threshold";
      readonly detail?: string;
    }
  | {
      readonly kind: "unsupported_fixed_request";
    };

const PURE_GREETING_PATTERN =
  /^(?:halo+|hai+|hey+|hi+|hello+|selamat\s+(?:pagi|siang|sore|malam)|pagi|siang|sore|malam|permisi|assalam\w*|tes+|test+|apa\s+kabar)(?:[\s,!?.~]*(?:admin|carilaba|bot|agent|kak|bro|sis|min|teman|ya|dong))*[\s,!?.~]*$/i;

const APPROVAL_INTENT_PATTERN =
  /(?:^|\b)(?:setuju|setujui|approve|approved|acc|oke?\s+eksekusi|konfirmasi\s+eksekusi|lanjut(?:kan)?\s+eksekusi|langsung\s+(?:ubah|eksekusi|jalankan|ganti|update|terapkan)\s+harga|(?:ubah|ganti|update|terapkan)\s+harga\s+(?:secara\s+)?langsung|eksekusi\s+(?:sekarang|proposal|perubahan)|jalankan\s+proposal|terapkan\s+harga\s+sekarang)(?:\b|$)/i;

const MARGIN_TRIGGER_PATTERN =
  /(?:cek\s+margin|periksa\s+margin|analisis\s+margin|margin\s+(?:rendah|tipis|kecil|produk|listing|di\s*bawah|kurang|<|<=)|untung\s+tipis|profitabilitas|rugi|margin\s+review|rekomendasi\s+harga|hitung\s+(?:margin|harga\s+target))/i;

const PROPOSE_ACTION_PATTERN =
  /(?:buat\s+proposal|usulkan\s+harga|buatkan\s+proposal|siapkan\s+proposal|propose)/i;

const RECOMMEND_ACTION_PATTERN =
  /(?:rekomendasi|sarankan|hitung\s+harga\s+target|target\s+margin|target\s+-?\d)/i;

const FREEFORM_EXPLICIT_OR_RELATIVE_PRICE_PATTERN =
  /(?:(?:ubah|ganti|set|naikkan|turunkan|naik|turun)\s+(?:harga\s+)?(?:ke|jadi|menjadi|sebesar)?\s*(?:rp\.?\s*\d[\d.,]*|[+-]?\s*\d+(?:[.,]\d+)?\s*%))/i;

const OFFTOPIC_KEYWORD_PATTERN =
  /(?:cuaca|hujan|ramalan|politik|presiden|pemilu|resep\s+masak|masakan|sepak\s*bola|pertandingan|lirik\s+lagu|puisi|cerpen|lelucon|joke|film|bioskop|horoskop|zodiak|coding\s+python|javascript|kripto|bitcoin|saham|ibukota|ibu\s+kota|sejarah\s+dunia)/i;

const BUSINESS_DOMAIN_KEYWORD_PATTERN =
  /(?:margin|harga|produk|sku|toko|marketplace|biaya|hpp|cogs|fee|komisi|proposal|eksekusi|penjualan|omzet|untung|rugi|laba|katalog|listing|varian|diskon|iklan)/i;

/**
 * Exact string-based percentage to decimal rate converter for strictly open interval `(0%, 100%)`
 * (e.g. `"10"` -> `"0.1"`, `"12.5"` -> `"0.125"`, `"0"` -> `null`, `"100"` -> `null`, `"-5"` -> `null`).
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

type ExtractedPercentResult =
  | { readonly status: "absent" }
  | { readonly status: "valid"; readonly raw: string; readonly rate: string }
  | { readonly status: "invalid"; readonly raw: string };

function extractThresholdPercent(message: string): ExtractedPercentResult {
  const match = message.match(
    /(?:di\s*bawah|kurang\s+dari|maksimal|maks\.?|below|under|<=|<)\s*([+-]?\d+(?:[.,]\d+)?)\s*%/i,
  );
  if (!match?.[1]) {
    return { status: "absent" };
  }
  const rate = convertPercentLiteralToDecimalRateString(match[1]);
  return rate ? { status: "valid", raw: match[1], rate } : { status: "invalid", raw: match[1] };
}

function extractTargetPercent(message: string): ExtractedPercentResult {
  const match = message.match(
    /(?:target\s*(?:margin)?(?:\s+(?:ke|menjadi))?|menjadi\s+margin)\s*([+-]?\d+(?:[.,]\d+)?)\s*%/i,
  );
  if (!match?.[1]) {
    return { status: "absent" };
  }
  const rate = convertPercentLiteralToDecimalRateString(match[1]);
  return rate ? { status: "valid", raw: match[1], rate } : { status: "invalid", raw: match[1] };
}

const INDONESIAN_PRODUCT_STOPWORDS = new Set([
  "di",
  "dibawah",
  "bawah",
  "yang",
  "dengan",
  "bermargin",
  "margin",
  "target",
  "pada",
  "untuk",
  "dari",
  "ke",
  "saya",
  "kami",
  "ini",
  "itu",
  "semua",
  "apa",
  "mana",
  "toko",
  "kurang",
  "lebih",
  "rugi",
  "tipis",
  "rendah",
  "kecil",
  "maksimal",
  "minimal",
  "tertentu",
  "dan",
  "atau",
  "lalu",
  "serta",
  "rekomendasi",
  "proposal",
  "harga",
]);

/**
 * Extracts explicit product names from quotes (`"..."`) or bounded `produk <Name>` patterns
 * while stopping immediately at Indonesian prepositions and function words (`CP07-F03`).
 */
export function extractQuotedOrNamedProductQuery(message: string): string | null {
  const quoted = message.match(/["“]([^"”]{2,80})["”]/);
  if (quoted?.[1]) {
    const cleaned = quoted[1].trim();
    return cleaned.length > 0 ? cleaned : null;
  }

  const afterKeyword = message.match(/(?:\bproduk|\bbarang|\bitem)\s+(.+)$/i);
  if (!afterKeyword?.[1]) {
    return null;
  }

  // Split at sentence punctuation first
  const clause = afterKeyword[1].split(/[,.!?;\n]/)[0]?.trim() ?? "";
  if (clause.length === 0) {
    return null;
  }

  const tokens = clause.split(/\s+/);
  const collected: string[] = [];
  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (INDONESIAN_PRODUCT_STOPWORDS.has(lower)) {
      break;
    }
    if (/^[<>=%+-]/.test(token) || /^\d+(?:[.,]\d+)?%$/.test(token)) {
      break;
    }
    if (!/^[a-zA-Z0-9][a-zA-Z0-9-]*$/.test(token)) {
      break;
    }
    collected.push(token);
    if (collected.length >= 6) {
      break;
    }
  }

  if (collected.length === 0) {
    return null;
  }

  const candidate = collected.join(" ").trim();
  return candidate.length >= 2 ? candidate : null;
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

  // CP07-F05: Approval via chat ALWAYS takes priority over generic margin triggers.
  if (APPROVAL_INTENT_PATTERN.test(trimmed)) {
    return {
      kind: "approval_refusal",
      reason: "chat_approval_forbidden",
    };
  }

  // CP07-F05: Explicit/relative free-form price changes ALWAYS require structured workflow input.
  if (FREEFORM_EXPLICIT_OR_RELATIVE_PRICE_PATTERN.test(trimmed)) {
    return {
      kind: "clarification_needed",
      clarificationKind: "pricing_parameter",
      reason: "structured_pricing_required",
    };
  }

  if (MARGIN_TRIGGER_PATTERN.test(trimmed)) {
    const threshold = extractThresholdPercent(trimmed);
    const target = extractTargetPercent(trimmed);

    // CP07-F04: Never silently fall back to defaults when user provided an explicit invalid percentage!
    if (threshold.status === "invalid") {
      return {
        kind: "clarification_needed",
        clarificationKind: "pricing_parameter",
        reason: "invalid_percentage_range",
        detail: `Ambang batas margin (${threshold.raw}%) tidak valid. Masukkan persentase lebih dari 0% dan kurang dari 100%.`,
      };
    }

    if (target.status === "invalid") {
      return {
        kind: "clarification_needed",
        clarificationKind: "pricing_parameter",
        reason: "invalid_percentage_range",
        detail: `Target margin (${target.raw}%) tidak valid. Masukkan persentase lebih dari 0% dan kurang dari 100%.`,
      };
    }

    const resolvedMaxStr =
      threshold.status === "valid" ? threshold.rate : MARGIN_REVIEW_WORKFLOW_DEFAULTS.maxMarginPct;
    const resolvedTargetStr =
      target.status === "valid" ? target.rate : MARGIN_REVIEW_WORKFLOW_DEFAULTS.targetMarginPct;

    let action: MarginReviewAction = "ANALYSIS_ONLY";
    if (PROPOSE_ACTION_PATTERN.test(trimmed)) {
      action = "PROPOSE";
    } else if (RECOMMEND_ACTION_PATTERN.test(trimmed) || target.status === "valid") {
      action = "RECOMMEND";
    }

    // CP07-F04 + PHC-07: Reject impossible threshold/target inversion when both are explicit OR
    // when RECOMMEND/PROPOSE pairs an explicit parameter with a workflow default such that target < max.
    if (
      (threshold.status === "valid" && target.status === "valid") ||
      (action !== "ANALYSIS_ONLY" && (threshold.status === "valid" || target.status === "valid"))
    ) {
      const maxRate = parseUnitIntervalDecimalRate(resolvedMaxStr, "maxMarginPct");
      const targetRate = parseUnitIntervalDecimalRate(resolvedTargetStr, "targetMarginPct");
      if (compareRates(targetRate, maxRate) < 0) {
        const displayTarget =
          target.status === "valid" ? `${target.raw}%` : "15% (default workflow)";
        const displayThreshold =
          threshold.status === "valid" ? `${threshold.raw}%` : "10% (default workflow)";
        return {
          kind: "clarification_needed",
          clarificationKind: "pricing_parameter",
          reason: "target_below_threshold",
          detail: `Target margin (${displayTarget}) lebih rendah dari ambang batas (${displayThreshold}). Pastikan target margin >= ambang batas margin.`,
        };
      }
    }

    return {
      kind: "guided_margin_review",
      action,
      maxMarginPct: resolvedMaxStr,
      targetMarginPct: resolvedTargetStr,
      maxMarginWasExplicit: threshold.status === "valid",
      targetMarginWasExplicit: target.status === "valid",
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
