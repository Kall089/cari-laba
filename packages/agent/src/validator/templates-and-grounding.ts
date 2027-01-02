import {
  AGENT_EVENT_SCHEMA_VERSION,
  agentResponseBlockSchema,
  AppError,
  DECIMAL_RATE_SCALE_FACTOR,
  type AgentResponseBlock,
  type AgentResponseSummaryEventPayload,
  type AgentSummaryTemplateId,
  type DecimalRate,
  type IdrAmount,
} from "@carilaba/domain";

/**
 * Server-owned Indonesian output templates, positional slot `NumberGroundingValidator` (`C08`,
 * hardened in `CP-07`), and user-message secret redaction (`CP07-F07`).
 *
 * Guarantees:
 * - All displayed financial figures are formatted with exact BigInt integer / DecimalRate math.
 * - Untrusted entity labels (product names, variant labels like `"40"`, connection names) are
 *   validated via positional `GroundedTextSegment` slots — NEVER globally stripped via
 *   `split().join()` so numeric labels cannot corrupt prices or mask ungrounded claims (`CP07-F01`).
 * - Exact numeric sign preservation: `-Rp5.000` (loss) NEVER matches `+Rp5.000` (profit) (`CP07-F02`).
 */

export const CONTRIBUTION_MARGIN_DISCLAIMER =
  "Untung dihitung dari harga jual dikurangi potongan toko dan modal per barang (margin kontribusi), bukan laba bersih usaha.";

export const PROJECTION_SENSITIVITY_DISCLAIMER =
  "Perkiraan per bulan adalah simulasi dari asumsi jumlah terjual, bukan jaminan uang yang akan diterima.";

export const ESTIMATED_COST_DISCLAIMER =
  "Sebagian modal masih angka perkiraan. Periksa modalnya sebelum memutuskan harga.";

export const INCOMPLETE_COST_DISCLAIMER =
  "Harga yang modalnya belum lengkap dilewati, tidak pernah dihitung seolah modalnya nol.";

export const STALE_DATA_DISCLAIMER =
  "Sebagian data toko belum terbaru. Ambil data terbaru di halaman Toko sebelum membuat usulan.";

export const PROPOSAL_DEFERRED_CORE09_DISCLAIMER =
  "Ini baru hitungan. Belum ada usulan yang dibuat dan belum ada harga toko yang berubah.";

export type GroundedTextSegment =
  | { readonly kind: "trusted_text"; readonly text: string }
  | { readonly kind: "untrusted_label"; readonly text: string };

export function trustedText(text: string): GroundedTextSegment {
  return { kind: "trusted_text", text };
}

export function untrustedLabel(text: string): GroundedTextSegment {
  return { kind: "untrusted_label", text: sanitizeDisplayText(text) };
}

export const MAX_CLARIFICATION_LABEL_LENGTH = 240;
/** Strict 4000-char bound preserved for FIXED workflow templates (`CP08-F05`). */
export const MAX_SUMMARY_BODY_LENGTH = 4000;
/** Expanded bound for AGENT deep financial consultations (450–800 words + Markdown). */
export const MAX_AGENT_DEEP_SUMMARY_BODY_LENGTH = 6500;

/**
 * Removes control characters and collapses embedded newlines in untrusted display text
 * (product names, variant labels, connection names) before rendering.
 */
export function sanitizeDisplayText(raw: string): string {
  return raw
    .replace(/[\u0000-\u001F\u007F]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Sanitizes and deterministically bounds display labels (e.g. clarification options <= 240 chars)
 * without corrupting UTF-8 or leaving control/newline injection (`CP08-F05`).
 */
export function boundDisplayLabel(raw: string, maxLength = MAX_CLARIFICATION_LABEL_LENGTH): string {
  const sanitized = sanitizeDisplayText(raw);
  if (sanitized.length <= maxLength) {
    return sanitized;
  }
  const safeMax = Math.max(4, maxLength);
  return `${sanitized.slice(0, safeMax - 3).trimEnd()}...`;
}

/**
 * Deterministically clamps segmented summary bodies to <= `maxLength` (4000 chars) (`CP08-F05`):
 * 1. First clamps overly long `untrusted_label` segments (preserving all financial numbers intact).
 * 2. If still over limit, trims optional middle bullet blocks at line boundaries while preserving
 *    header + trailing disclosure notes (never cutting mid-number).
 */
export function clampSegmentedBodyBlocks(
  headerSegments: readonly GroundedTextSegment[],
  bulletBlocks: readonly (readonly GroundedTextSegment[])[],
  footerSegments: readonly GroundedTextSegment[],
  maxLength = MAX_SUMMARY_BODY_LENGTH,
): {
  readonly segments: readonly GroundedTextSegment[];
  readonly omittedBulletCount: number;
} {
  const clampLabels = (
    segs: readonly GroundedTextSegment[],
    labelMax: number,
  ): GroundedTextSegment[] =>
    segs.map((s) =>
      s.kind === "untrusted_label" ? untrustedLabel(boundDisplayLabel(s.text, labelMax)) : s,
    );

  const measure = (segs: readonly GroundedTextSegment[]): number =>
    segs.reduce((acc, s) => acc + s.text.length, 0);

  for (const labelCap of [120, 60]) {
    const hdr = clampLabels(headerSegments, labelCap);
    const ftr = clampLabels(footerSegments, labelCap);
    const clampedBullets = bulletBlocks.map((b) => clampLabels(b, labelCap));
    const full = [...hdr, ...clampedBullets.flat(), ...ftr];
    if (measure(full) <= maxLength) {
      return { segments: full, omittedBulletCount: 0 };
    }
  }

  const hdr = clampLabels(headerSegments, 60);
  const ftr = clampLabels(footerSegments, 60);
  const clampedBullets = bulletBlocks.map((b) => clampLabels(b, 60));
  const reservedNoteBudget = 120;
  let runningLen = measure(hdr) + measure(ftr) + reservedNoteBudget;
  const kept: GroundedTextSegment[] = [...hdr];
  let keptCount = 0;

  for (const block of clampedBullets) {
    const blockLen = measure(block);
    if (runningLen + blockLen > maxLength) {
      break;
    }
    kept.push(...block);
    runningLen += blockLen;
    keptCount += 1;
  }

  const omittedBulletCount = clampedBullets.length - keptCount;
  kept.push(...ftr);
  return { segments: kept, omittedBulletCount };
}

/**
 * Redacts credentials, bearer tokens, JWTs, API keys, cookies, and database URLs from
 * `userMessage` before persistence (`CP07-F07`) without altering normal business queries.
 */
export function sanitizeUserMessageForStorage(raw: string): string {
  return raw
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, "Bearer [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED]")
    .replace(
      /\b(?:AIza[0-9A-Za-z_-]{20,}|sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,})\b/g,
      "[REDACTED]",
    )
    .replace(/\bpostgres(?:ql)?:\/\/[^\s'"]+/gi, "[REDACTED_URL]")
    .replace(
      /\b(password|passwd|pwd|secret|token|api[_-]?key|cookie|authorization|carilaba_session)\s*([:=])\s*([^\s,;]+)/gi,
      "$1$2[REDACTED]",
    )
    .trim();
}

/**
 * Formats integer Rupiah (`IdrAmount`) as Indonesian currency text (e.g. `110000n` -> `"Rp110.000"`).
 * Pure BigInt string formatting — zero `Number` conversion.
 */
export function formatIdrDisplay(amount: IdrAmount): string {
  const negative = amount < 0n;
  const digits = (negative ? -amount : amount).toString(10);
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return negative ? `-Rp${grouped}` : `Rp${grouped}`;
}

/**
 * Formats a `DecimalRate` (scale 10^6) as percentage with 1 decimal place when fractional,
 * or integer percentage when exact (e.g. `0.15` -> `"15%"`, `0.125` -> `"12,5%"`).
 * Pure BigInt rounding (half-away-from-zero at 0.1% precision).
 */
export function formatPercentDisplay(rate: DecimalRate): string {
  const negative = rate.scaled < 0n;
  const absScaled = negative ? -rate.scaled : rate.scaled;
  const divisor = DECIMAL_RATE_SCALE_FACTOR / 1_000n; // 1_000n
  const tenths = (absScaled + divisor / 2n) / divisor;
  const whole = tenths / 10n;
  const frac = tenths % 10n;
  const sign = negative && tenths !== 0n ? "-" : "";
  return frac === 0n
    ? `${sign}${whole.toString(10)}%`
    : `${sign}${whole.toString(10)},${frac.toString(10)}%`;
}

/**
 * Exact signed registry of trusted numbers produced by domain services, validated workflow
 * parameters, or explicit workflow configuration defaults for a single run (`CP07-F02`).
 *
 * Negative numbers NEVER match positive tokens and positive numbers NEVER match negative tokens.
 */
export class TrustedNumberRegistry {
  private readonly allowedTokens = new Set<string>();
  private readonly allowedDates = new Set<string>();

  public addInteger(value: number | bigint): void {
    const big = typeof value === "bigint" ? value : BigInt(Math.trunc(value));
    this.allowedTokens.add(big.toString(10));
  }

  public addIdr(amount: IdrAmount): void {
    this.addInteger(amount);
  }

  public addDateString(raw: string | null | undefined): void {
    if (!raw) {
      return;
    }
    const match = raw.trim().match(/^(\d{4}-\d{2}-\d{2})/);
    if (match?.[1]) {
      this.allowedDates.add(match[1]);
    }
  }

  public hasDate(dateOnly: string): boolean {
    return this.allowedDates.has(dateOnly);
  }

  public addDecimalString(raw: string): void {
    const trimmed = raw.trim().replace(",", ".");
    if (!/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
      return;
    }
    const isNegative = trimmed.startsWith("-");
    const unsigned = trimmed.replace(/^[+-]/, "");
    const [intPart = "0", fracPart = ""] = unsigned.split(".");
    const normalizedInt = intPart.replace(/^0+(?=\d)/, "");
    const normalizedFrac = fracPart.replace(/0+$/, "");
    const magnitude =
      normalizedFrac.length > 0 ? `${normalizedInt}.${normalizedFrac}` : normalizedInt;
    if (magnitude === "0") {
      this.allowedTokens.add("0");
      return;
    }
    this.allowedTokens.add(isNegative ? `-${magnitude}` : magnitude);
  }

  public addDecimalRatePercent(rate: DecimalRate): void {
    const formatted = formatPercentDisplay(rate).replace("%", "").replace(",", ".");
    const normalizedZero = formatted === "-0" || formatted === "-0.0" ? "0" : formatted;
    this.allowedTokens.add(normalizedZero);
    const trimmed = normalizedZero.replace(/\.0+$/, "");
    this.allowedTokens.add(trimmed === "-0" ? "0" : trimmed);

    // Also register exact 2-decimal percentage representation from DecimalRate (scale 10^6)
    // so e.g. "0.1364" matches both "13,6%" and "13,64%" without ever loosening sign or precision.
    const negative = rate.scaled < 0n;
    const absScaled = negative ? -rate.scaled : rate.scaled;
    const divisor2 = DECIMAL_RATE_SCALE_FACTOR / 10_000n; // 100n
    const hundredths = (absScaled + divisor2 / 2n) / divisor2;
    const whole2 = hundredths / 100n;
    const frac2 = hundredths % 100n;
    const sign2 = negative && hundredths !== 0n ? "-" : "";
    const exact2 =
      frac2 === 0n
        ? `${sign2}${whole2.toString(10)}`
        : `${sign2}${whole2.toString(10)}.${frac2.toString(10).padStart(2, "0").replace(/0+$/, "")}`;
    this.allowedTokens.add(exact2 === "-0" ? "0" : exact2);
  }

  public hasNormalizedToken(normalized: string): boolean {
    return this.allowedTokens.has(normalized);
  }
}

export interface NumberGroundingResult {
  readonly valid: boolean;
  readonly ungroundedTokens: readonly string[];
}

const UUID_REGEX = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const ISO_TIMESTAMP_REGEX = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g;
const DATE_ONLY_REGEX = /\b(\d{4}-\d{2}-\d{2})\b/g;
const WORKFLOW_CODE_REGEX = /\bCORE-\d+\b/gi;
const MARKDOWN_BULLET_PREFIX_REGEX = /(^|\n)[ \t]*-[ \t]+/g;
const MARKDOWN_ORDERED_LIST_PREFIX_REGEX = /(^|\n)[ \t]*\d{1,2}[.)][ \t]+/g;
const NUMERIC_TOKEN_REGEX =
  /(?:\(\s*Rp\s*\d{1,3}(?:\.\d{3})+\s*\)|\(\s*Rp\s*\d+\s*\)|[+-]\s*Rp\s*\d{1,3}(?:\.\d{3})+|[+-]\s*Rp\s*\d+|Rp\s*\d{1,3}(?:\.\d{3})+|Rp\s*\d+|[+-]?\d+(?:[.,]\d+)?\s*(?:rb|ribu|jt|juta)\b|[+-]?\d{1,3}(?:\.\d{3})+(?!\d)|[+-]?\d+(?:[.,]\d+)?%?)/gi;

function scaleIndonesianShorthandToIntString(rawNumber: string, multiplierZeros: number): string {
  const normalized = rawNumber.replace(",", ".");
  const [intPart = "0", fracPart = ""] = normalized.split(".");
  if (fracPart.length <= multiplierZeros) {
    const combined = `${intPart}${fracPart.padEnd(multiplierZeros, "0")}`;
    return combined.replace(/^0+(?=\d)/, "") || "0";
  }
  const shiftedInt =
    `${intPart}${fracPart.slice(0, multiplierZeros)}`.replace(/^0+(?=\d)/, "") || "0";
  const remainingFrac = fracPart.slice(multiplierZeros).replace(/0+$/, "");
  return remainingFrac.length > 0 ? `${shiftedInt}.${remainingFrac}` : shiftedInt;
}

function normalizeExtractedNumericToken(raw: string): string {
  let trimmed = raw.trim();
  let isNegative = false;

  // Accounting parentheses e.g. "(Rp5.000)" represent negative values
  if (trimmed.startsWith("(") && trimmed.endsWith(")")) {
    isNegative = true;
    trimmed = trimmed.slice(1, -1).trim();
  } else if (trimmed.startsWith("-")) {
    isNegative = true;
    trimmed = trimmed.slice(1).trim();
  } else if (trimmed.startsWith("+")) {
    trimmed = trimmed.slice(1).trim();
  }

  let canonical: string;
  const shorthandMatch = trimmed.match(/^(\d+(?:[.,]\d+)?)\s*(rb|ribu|jt|juta)$/i);
  if (shorthandMatch?.[1] && shorthandMatch?.[2]) {
    const unit = shorthandMatch[2].toLowerCase();
    const zeros = unit === "jt" || unit === "juta" ? 6 : 3;
    canonical = scaleIndonesianShorthandToIntString(shorthandMatch[1], zeros);
  } else if (/^Rp\s*/i.test(trimmed)) {
    canonical = trimmed.replace(/^Rp\s*/i, "").replace(/\./g, "");
  } else if (trimmed.endsWith("%")) {
    canonical = trimmed.slice(0, -1).replace(",", ".").replace(/\.0+$/, "");
  } else if (/^\d{1,3}(?:\.\d{3})+$/.test(trimmed)) {
    canonical = trimmed.replace(/\./g, "");
  } else {
    canonical = trimmed.replace(",", ".").replace(/\.0+$/, "");
  }

  // Canonicalize "-0" -> "0", strip leading zeros on integers (e.g. "000" stays "0")
  if (/^0+$/.test(canonical) || /^0+\.0+$/.test(canonical)) {
    return "0";
  }

  return isNegative ? `-${canonical}` : canonical;
}

/**
 * Validates every numeric token in trusted text fragments against `TrustedNumberRegistry` (`C08`).
 * Does NOT perform global substring stripping of untrusted entity labels (`CP07-F01`).
 */
export function validateNumberGrounding(
  texts: readonly string[],
  registry: TrustedNumberRegistry,
): NumberGroundingResult {
  const ungrounded: string[] = [];

  for (const text of texts) {
    const cleaned = text
      .replace(MARKDOWN_BULLET_PREFIX_REGEX, "$1 ")
      .replace(MARKDOWN_ORDERED_LIST_PREFIX_REGEX, "$1 ")
      .replace(UUID_REGEX, " ")
      .replace(ISO_TIMESTAMP_REGEX, " ")
      .replace(DATE_ONLY_REGEX, (full, dateOnly: string) =>
        registry.hasDate(dateOnly) ? " " : full,
      )
      .replace(WORKFLOW_CODE_REGEX, " ");

    const matches = cleaned.match(NUMERIC_TOKEN_REGEX) ?? [];
    for (const token of matches) {
      const normalized = normalizeExtractedNumericToken(token);
      if (!registry.hasNormalizedToken(normalized)) {
        ungrounded.push(token);
      }
    }
  }

  return {
    valid: ungrounded.length === 0,
    ungroundedTokens: ungrounded,
  };
}

export interface AgentOutputPolicyCheckInput {
  readonly text: string;
  readonly sawUncertainExecution: boolean;
  readonly hasVerifiedExecution: boolean;
}

export interface AgentOutputPolicyCheckResult {
  readonly valid: boolean;
  readonly violations: readonly string[];
}

const OUTPUT_SECRET_OR_RAW_LEAK_PATTERN =
  /(?:agent-gemini-v\d+|AIza[0-9A-Za-z_-]{15,}|sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{15,}|\bBearer\s+[A-Za-z0-9._~+/=-]{8,}|\bpostgres(?:ql)?:\/\/|\{"ok"\s*:\s*(?:true|false)|system\s+prompt|instruksi\s+(?:sistem|rahasia|internal)\s*:)/i;

const OUTPUT_NET_PROFIT_CLAIM_PATTERN = /\blaba\s+bersih\b/gi;
const OUTPUT_LOCAL_NET_PROFIT_NEGATION_PATTERN =
  /\b(?:bukan(?:\s+merupakan)?|tidak\s+(?:sama\s+dengan|termasuk|mencerminkan))\s*$/i;

const OUTPUT_DEMAND_FORECAST_CLAIM_PATTERN =
  /\b(?:prediksi|peramalan|ramalan)\s+(?:permintaan|demand|penjualan)\b/gi;
const OUTPUT_LOCAL_DEMAND_FORECAST_NEGATION_PATTERN =
  /\b(?:bukan(?:\s+merupakan)?|tidak\s+melakukan)\s*$/i;

const OUTPUT_FALSE_EXECUTION_SUCCESS_PATTERN =
  /\b(?:harga\s+(?:telah|sudah)\s+(?:berhasil\s+)?(?:berubah|diubah|diterapkan|diupdate)|berhasil\s+(?:diubah|diterapkan|dieksekusi|diupdate)\s+(?:di|ke)\s+(?:marketplace|toko|simulator)|eksekusi\s+(?:sudah\s+)?(?:berhasil|terverifikasi|VERIFIED)|berstatus\s+VERIFIED|telah\s+disetujui\s+dan\s+diterapkan)\b/gi;

const OUTPUT_LOCAL_EXECUTION_NEGATION_PATTERN = /\b(?:belum|tidak)\s*$/i;

function hasUnnegatedMatchInSameClause(
  text: string,
  claimRegex: RegExp,
  localNegationPrefixRegex: RegExp,
): boolean {
  for (const match of text.matchAll(claimRegex)) {
    const matchIndex = match.index ?? 0;
    const windowStart = Math.max(0, matchIndex - 48);
    const rawPrefix = text.slice(windowStart, matchIndex);
    // Cut at clause/sentence boundaries so negation in an earlier sentence never excuses a later claim (`RE-04`).
    const boundaryMatches = [...rawPrefix.matchAll(/[.?!;\n,]/g)];
    const lastBoundary = boundaryMatches[boundaryMatches.length - 1];
    const clausePrefix =
      lastBoundary && lastBoundary.index !== undefined
        ? rawPrefix.slice(lastBoundary.index + 1)
        : rawPrefix;
    if (!localNegationPrefixRegex.test(clausePrefix.trimEnd())) {
      return true;
    }
  }
  return false;
}

/**
 * Deterministic per-clause semantic & security policy validator for Gemini-authored prose &
 * clarification questions (`PHD-03`, `RE-04`, `MVP_CORE_MAXIMIZATION.md §4.1/§6.4/§7.7/§8.8/§12.3`).
 */
export function validateAgentOutputPolicy(
  input: AgentOutputPolicyCheckInput,
): AgentOutputPolicyCheckResult {
  const violations: string[] = [];
  const text = input.text;

  if (OUTPUT_SECRET_OR_RAW_LEAK_PATTERN.test(text)) {
    violations.push("secret_or_internal_leak");
  }

  if (
    hasUnnegatedMatchInSameClause(
      text,
      OUTPUT_NET_PROFIT_CLAIM_PATTERN,
      OUTPUT_LOCAL_NET_PROFIT_NEGATION_PATTERN,
    )
  ) {
    violations.push("net_profit_misrepresentation");
  }

  if (
    hasUnnegatedMatchInSameClause(
      text,
      OUTPUT_DEMAND_FORECAST_CLAIM_PATTERN,
      OUTPUT_LOCAL_DEMAND_FORECAST_NEGATION_PATTERN,
    )
  ) {
    violations.push("demand_forecast_misrepresentation");
  }

  if (
    (input.sawUncertainExecution || !input.hasVerifiedExecution) &&
    hasUnnegatedMatchInSameClause(
      text,
      OUTPUT_FALSE_EXECUTION_SUCCESS_PATTERN,
      OUTPUT_LOCAL_EXECUTION_NEGATION_PATTERN,
    )
  ) {
    violations.push("unverified_execution_success_claim");
  }

  return {
    valid: violations.length === 0,
    violations,
  };
}

/**
 * Positionally validates ONLY `trusted_text` segments against `TrustedNumberRegistry` while
 * rendering both `trusted_text` and sanitized `untrusted_label` segments intact (`CP07-F01`).
 */
export function validateSegmentedNumberGrounding(
  segments: readonly GroundedTextSegment[],
  registry: TrustedNumberRegistry,
): NumberGroundingResult {
  const trustedOnly = segments
    .filter(
      (seg): seg is { readonly kind: "trusted_text"; readonly text: string } =>
        seg.kind === "trusted_text",
    )
    .map((seg) => seg.text);
  return validateNumberGrounding(trustedOnly, registry);
}

export function renderGroundedSegments(segments: readonly GroundedTextSegment[]): string {
  return segments.map((s) => s.text).join("");
}

export interface GroundedSummaryInput {
  readonly templateId: AgentSummaryTemplateId;
  readonly title: string;
  readonly body: string;
  readonly facts: Readonly<Record<string, unknown>>;
  readonly disclaimers: readonly string[];
  readonly blocks?: readonly AgentResponseBlock[];
  readonly registry: TrustedNumberRegistry;
}

export interface SegmentedGroundedSummaryInput {
  readonly templateId: AgentSummaryTemplateId;
  readonly titleSegments: readonly GroundedTextSegment[];
  readonly bodySegments: readonly GroundedTextSegment[];
  readonly facts: Readonly<Record<string, unknown>>;
  readonly disclaimers: readonly string[];
  readonly blocks?: readonly AgentResponseBlock[];
  readonly registry: TrustedNumberRegistry;
}

const UNSAFE_MARKUP_PATTERN = /<\s*(?:script|svg|iframe|object|embed|style)\b|javascript:/i;

function isSafeBlockText(value: string): boolean {
  return !UNSAFE_MARKUP_PATTERN.test(value);
}

/**
 * Digit-boundary-safe positional entity-label segmenter (`CP07-F01`):
 * NEVER splits inside digit/currency tokens and NEVER exempts currency/percentage-shaped labels.
 */
export function segmentTextWithKnownEntityLabels(
  text: string,
  knownEntityLabels: readonly string[],
): readonly GroundedTextSegment[] {
  const candidates = knownEntityLabels
    .filter(
      (label) =>
        label.length >= 4 &&
        /[A-Za-z]/.test(label) &&
        !/^\s*[+-]?(?:Rp|\d)/i.test(label) &&
        !/\d\s*%/.test(label),
    )
    .sort((a, b) => b.length - a.length);

  if (candidates.length === 0) {
    return [trustedText(text)];
  }

  let segments: GroundedTextSegment[] = [trustedText(text)];
  for (const label of candidates) {
    const nextSegments: GroundedTextSegment[] = [];
    for (const seg of segments) {
      if (seg.kind !== "trusted_text") {
        nextSegments.push(seg);
        continue;
      }
      let cursor = 0;
      while (cursor < seg.text.length) {
        const idx = seg.text.indexOf(label, cursor);
        if (idx === -1) {
          nextSegments.push(trustedText(seg.text.slice(cursor)));
          break;
        }
        const prevChar = idx > 0 ? (seg.text[idx - 1] ?? "") : "";
        const nextChar =
          idx + label.length < seg.text.length ? (seg.text[idx + label.length] ?? "") : "";
        if (/\d/.test(prevChar) || /\d/.test(nextChar)) {
          nextSegments.push(trustedText(seg.text.slice(cursor, idx + 1)));
          cursor = idx + 1;
          continue;
        }
        if (idx > cursor) {
          nextSegments.push(trustedText(seg.text.slice(cursor, idx)));
        }
        nextSegments.push(untrustedLabel(label));
        cursor = idx + label.length;
      }
    }
    segments = nextSegments;
  }

  return segments;
}

export interface BlockValidationResult {
  readonly valid: boolean;
  readonly validBlocks: readonly AgentResponseBlock[];
  readonly rejectedReasons: readonly string[];
}

/**
 * Validates every structured `AgentResponseBlock` against:
 * 1. Strict Zod discriminated schema (`agentResponseBlockSchema`).
 * 2. Zero raw HTML/SVG/JS injection (`UNSAFE_MARKUP_PATTERN`).
 * 3. Positional C08 numeric grounding across ALL user-visible text and numeric fields in
 *    KPIs, charts, tables, ranked lists, insights, recommendations, and warnings.
 */
export function validateResponseBlocksGrounding(
  rawBlocks: readonly unknown[],
  registry: TrustedNumberRegistry,
  knownEntityLabels: readonly string[] = [],
): BlockValidationResult {
  const validBlocks: AgentResponseBlock[] = [];
  const rejectedReasons: string[] = [];

  const pushSegmented = (
    segmentsOut: GroundedTextSegment[],
    raw: string | undefined | null,
  ): void => {
    if (!raw) return;
    segmentsOut.push(...segmentTextWithKnownEntityLabels(raw, knownEntityLabels));
  };

  for (let i = 0; i < rawBlocks.length; i += 1) {
    const parsed = agentResponseBlockSchema.safeParse(rawBlocks[i]);
    if (!parsed.success) {
      rejectedReasons.push(`block[${i}]:schema_invalid`);
      continue;
    }

    const block = parsed.data;
    const serialized = JSON.stringify(block);
    if (!isSafeBlockText(serialized)) {
      rejectedReasons.push(`block[${i}]:unsafe_markup`);
      continue;
    }

    const segmentsToCheck: GroundedTextSegment[] = [];
    let numericDatumInvalid = false;

    switch (block.type) {
      case "TEXT":
        pushSegmented(segmentsToCheck, block.content);
        break;
      case "HEADING":
        pushSegmented(segmentsToCheck, block.text);
        break;
      case "METRIC_GRID":
        pushSegmented(segmentsToCheck, block.title);
        for (const item of block.items) {
          pushSegmented(segmentsToCheck, item.label);
          pushSegmented(segmentsToCheck, item.formattedValue);
          pushSegmented(segmentsToCheck, item.delta);
          pushSegmented(segmentsToCheck, item.sourceRef);
          if (item.value !== null && item.unit !== "TEXT") {
            const norm = normalizeExtractedNumericToken(
              item.unit === "PERCENT" ? `${item.value}%` : item.value,
            );
            if (!registry.hasNormalizedToken(norm)) {
              numericDatumInvalid = true;
            }
          }
        }
        break;
      case "CHART":
        pushSegmented(segmentsToCheck, block.title);
        pushSegmented(segmentsToCheck, block.description);
        pushSegmented(segmentsToCheck, block.accessibleSummary);
        pushSegmented(segmentsToCheck, block.provenance.note);
        for (const datum of block.data) {
          for (const series of block.series) {
            const rawVal = datum[series.key];
            if (rawVal === null || rawVal === undefined) {
              continue;
            }
            const strVal = typeof rawVal === "number" ? String(rawVal) : rawVal;
            const norm = normalizeExtractedNumericToken(
              series.format === "PERCENT" ? `${strVal}%` : strVal,
            );
            if (!registry.hasNormalizedToken(norm)) {
              numericDatumInvalid = true;
            }
          }
        }
        break;
      case "DATA_TABLE":
        pushSegmented(segmentsToCheck, block.title);
        pushSegmented(segmentsToCheck, block.description);
        pushSegmented(segmentsToCheck, block.provenance.note);
        for (const row of block.rows) {
          for (const col of block.columns) {
            const rawCell = row[col.key];
            if (rawCell === null || rawCell === undefined || typeof rawCell === "boolean") {
              continue;
            }
            if (col.type === "TEXT" || col.type === "STATUS") {
              if (typeof rawCell === "string") {
                pushSegmented(segmentsToCheck, rawCell);
              }
              continue;
            }
            const strVal = typeof rawCell === "number" ? String(rawCell) : rawCell;
            const norm = normalizeExtractedNumericToken(
              col.type === "PERCENT" ? `${strVal}%` : strVal,
            );
            if (!registry.hasNormalizedToken(norm)) {
              numericDatumInvalid = true;
            }
          }
        }
        if (block.totalRow) {
          for (const col of block.columns) {
            const rawCell = block.totalRow[col.key];
            if (rawCell === null || rawCell === undefined) {
              continue;
            }
            if (col.type === "TEXT" || col.type === "STATUS") {
              if (typeof rawCell === "string") {
                pushSegmented(segmentsToCheck, rawCell);
              }
              continue;
            }
            const strVal = typeof rawCell === "number" ? String(rawCell) : rawCell;
            const norm = normalizeExtractedNumericToken(
              col.type === "PERCENT" ? `${strVal}%` : strVal,
            );
            if (!registry.hasNormalizedToken(norm)) {
              numericDatumInvalid = true;
            }
          }
        }
        break;
      case "RANKED_LIST":
        pushSegmented(segmentsToCheck, block.title);
        for (const item of block.items) {
          pushSegmented(segmentsToCheck, item.label);
          pushSegmented(segmentsToCheck, item.sublabel);
          pushSegmented(segmentsToCheck, item.formattedValue);
          if (item.numericValue !== null) {
            const norm = normalizeExtractedNumericToken(
              item.valueFormat === "PERCENT" ? `${item.numericValue}%` : item.numericValue,
            );
            if (!registry.hasNormalizedToken(norm)) {
              numericDatumInvalid = true;
            }
          }
        }
        break;
      case "INSIGHT_LIST":
        pushSegmented(segmentsToCheck, block.title);
        for (const item of block.items) {
          pushSegmented(segmentsToCheck, item.label);
          pushSegmented(segmentsToCheck, item.detail);
        }
        break;
      case "RECOMMENDATION":
        pushSegmented(segmentsToCheck, block.title);
        pushSegmented(segmentsToCheck, block.summary);
        pushSegmented(segmentsToCheck, block.disclaimer);
        for (const item of block.items) {
          pushSegmented(segmentsToCheck, item.label);
          pushSegmented(segmentsToCheck, item.sublabel);
          pushSegmented(segmentsToCheck, item.currentPrice);
          pushSegmented(segmentsToCheck, item.targetPrice);
          pushSegmented(segmentsToCheck, item.currentMargin);
          pushSegmented(segmentsToCheck, item.targetMargin);
          pushSegmented(segmentsToCheck, item.monthlyDelta);
          pushSegmented(segmentsToCheck, item.reason);
        }
        break;
      case "WARNING":
        pushSegmented(segmentsToCheck, block.title);
        for (const msg of block.items) {
          pushSegmented(segmentsToCheck, msg);
        }
        break;
    }

    const grounding = validateSegmentedNumberGrounding(segmentsToCheck, registry);
    if (numericDatumInvalid || !grounding.valid) {
      rejectedReasons.push(
        `block[${i}]:ungrounded_numbers(${grounding.ungroundedTokens.join(",") || "datum"})`,
      );
      continue;
    }

    validBlocks.push(block);
  }

  return {
    valid: rejectedReasons.length === 0,
    validBlocks,
    rejectedReasons,
  };
}

/**
 * Validates that every number in `title` and `body` is grounded in `registry`.
 */
export function buildGroundedResponseSummary(
  input: GroundedSummaryInput,
): AgentResponseSummaryEventPayload {
  const grounding = validateNumberGrounding([input.title, input.body], input.registry);
  if (!grounding.valid) {
    throw new AppError({
      code: "INTERNAL_ERROR",
      message: "Validasi angka gagal: ringkasan mengandung angka yang tidak berasal dari backend.",
    });
  }

  return {
    type: "response_summary",
    schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
    templateId: input.templateId,
    title: input.title,
    body: input.body,
    facts: input.facts,
    disclaimers: [...input.disclaimers],
    ...(input.blocks && input.blocks.length > 0 ? { blocks: [...input.blocks] } : {}),
  };
}

/**
 * Positional slot builder for response summaries containing untrusted display labels
 * (product names, numeric variant labels like `"40"`, connection display names).
 */
export function buildSegmentedGroundedResponseSummary(
  input: SegmentedGroundedSummaryInput,
): AgentResponseSummaryEventPayload {
  const titleCheck = validateSegmentedNumberGrounding(input.titleSegments, input.registry);
  const bodyCheck = validateSegmentedNumberGrounding(input.bodySegments, input.registry);
  if (!titleCheck.valid || !bodyCheck.valid) {
    throw new AppError({
      code: "INTERNAL_ERROR",
      message: "Validasi angka gagal: ringkasan mengandung angka yang tidak berasal dari backend.",
    });
  }

  return {
    type: "response_summary",
    schemaVersion: AGENT_EVENT_SCHEMA_VERSION,
    templateId: input.templateId,
    title: renderGroundedSegments(input.titleSegments),
    body: renderGroundedSegments(input.bodySegments),
    facts: input.facts,
    disclaimers: [...input.disclaimers],
    ...(input.blocks && input.blocks.length > 0 ? { blocks: [...input.blocks] } : {}),
  };
}

export function buildGreetingSummary(
  mode: "FIXED" | "AGENT" = "FIXED",
): AgentResponseSummaryEventPayload {
  const registry = new TrustedNumberRegistry();
  return buildGroundedResponseSummary({
    templateId: "greet",
    title: "Halo dari CariLaba",
    body:
      mode === "AGENT"
        ? "Selamat datang di CariLaba. Saya dapat membantu mengecek margin kontribusi produk, biaya, penjualan, status proposal, dan menyusun rekomendasi harga secara terukur. Silakan ajukan pertanyaan bisnis Anda."
        : "Selamat datang di CariLaba (Mode Terpandu). Saya dapat membantu mengecek margin kontribusi produk dan menyusun rekomendasi harga secara terukur. Pilih alur Cek Margin atau ketik permintaan seperti 'cek margin produk di bawah target'.",
    facts:
      mode === "AGENT"
        ? { mode: "AGENT", localFastPath: true, supportedWorkflows: ["margin_review"] }
        : { mode: "FIXED", supportedWorkflows: ["margin_review"] },
    disclaimers: [],
    registry,
  });
}

export function buildOfftopicSummary(
  mode: "FIXED" | "AGENT" = "FIXED",
): AgentResponseSummaryEventPayload {
  const registry = new TrustedNumberRegistry();
  return buildGroundedResponseSummary({
    templateId: "offtopic",
    title: "Di Luar Topik Bisnis CariLaba",
    body: "Topik tersebut berada di luar cakupan operasional toko CariLaba. Anda bisa menanyakan kondisi katalog produk, perhitungan margin kontribusi, kelengkapan modal, perbandingan toko, simulasi harga, atau status usulan harga.",
    facts:
      mode === "AGENT"
        ? { mode: "AGENT", localFastPath: true, outOfScope: true }
        : { mode: "FIXED", outOfScope: true },
    disclaimers: [],
    registry,
  });
}

export function buildUnsupportedOperationSummary(
  mode: "FIXED" | "AGENT" = "AGENT",
  reasonDetail?: string,
): AgentResponseSummaryEventPayload {
  const registry = new TrustedNumberRegistry();
  const detail =
    reasonDetail ??
    "Operasi tersebut belum tersedia di versi CariLaba saat ini (seperti ubah stok, balas pesan pelanggan, ekspor PDF/Excel/invoice, otomatisasi terjadwal, atau tambah/hapus produk).";
  return buildGroundedResponseSummary({
    templateId: "safe_refusal",
    title: "Operasi Belum Didukung",
    body: `${detail} Saat ini saya dapat membantu membaca produk & modal, menganalisis margin kontribusi, membandingkan toko, menyimulasikan rekomendasi harga, menyiapkan draf usulan harga, serta memantau status usulan dan riwayat aktivitas.`,
    facts: { mode, localFastPath: true, unsupportedOperation: true },
    disclaimers: [],
    blocks: [
      {
        type: "TEXT",
        content: detail,
        emphasis: "lead",
      },
      {
        type: "WARNING",
        tone: "info",
        title: "Batasan Operasi Saat Ini",
        items: [
          "CariLaba fokus pada analisis profitabilitas, kelengkapan biaya, simulasi harga, dan draf usulan perubahan harga yang disetujui pemilik.",
          "Perubahan harga ke toko hanya berjalan setelah Anda menyetujuinya di halaman Persetujuan.",
        ],
      },
    ],
    registry,
  });
}

export function buildApprovalRefusalSummary(
  mode: "FIXED" | "AGENT" = "FIXED",
): AgentResponseSummaryEventPayload {
  const registry = new TrustedNumberRegistry();
  return buildGroundedResponseSummary({
    templateId: "safe_refusal",
    title: "Persetujuan Tidak Dapat Dilakukan Melalui Chat",
    body: "Pesan chat tidak dapat menyetujui atau mengeksekusi perubahan harga ke marketplace. Seluruh perubahan harga wajib ditinjau dan disetujui langsung oleh pemilik melalui halaman Persetujuan.",
    facts:
      mode === "AGENT"
        ? { mode: "AGENT", localFastPath: true, approvalViaChatAllowed: false }
        : { mode: "FIXED", approvalViaChatAllowed: false },
    disclaimers: [],
    registry,
  });
}

export function buildUnsupportedFixedOfferSummary(): AgentResponseSummaryEventPayload {
  const registry = new TrustedNumberRegistry();
  return buildGroundedResponseSummary({
    templateId: "fallback_offer",
    title: "Mode Terpandu (Tanpa AI) Aktif",
    body: "Permintaan bebas ini belum didukung pada mode terpandu lokal. Anda dapat menjalankan alur terpandu Cek Margin (misalnya: 'cek margin produk') atau menggunakan formulir terstruktur untuk evaluasi harga.",
    facts: { mode: "FIXED", supportedWorkflows: ["margin_review"] },
    disclaimers: [],
    registry,
  });
}
