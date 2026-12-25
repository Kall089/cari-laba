import {
  formatDecimalRate,
  parseDecimalRate,
  parsePositiveIdrString,
  parseUnitIntervalDecimalRate,
  type RecommendationPricingInputDto,
} from "@carilaba/domain";

import { convertPercentLiteralToDecimalRateString } from "../router/local-router";

/**
 * Pure BigInt / string Indonesian pricing provenance extractor (`CORE-08`, `ADR-009` `DG-CORE-08-C`, `CF06`).
 *
 * Guarantees:
 * - Zero floating-point arithmetic (`Number` / `parseFloat`).
 * - Verifies that every `TARGET_MARGIN`, `EXPLICIT_PRICE`, or `RELATIVE_PRICE` value supplied to
 *   `recommend_price` is traceable to explicit user input (`userMessage` or `workflow.pricing`).
 * - Prevents model-fabricated targets on ambiguous commands like "naikkan harga" (`AM03`) and
 *   separates threshold filters ("di bawah 10%") from target margin ("target 15%") (`AM05`).
 */

function parseScaledIndonesianUnitToIdr(
  integerDigits: string,
  fractionalDigits: string | undefined,
  multiplier: bigint,
): string | null {
  if (!/^\d{1,9}$/.test(integerDigits)) {
    return null;
  }
  const frac = fractionalDigits ?? "";
  if (frac.length > 0 && !/^\d{1,6}$/.test(frac)) {
    return null;
  }
  const scalePower = 10n ** BigInt(frac.length);
  const combinedNumerator = BigInt(`${integerDigits}${frac}`) * multiplier;
  if (combinedNumerator <= 0n || combinedNumerator % scalePower !== 0n) {
    return null;
  }
  const idr = combinedNumerator / scalePower;
  try {
    return parsePositiveIdrString(idr.toString(10), "explicitPrice").toString(10);
  } catch {
    return null;
  }
}

/**
 * Extracts explicit Rupiah nominal mentions from Indonesian user text into a map of
 * canonical positive integer IDR string (`"110000"`) -> matched user span (`"110rb"`).
 */
export function extractExplicitIdrMentions(message: string): ReadonlyMap<string, string> {
  const mentions = new Map<string, string>();
  const register = (canonical: string | null, span: string): void => {
    if (canonical && !mentions.has(canonical)) {
      mentions.set(canonical, span.trim());
    }
  };

  // 1. Millions: "1,2jt", "1.25 juta", "Rp 1,5 jt" (anchored to prevent partial-matching grouped numbers)
  const millionRegex = /(?<![\d.,])(?:rp\.?\s*)?(\d{1,4})(?:[.,](\d{1,6}))?\s*(?:jt|juta)\b/gi;
  for (const match of message.matchAll(millionRegex)) {
    const canonical = parseScaledIndonesianUnitToIdr(match[1] ?? "", match[2], 1_000_000n);
    register(canonical, match[0]);
  }

  // 2. Thousands: "110rb", "110 ribu", "110k", "108,5rb", "Rp 95rb" (anchored against "10.500rb" partial match)
  const thousandRegex = /(?<![\d.,])(?:rp\.?\s*)?(\d{1,6})(?:[.,](\d{1,3}))?\s*(?:rb|ribu|k)\b/gi;
  for (const match of message.matchAll(thousandRegex)) {
    const canonical = parseScaledIndonesianUnitToIdr(match[1] ?? "", match[2], 1_000n);
    register(canonical, match[0]);
  }

  // 3. Explicit Rp prefix: "Rp110.000", "Rp 110000", "rp. 85.500"
  const rpRegex = /\brp\.?\s*(\d{1,3}(?:\.\d{3})+|\d{3,12})\b/gi;
  for (const match of message.matchAll(rpRegex)) {
    const digits = (match[1] ?? "").replace(/\./g, "");
    try {
      const canonical = parsePositiveIdrString(digits, "explicitPrice").toString(10);
      register(canonical, match[0]);
    } catch {
      // Ignore out-of-range literals
    }
  }

  // 4. Dotted Indonesian thousands without Rp prefix: "110.000", "1.250.000"
  const groupedThousandsRegex = /(?<!\d)(\d{1,3}(?:\.\d{3})+)(?!\d)/g;
  for (const match of message.matchAll(groupedThousandsRegex)) {
    const digits = (match[1] ?? "").replace(/\./g, "");
    try {
      const canonical = parsePositiveIdrString(digits, "explicitPrice").toString(10);
      register(canonical, match[0]);
    } catch {
      // Ignore invalid
    }
  }

  // 5. Bare 4+ digit Rupiah numbers following explicit pricing verbs ("ubah harga ke 110000", "jadi 95000")
  const bareVerbPriceRegex =
    /(?:harga\s+(?:ke|jadi|menjadi|sebesar)?|ubah\s+(?:ke|jadi|menjadi)|set\s+(?:ke|jadi)?|jadi|menjadi)\s*(\d{4,12})\b(?!\s*%)/gi;
  for (const match of message.matchAll(bareVerbPriceRegex)) {
    const digits = match[1] ?? "";
    try {
      const canonical = parsePositiveIdrString(digits, "explicitPrice").toString(10);
      register(canonical, match[0]);
    } catch {
      // Ignore
    }
  }

  return mentions;
}

const THRESHOLD_PREFIX_PATTERN =
  /(?:di\s*bawah|kurang\s+dari|maksimal|maks\.?|below|under|<=|<)\s*$/i;
const POSITIVE_RELATIVE_CONTEXT_PATTERN =
  /(?:naik(?:kan)?|tambah(?:kan)?|tingkat(?:kan)?|increase|\+)\s*(?:harga\s+)?(?:sebesar\s+)?$/i;
const NEGATIVE_RELATIVE_CONTEXT_PATTERN =
  /(?:turun(?:kan)?|kurang(?:i|kan)?|potong|diskon|decrease|-)\s*(?:harga\s+)?(?:sebesar\s+)?$/i;

function extractClauseBefore(message: string, matchIndex: number): string {
  const windowStart = Math.max(0, matchIndex - 80);
  const slice = message.slice(windowStart, matchIndex);
  const boundaryMatches = [...slice.matchAll(/(?:[.?!;\n,]|\b(?:lalu|kemudian|dan)\b)/gi)];
  const lastBoundary = boundaryMatches[boundaryMatches.length - 1];
  if (!lastBoundary || lastBoundary.index === undefined) {
    return slice;
  }
  return slice.slice(lastBoundary.index + lastBoundary[0].length);
}

function lastIndexOfRegex(text: string, regex: RegExp): number {
  let last = -1;
  for (const m of text.matchAll(regex)) {
    if (m.index !== undefined) {
      last = m.index;
    }
  }
  return last;
}

function canonicalRateKey(rateStr: string): string | null {
  try {
    return formatDecimalRate(parseDecimalRate(rateStr, "rate"));
  } catch {
    return null;
  }
}

/**
 * Extracts explicit percentage mentions valid as `TARGET_MARGIN` (`(0, 1)`), excluding percentages
 * immediately preceded ONLY by threshold filter phrases (`di bawah 10%`, `< 10%`) or directional
 * price-change clauses (`Naikkan harga Kaos A 10%`) so `AM05` & `PHC-02` never confuse modes.
 */
export function extractExplicitTargetMarginMentions(message: string): ReadonlyMap<string, string> {
  const mentions = new Map<string, string>();
  // Anchored with (?<![\d.,]) so 3-digit percentages like "115%" never partial-match "15%".
  const percentRegex = /(?<![\d.,])([+-]?\d{1,2}(?:[.,]\d{1,4})?)\s*%/g;

  for (const match of message.matchAll(percentRegex)) {
    const rawNum = match[1] ?? "";
    const matchIndex = match.index ?? 0;
    const prefixWindow = message.slice(Math.max(0, matchIndex - 32), matchIndex);
    const clause = extractClauseBefore(message, matchIndex);

    // Explicit +/- sign indicates relative change, not target margin
    if (rawNum.startsWith("+") || rawNum.startsWith("-")) {
      continue;
    }

    // Filter threshold ("di bawah 10%") is NOT a target margin
    if (THRESHOLD_PREFIX_PATTERN.test(prefixWindow)) {
      continue;
    }

    // Descriptive current-margin mentions ("yang marginnya 7%", "margin saat ini 7%",
    // "dengan margin 7% tanpa kata target/jadi/menjadi/naikkan") are NOT target margins (`PHD-08`).
    const hasDescriptiveCurrentMarginCue =
      /(?:yang\s+margin(?:nya)?|margin\s+(?:saat\s+ini|sekarang|awal|eksisting)|bermargin|dengan\s+margin)\s*(?:sebesar\s+)?$/i.test(
        prefixWindow,
      );
    const hasTargetGoalCue =
      /\b(?:target|jadi|menjadi|ke|minimal|min\.?|set|ubah|naik(?:kan)?|tingkat(?:kan)?|turun(?:kan)?|ubah\s+margin)\b/i.test(
        clause,
      );
    if (hasDescriptiveCurrentMarginCue && !hasTargetGoalCue) {
      continue;
    }

    const lastMarginIdx = lastIndexOfRegex(clause, /\b(?:margin|untung|profitabilitas)\b/gi);
    const lastPriceIdx = lastIndexOfRegex(clause, /\bharga\b/gi);
    const hasDirectionalVerb =
      /\b(?:naik(?:kan)?|tambah(?:kan)?|tingkat(?:kan)?|turun(?:kan)?|kurang(?:i|kan)?|potong|diskon|increase|decrease)\b/i.test(
        clause,
      );

    // Clause-level relative price change ("Naikkan harga Kaos A 10%", "Turunkan harga 5%") is NOT target margin
    if (hasDirectionalVerb && lastPriceIdx > lastMarginIdx) {
      continue;
    }

    // Bare adjacent directional verb ("naikkan 10%", "turunkan 5%") without margin qualifier is NOT target margin
    if (
      (POSITIVE_RELATIVE_CONTEXT_PATTERN.test(prefixWindow) ||
        NEGATIVE_RELATIVE_CONTEXT_PATTERN.test(prefixWindow)) &&
      lastMarginIdx === -1
    ) {
      continue;
    }

    const rateStr = convertPercentLiteralToDecimalRateString(rawNum);
    if (!rateStr) {
      continue;
    }
    const key = canonicalRateKey(rateStr);
    if (key && !mentions.has(key)) {
      mentions.set(key, match[0].trim());
    }
  }

  return mentions;
}

/**
 * Extracts explicit signed relative percentage changes (`RELATIVE_PRICE`) from user input:
 * e.g. `"+10%"`, `"-5%"`, `"naikkan harga 10%"`, `"naikkan harga Kaos A 10%"`, `"turunkan harga 5%"`.
 * Rejects margin-target clauses (`"Naikkan margin jadi 15%"`, `"Naikkan untung Kaos jadi 15%"`),
 * 3-digit truncated percentages (`"120%"`), and ambiguous bare `"Naikkan 10%"` (`PHC-02`).
 */
export function extractExplicitRelativeChangeMentions(
  message: string,
): ReadonlyMap<string, string> {
  const mentions = new Map<string, string>();
  // Anchored with (?<![\d.,]) so 3-digit percentages like "120%" never partial-match "20%".
  const percentRegex = /(?<![\d.,])([+-])?\s*(\d{1,2}(?:[.,]\d{1,4})?)\s*%/g;

  for (const match of message.matchAll(percentRegex)) {
    const explicitSign = match[1];
    const absNum = match[2] ?? "";
    const matchIndex = match.index ?? 0;
    const prefixWindow = message.slice(Math.max(0, matchIndex - 40), matchIndex);
    const clause = extractClauseBefore(message, matchIndex);

    const lastMarginIdx = lastIndexOfRegex(clause, /\b(?:margin|untung|profitabilitas)\b/gi);
    const lastPriceIdx = lastIndexOfRegex(clause, /\bharga\b/gi);

    // Never classify margin/profit clauses ("Naikkan margin jadi 15%", "Produk dengan margin -5%")
    // as relative price change (`PHC-02`, `PHD-08`), even when signed, unless a price cue follows margin.
    if (lastMarginIdx >= 0 && lastMarginIdx > lastPriceIdx) {
      continue;
    }

    if (!explicitSign && THRESHOLD_PREFIX_PATTERN.test(prefixWindow)) {
      continue;
    }

    let sign: "+" | "-" | null = null;
    if (explicitSign === "+" || explicitSign === "-") {
      sign = explicitSign;
    } else if (lastPriceIdx >= 0) {
      // Unsigned directional relative changes require explicit "harga" in the clause so ambiguous
      // bare "Naikkan 10%" triggers clarification per BUSINESS_RULES §8.6.
      const lastPosVerb = lastIndexOfRegex(
        clause,
        /\b(?:naik(?:kan)?|tambah(?:kan)?|tingkat(?:kan)?|increase)\b/gi,
      );
      const lastNegVerb = lastIndexOfRegex(
        clause,
        /\b(?:turun(?:kan)?|kurang(?:i|kan)?|potong|diskon|decrease)\b/gi,
      );
      if (lastNegVerb > lastPosVerb) {
        sign = "-";
      } else if (lastPosVerb > lastNegVerb) {
        sign = "+";
      }
    }

    if (!sign) {
      continue;
    }

    const rateStr = convertPercentLiteralToDecimalRateString(absNum);
    if (!rateStr) {
      continue;
    }
    const signedRateStr = sign === "-" ? `-${rateStr}` : rateStr;
    const key = canonicalRateKey(signedRateStr);
    if (key && !mentions.has(key)) {
      mentions.set(key, match[0].trim());
    }
  }

  return mentions;
}

export type RecommendPriceProvenanceCheck =
  | { readonly valid: true; readonly inputSpan: string }
  | { readonly valid: false; readonly reason: string };

/**
 * Verifies that `recommend_price` parameters trace directly to user input (`CF06`, `DG-CORE-08-C`).
 */
export function verifyRecommendPriceProvenance(
  pricing: RecommendationPricingInputDto,
  context: {
    readonly userMessage: string;
    readonly structuredWorkflowPricing?: RecommendationPricingInputDto;
  },
): RecommendPriceProvenanceCheck {
  const wf = context.structuredWorkflowPricing;

  if (pricing.mode === "EXPLICIT_PRICE") {
    let canonicalPrice: string;
    try {
      canonicalPrice = parsePositiveIdrString(pricing.explicitPrice, "explicitPrice").toString(10);
    } catch {
      return { valid: false, reason: "Nominal harga eksplisit tidak valid." };
    }

    if (wf?.mode === "EXPLICIT_PRICE") {
      try {
        if (
          parsePositiveIdrString(wf.explicitPrice, "explicitPrice").toString(10) === canonicalPrice
        ) {
          return { valid: true, inputSpan: `workflow:EXPLICIT_PRICE:${canonicalPrice}` };
        }
      } catch {
        // Fall through to message inspection
      }
    }

    const mentions = extractExplicitIdrMentions(context.userMessage);
    const span = mentions.get(canonicalPrice);
    if (span) {
      return { valid: true, inputSpan: span };
    }
    return {
      valid: false,
      reason:
        "Nominal harga eksplisit tidak ditemukan pada instruksi pemilik. Minta klarifikasi nominal harga terlebih dahulu dan jangan mengarang nominal.",
    };
  }

  if (pricing.mode === "RELATIVE_PRICE") {
    const canonicalRelative = canonicalRateKey(pricing.relativePriceChange);
    if (!canonicalRelative || canonicalRelative === "0") {
      return { valid: false, reason: "Persentase perubahan harga relatif tidak valid." };
    }

    if (wf?.mode === "RELATIVE_PRICE") {
      if (canonicalRateKey(wf.relativePriceChange) === canonicalRelative) {
        return { valid: true, inputSpan: `workflow:RELATIVE_PRICE:${canonicalRelative}` };
      }
    }

    const mentions = extractExplicitRelativeChangeMentions(context.userMessage);
    const span = mentions.get(canonicalRelative);
    if (span) {
      return { valid: true, inputSpan: span };
    }
    return {
      valid: false,
      reason:
        "Persentase perubahan relatif (+%/-%) tidak ditemukan pada instruksi pemilik. Minta klarifikasi persentase kenaikan/penurunan terlebih dahulu.",
    };
  }

  // TARGET_MARGIN
  let canonicalTarget: string;
  try {
    canonicalTarget = formatDecimalRate(
      parseUnitIntervalDecimalRate(pricing.targetMargin, "targetMargin"),
    );
  } catch {
    return { valid: false, reason: "Target margin tidak valid." };
  }

  if (wf?.mode === "TARGET_MARGIN") {
    if (canonicalRateKey(wf.targetMargin) === canonicalTarget) {
      return { valid: true, inputSpan: `workflow:TARGET_MARGIN:${canonicalTarget}` };
    }
  }

  const targetMentions = extractExplicitTargetMarginMentions(context.userMessage);
  const span = targetMentions.get(canonicalTarget);
  if (span) {
    return { valid: true, inputSpan: span };
  }

  return {
    valid: false,
    reason:
      "Persentase target margin tidak disebutkan secara eksplisit oleh pemilik (atau tertukar dengan ambang batas filter). Minta klarifikasi target margin terlebih dahulu.",
  };
}
