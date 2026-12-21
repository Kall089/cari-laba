import {
  AGENT_EVENT_SCHEMA_VERSION,
  AppError,
  DECIMAL_RATE_SCALE_FACTOR,
  type AgentResponseSummaryEventPayload,
  type AgentSummaryTemplateId,
  type DecimalRate,
  type IdrAmount,
} from "@carilaba/domain";

/**
 * Server-owned Indonesian output templates and deterministic `NumberGroundingValidator` (`C08`).
 *
 * Guarantees:
 * - All displayed financial figures are formatted with exact BigInt integer / DecimalRate math
 *   (zero binary floating-point rounding drift).
 * - Every numeric token rendered inside `title` and `body` is checked against the run's trusted
 *   numeric ground-truth registry (tool/domain outputs, validated parameters, or explicit workflow defaults).
 * - Any ungrounded number fails closed to a guaranteed-grounded safe template — never leaks
 *   fabricated currency or percentage values.
 */

export const CONTRIBUTION_MARGIN_DISCLAIMER =
  "Margin kontribusi dihitung dari harga jual dikurangi fee marketplace dan biaya produk per unit, bukan laba bersih usaha.";

export const PROJECTION_SENSITIVITY_DISCLAIMER =
  "Proyeksi dampak bulanan bersifat simulasi sensitivitas berbasis asumsi volume, bukan jaminan realisasi keuntungan atau peramalan permintaan.";

export const ESTIMATED_COST_DISCLAIMER =
  "Satu atau lebih produk menggunakan biaya berstatus ESTIMATED (perkiraan); tinjau asumsi biaya sebelum menetapkan harga.";

export const INCOMPLETE_COST_DISCLAIMER =
  "Listing dengan biaya wajib belum lengkap (INCOMPLETE) dilewati dan tidak pernah dihitung sebagai biaya Rp0.";

export const PROPOSAL_DEFERRED_CORE09_DISCLAIMER =
  "Pembuatan draf proposal otomatis belum aktif pada fase ini (menunggu integrasi CORE-09); belum ada proposal atau perubahan harga eksternal yang dibuat.";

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
  // Convert ratio (scale 10^6) to tenths of a percent (scale 10^3): multiply by 1000, divide by 10^6
  // => divide absScaled by 1000 with half-up rounding.
  const divisor = DECIMAL_RATE_SCALE_FACTOR / 1_000n; // 1_000n
  const tenths = (absScaled + divisor / 2n) / divisor;
  const whole = tenths / 10n;
  const frac = tenths % 10n;
  const sign = negative ? "-" : "";
  return frac === 0n
    ? `${sign}${whole.toString(10)}%`
    : `${sign}${whole.toString(10)},${frac.toString(10)}%`;
}

/**
 * Registry of trusted numbers produced by domain services, validated workflow parameters,
 * or explicit workflow configuration defaults for a single run.
 */
export class TrustedNumberRegistry {
  private readonly allowedTokens = new Set<string>();

  public addInteger(value: number | bigint): void {
    const big = typeof value === "bigint" ? value : BigInt(Math.trunc(value));
    const abs = big < 0n ? -big : big;
    const raw = abs.toString(10);
    this.allowedTokens.add(raw);
    if (big < 0n) {
      this.allowedTokens.add(`-${raw}`);
    }
  }

  public addIdr(amount: IdrAmount): void {
    this.addInteger(amount);
  }

  public addDecimalRatePercent(rate: DecimalRate): void {
    const formatted = formatPercentDisplay(rate).replace("%", "").replace(",", ".");
    this.allowedTokens.add(formatted);
    if (formatted.startsWith("-")) {
      this.allowedTokens.add(formatted.slice(1));
    }
    const numWithoutTrailing = formatted.replace(/\.0+$/, "");
    this.allowedTokens.add(numWithoutTrailing);
    if (numWithoutTrailing.startsWith("-")) {
      this.allowedTokens.add(numWithoutTrailing.slice(1));
    }
  }

  public hasNormalizedToken(normalized: string): boolean {
    if (this.allowedTokens.has(normalized)) {
      return true;
    }
    if (normalized.startsWith("-")) {
      return this.allowedTokens.has(normalized.slice(1));
    }
    return false;
  }
}

export interface NumberGroundingResult {
  readonly valid: boolean;
  readonly ungroundedTokens: readonly string[];
}

const UUID_REGEX = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const ISO_TIMESTAMP_REGEX = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g;
const WORKFLOW_CODE_REGEX = /\bCORE-\d+\b/gi;
const NUMERIC_TOKEN_REGEX =
  /(?:-?Rp\s*\d{1,3}(?:\.\d{3})+|-?Rp\s*\d+|-?\d{1,3}(?:\.\d{3})+(?!\d)|-?\d+(?:[.,]\d+)?%?)/g;

function normalizeExtractedNumericToken(raw: string): string {
  const trimmed = raw.trim();
  const isNegative = trimmed.startsWith("-");
  const unsigned = isNegative ? trimmed.slice(1) : trimmed;

  if (/^Rp\s*/i.test(unsigned)) {
    const digits = unsigned.replace(/^Rp\s*/i, "").replace(/\./g, "");
    return isNegative ? `-${digits}` : digits;
  }

  if (unsigned.endsWith("%")) {
    const pct = unsigned.slice(0, -1).replace(",", ".").replace(/\.0+$/, "");
    return isNegative ? `-${pct}` : pct;
  }

  if (/^\d{1,3}(?:\.\d{3})+$/.test(unsigned)) {
    const digits = unsigned.replace(/\./g, "");
    return isNegative ? `-${digits}` : digits;
  }

  const decimal = unsigned.replace(",", ".").replace(/\.0+$/, "");
  return isNegative ? `-${decimal}` : decimal;
}

/**
 * Extracts all financial/numeric claims from rendered text (ignoring UUIDs, ISO timestamps,
 * and document codes like `CORE-09`) and validates each against `TrustedNumberRegistry` (`C08`).
 */
export function validateNumberGrounding(
  texts: readonly string[],
  registry: TrustedNumberRegistry,
  trustedEntityLabels: readonly string[] = [],
): NumberGroundingResult {
  const ungrounded: string[] = [];
  const sortedLabels = [...trustedEntityLabels]
    .filter((label) => label.length > 0)
    .sort((a, b) => b.length - a.length);

  for (const text of texts) {
    let cleaned = text
      .replace(UUID_REGEX, " ")
      .replace(ISO_TIMESTAMP_REGEX, " ")
      .replace(WORKFLOW_CODE_REGEX, " ");

    for (const label of sortedLabels) {
      cleaned = cleaned.split(label).join(" ");
    }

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

export interface GroundedSummaryInput {
  readonly templateId: AgentSummaryTemplateId;
  readonly title: string;
  readonly body: string;
  readonly facts: Readonly<Record<string, unknown>>;
  readonly disclaimers: readonly string[];
  readonly registry: TrustedNumberRegistry;
  readonly trustedEntityLabels?: readonly string[];
}

/**
 * Validates that every number in `title` and `body` is grounded in `registry`.
 * Fails closed to a safe zero-number summary if ungrounded numbers ever appear.
 */
export function buildGroundedResponseSummary(
  input: GroundedSummaryInput,
): AgentResponseSummaryEventPayload {
  const grounding = validateNumberGrounding(
    [input.title, input.body],
    input.registry,
    input.trustedEntityLabels,
  );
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
  };
}

export function buildGreetingSummary(): AgentResponseSummaryEventPayload {
  const registry = new TrustedNumberRegistry();
  return buildGroundedResponseSummary({
    templateId: "greet",
    title: "Halo dari CariLaba",
    body: "Selamat datang di CariLaba (Mode Terpandu). Saya dapat membantu mengecek margin kontribusi produk dan menyusun rekomendasi harga secara terukur. Pilih alur Cek Margin atau ketik permintaan seperti 'cek margin produk di bawah target'.",
    facts: { mode: "FIXED", supportedWorkflows: ["margin_review"] },
    disclaimers: [],
    registry,
  });
}

export function buildOfftopicSummary(): AgentResponseSummaryEventPayload {
  const registry = new TrustedNumberRegistry();
  return buildGroundedResponseSummary({
    templateId: "offtopic",
    title: "Di Luar Cakupan CariLaba",
    body: "Maaf, CariLaba hanya melayani operasional bisnis UMKM seperti analisis margin kontribusi, kelengkapan biaya produk, dan rekomendasi harga marketplace. Silakan jalankan Cek Margin untuk memulai.",
    facts: { mode: "FIXED", outOfScope: true },
    disclaimers: [],
    registry,
  });
}

export function buildApprovalRefusalSummary(): AgentResponseSummaryEventPayload {
  const registry = new TrustedNumberRegistry();
  return buildGroundedResponseSummary({
    templateId: "safe_refusal",
    title: "Persetujuan Tidak Dapat Dilakukan Melalui Chat",
    body: "Pesan chat tidak dapat menyetujui atau mengeksekusi perubahan harga ke marketplace. Seluruh perubahan harga wajib ditinjau dan disetujui langsung oleh pemilik melalui halaman Persetujuan.",
    facts: { mode: "FIXED", approvalViaChatAllowed: false },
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
