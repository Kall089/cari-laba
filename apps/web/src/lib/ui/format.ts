import type {
  CostCompleteness,
  DataFreshness,
  ExecutionStatus,
  ProposalAggregateStatus,
  ProposalStatus,
  ProviderCode,
  SimulatorFailMode,
} from "@carilaba/domain";

/**
 * Pure display formatting helpers for CariLaba UI.
 *
 * INVARIANT: This module performs ZERO financial calculations (no margin, break-even,
 * contribution, target price, or fee arithmetic). Every figure displayed in the UI comes
 * directly from backend/domain API DTOs.
 */

const idrFormatter = new Intl.NumberFormat("id-ID");
const dateTimeFormatter = new Intl.DateTimeFormat("id-ID", {
  day: "2-digit",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

export function formatIdr(
  value: string | null | undefined,
  options?: { readonly signed?: boolean; readonly fallback?: string },
): string {
  const fallback = options?.fallback ?? "Belum tersedia";
  if (value === null || value === undefined || value.trim() === "") {
    return fallback;
  }
  const trimmed = value.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    return trimmed;
  }
  const num = BigInt(trimmed);
  const abs = num < 0n ? -num : num;
  const formatted = idrFormatter.format(abs);
  if (num < 0n) {
    return `-Rp${formatted}`;
  }
  if (options?.signed && num > 0n) {
    return `+Rp${formatted}`;
  }
  return `Rp${formatted}`;
}

/**
 * Formats a backend decimal rate string (e.g. "0.15", "0.085", "-0.0425")
 * into Indonesian percentage display (e.g. "15,0%", "8,5%", "-4,3%") using
 * pure string decimal shifting — no floating-point financial math.
 */
export function formatPercentFromDecimalRate(
  rate: string | null | undefined,
  fallback = "Belum tersedia",
): string {
  if (rate === null || rate === undefined || rate.trim() === "") {
    return fallback;
  }
  const trimmed = rate.trim();
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(trimmed);
  if (!match) {
    return trimmed;
  }
  const sign = match[1] ?? "";
  const intPart = match[2] ?? "0";
  const fracPart = (match[3] ?? "").padEnd(3, "0");

  // Shift decimal point two places right (* 100) via string digits
  const shiftedIntRaw = `${intPart}${fracPart.slice(0, 2)}`.replace(/^0+(?=\d)/, "");
  const shiftedInt = shiftedIntRaw === "" ? "0" : shiftedIntRaw;
  const tenths = fracPart.slice(2, 3) || "0";
  const hundredths = fracPart.slice(3, 4);

  // Display 1 decimal place (or 2 if hundredths non-zero, e.g. 8,25%)
  const decimalDisplay = hundredths && hundredths !== "0" ? `${tenths}${hundredths}` : tenths;
  return `${sign}${shiftedInt},${decimalDisplay}%`;
}

export function formatDateTimeId(iso: string | null | undefined, fallback = "Belum ada"): string {
  if (!iso) {
    return fallback;
  }
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return fallback;
  }
  return dateTimeFormatter.format(date);
}

export function formatTimeRemaining(iso: string | null | undefined, nowMs = Date.now()): string {
  if (!iso) {
    return "Tidak diketahui";
  }
  const targetMs = new Date(iso).getTime();
  if (Number.isNaN(targetMs)) {
    return "Tidak diketahui";
  }
  const diffSec = Math.floor((targetMs - nowMs) / 1000);
  if (diffSec <= 0) {
    return "Sudah kedaluwarsa";
  }
  const minutes = Math.floor(diffSec / 60);
  const seconds = diffSec % 60;
  if (minutes >= 60) {
    const hours = Math.floor(minutes / 60);
    const remMin = minutes % 60;
    return `${hours} jam ${remMin} menit lagi`;
  }
  if (minutes > 0) {
    return `${minutes} menit ${seconds} detik lagi`;
  }
  return `${seconds} detik lagi`;
}

export function formatProviderLabel(provider: ProviderCode | string): string {
  if (provider === "simulator-a") {
    return "Toko Simulator A";
  }
  if (provider === "simulator-b") {
    return "Toko Simulator B";
  }
  return provider;
}

export type BadgeTone = "neutral" | "ok" | "warn" | "danger" | "info";

export interface StatusPresentation {
  readonly label: string;
  readonly tone: BadgeTone;
}

export function getCostCompletenessPresentation(
  completeness: CostCompleteness | null | undefined,
): StatusPresentation {
  switch (completeness) {
    case "COMPLETE":
      return { label: "Biaya lengkap", tone: "ok" };
    case "ESTIMATED":
      return { label: "Biaya perkiraan", tone: "warn" };
    case "INCOMPLETE":
    default:
      return { label: "Biaya belum lengkap", tone: "danger" };
  }
}

export function getFreshnessPresentation(
  freshness: DataFreshness | null | undefined,
): StatusPresentation {
  switch (freshness) {
    case "FRESH":
      return { label: "Data baru", tone: "ok" };
    case "STALE":
      return { label: "Data perlu sinkronisasi", tone: "warn" };
    case "CONFLICT":
      return { label: "Konflik harga (perlu sinkronisasi)", tone: "danger" };
    case "UNKNOWN":
    default:
      return { label: "Kesegaran belum diketahui", tone: "neutral" };
  }
}

export function getProposalStatusPresentation(
  status: ProposalAggregateStatus | ProposalStatus,
): StatusPresentation {
  switch (status) {
    case "PENDING":
      return { label: "Menunggu persetujuan", tone: "info" };
    case "APPROVED":
      return { label: "Disetujui", tone: "info" };
    case "EXECUTING":
      return { label: "Sedang dijalankan", tone: "info" };
    case "VERIFIED":
      return { label: "Terbukti berubah", tone: "ok" };
    case "PARTIAL":
      return { label: "Sebagian berhasil", tone: "warn" };
    case "UNVERIFIED":
      return { label: "Belum terverifikasi (Karantina)", tone: "danger" };
    case "FAILED":
      return { label: "Gagal terkonfirmasi", tone: "danger" };
    case "REJECTED":
      return { label: "Ditolak", tone: "neutral" };
    case "EXPIRED":
      return { label: "Kedaluwarsa", tone: "neutral" };
    case "SUPERSEDED":
      return { label: "Digantikan revisi baru", tone: "neutral" };
    default:
      return { label: String(status), tone: "neutral" };
  }
}

export function getExecutionStatusPresentation(status: ExecutionStatus): StatusPresentation {
  switch (status) {
    case "QUEUED":
      return { label: "Dalam antrean", tone: "info" };
    case "EXECUTING":
      return { label: "Sedang diproses", tone: "info" };
    case "VERIFIED":
      return { label: "Terbukti di toko", tone: "ok" };
    case "FAILED":
      return { label: "Gagal (harga aman)", tone: "danger" };
    case "UNKNOWN":
      return { label: "Menunggu konfirmasi toko", tone: "warn" };
    case "UNVERIFIED":
      return { label: "Belum terverifikasi (Karantina)", tone: "danger" };
    case "STALE":
      return { label: "Harga toko berubah", tone: "warn" };
    case "EXPIRED":
      return { label: "Batas waktu eksekusi habis", tone: "neutral" };
    default:
      return { label: String(status), tone: "neutral" };
  }
}

export function getBadgeClasses(tone: BadgeTone): string {
  switch (tone) {
    case "ok":
      return "border-status-ok/30 bg-status-ok/10 text-status-ok";
    case "warn":
      return "border-amber-700/30 bg-amber-100 text-amber-950";
    case "danger":
      return "border-danger/30 bg-danger/10 text-danger";
    case "info":
      return "border-sky-700/30 bg-sky-100 text-sky-950";
    case "neutral":
    default:
      return "border-border-control/40 bg-surface-canvas text-text-secondary";
  }
}

export function formatExclusionReason(reason: string | null | undefined): string | null {
  if (!reason) {
    return null;
  }
  switch (reason) {
    case "cost_incomplete":
    case "COST_INCOMPLETE":
      return "Dikecualikan dari analisis margin: biaya modal (COGS) belum dilengkapi. Data hilang tidak dianggap Rp0.";
    case "listing_price_missing":
    case "PRICE_MISSING":
      return "Dikecualikan: harga jual aktif pada listing belum tersedia.";
    case "connection_fee_rate_missing":
    case "FEE_RATE_MISSING":
      return "Dikecualikan: tarif potongan (fee rate) koneksi toko belum diatur.";
    case "listing_requires_reconciliation":
    case "REQUIRES_RECONCILIATION":
      return "Listing sedang dikarantina (UNVERIFIED) dan memerlukan rekonsiliasi sebelum dapat diubah lagi.";
    case "listing_inactive":
      return "Dikecualikan: listing sedang tidak aktif di toko.";
    case "listing_freshness_stale":
      return "Data harga perlu sinkronisasi ulang (STALE) sebelum dibuatkan rekomendasi.";
    case "listing_freshness_unknown":
      return "Kesegaran data harga belum diketahui; sinkronkan katalog toko terlebih dahulu.";
    case "financial_inputs_invalid":
    case "INVALID_PROFITABILITY_INPUT":
      return "Data harga atau biaya pada listing ini tidak valid untuk perhitungan margin.";
    default:
      return `Dikecualikan (${reason}).`;
  }
}

export function formatStaleReason(reason: string): string {
  switch (reason.trim().toLowerCase()) {
    case "cost_version_changed":
      return "Versi biaya produk berubah setelah usulan dibuat.";
    case "price_changed":
      return "Harga aktual listing berubah sejak usulan dibuat.";
    case "fee_rate_changed":
      return "Tarif potongan toko berubah sejak usulan dibuat.";
    case "connection_inactive":
      return "Koneksi toko tidak aktif.";
    case "product_not_active":
      return "Produk tidak lagi berstatus aktif.";
    case "listing_not_active":
      return "Listing tidak lagi berstatus aktif.";
    case "capability_missing":
    case "update_price_capability_unavailable":
      return "Koneksi toko tidak mendukung pembaruan harga.";
    case "get_price_capability_unavailable":
      return "Koneksi toko tidak mendukung verifikasi read-back harga.";
    case "listing_requires_reconciliation":
      return "Listing sedang dikarantina (UNVERIFIED) dan perlu rekonsiliasi terlebih dahulu.";
    case "cost_incomplete":
      return "Data biaya produk belum lengkap.";
    case "proposal_expired":
      return "Masa berlaku usulan 15 menit telah habis.";
    case "reset_epoch_mismatch":
      return "Usulan berasal dari epoch sebelum Demo Reset.";
    default:
      return reason;
  }
}

export const SIMULATOR_FAIL_MODE_LABELS: Record<SimulatorFailMode, string> = {
  NORMAL: "Normal (Eksekusi berhasil)",
  FAIL_ONCE: "Gagal Sekali (Gagal aman pada percobaan 1, berhasil saat retry)",
  FAIL_BEFORE_WRITE: "Gagal Sebelum Tulis (Gagal aman, harga toko tidak berubah)",
  TIMEOUT_AFTER_WRITE: "Timeout Ambigu Setelah Tulis (Memicu UNKNOWN → Rekonsiliasi/UNVERIFIED)",
  RATE_LIMITED: "Rate Limit 429 (Gagal aman & dapat diulang)",
};

export function formatCostSourceLabel(source: unknown): string {
  switch (source) {
    case "OWNER_INPUT":
      return "Input Pemilik";
    case "PROVIDER_DATA":
      return "Data Toko";
    case "CONNECTION_CONFIG":
      return "Pengaturan Toko";
    case "TRANSACTION_DATA":
      return "Data Penjualan";
    case "ESTIMATE":
      return "Perkiraan";
    default:
      return "Belum tercatat";
  }
}
