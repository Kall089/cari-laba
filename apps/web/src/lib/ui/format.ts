import type {
  ConnectionStatus,
  ExecutionStatus,
  ProposalAggregateStatus,
  ProposalSource,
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

const shortFormatter = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 1 });

/** Rupiah singkat untuk sumbu dan gelembung grafik: "Rp26 jt", "Rp3,8 jt", "Rp850 rb". */
export function formatIdrShort(value: string | number): string {
  const amount = Number(value);
  const size = Math.abs(amount);
  // Batasnya sedikit di bawah angka bulat supaya 999.990 terbaca "Rp1 jt", bukan "Rp1.000 rb".
  const [divisor, unit] =
    size >= 999_950_000
      ? [1e9, " M"]
      : size >= 999_950
        ? [1e6, " jt"]
        : size >= 1_000
          ? [1e3, " rb"]
          : [1, ""];
  return `${amount < 0 ? "-" : ""}Rp${shortFormatter.format(size / divisor)}${unit}`;
}

/** "2026-12" menjadi "Des" atau "Desember 2026". */
export function formatMonthId(month: string, style: "short" | "full" = "full"): string {
  const [year = 0, index = 1] = month.split("-").map(Number);
  return new Intl.DateTimeFormat(
    "id-ID",
    style === "short" ? { month: "short" } : { month: "long", year: "numeric" },
  ).format(new Date(year, index - 1, 1));
}

const countFormatter = new Intl.NumberFormat("id-ID");

/** Jumlah barang atau harga dengan pemisah ribuan: "1.250". */
export function formatCount(value: number): string {
  return countFormatter.format(value);
}

/**
 * Menggeser koma rate backend dua tempat lalu membulatkan (setengah ke atas) ke `decimals` angka,
 * murni aritmetika digit. `null` bila bukan angka desimal.
 */
function toPercentParts(rate: string | null | undefined, decimals: 1 | 2) {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(rate?.trim() ?? "");
  if (!match) return null;
  const fraction = match[3] ?? "";
  const unit = 10n ** BigInt(fraction.length);
  const scaled = BigInt(`${match[2]}${fraction}`) * 10n ** BigInt(2 + decimals);
  const rounded = (scaled * 2n + unit) / (unit * 2n);
  const digits = rounded.toString().padStart(decimals + 1, "0");
  return {
    sign: match[1] && rounded > 0n ? "-" : "",
    whole: digits.slice(0, -decimals),
    fraction: digits.slice(-decimals),
  };
}

/** Hasil hitungan backend, selalu satu angka di belakang koma: "15,0%", "8,3%", "-4,3%". */
export function formatPercentFromDecimalRate(
  rate: string | null | undefined,
  fallback = "Belum tersedia",
): string {
  const parts = toPercentParts(rate, 1);
  return parts ? `${parts.sign}${parts.whole},${parts.fraction}%` : fallback;
}

/** Tarif atau target yang ditetapkan, tanpa nol di belakang: "19%", "12,5%", "8,25%". */
export function formatRatePercent(
  rate: string | null | undefined,
  fallback = "Belum tersedia",
): string {
  const parts = toPercentParts(rate, 2);
  if (!parts) return fallback;
  const fraction = parts.fraction.replace(/0+$/, "");
  return `${parts.sign}${parts.whole}${fraction && `,${fraction}`}%`;
}

/** Salam sesuai jam di perangkat pemilik. */
export function greetingId(now: Date = new Date()): string {
  const hour = now.getHours();
  if (hour >= 4 && hour < 11) return "Selamat pagi";
  if (hour >= 11 && hour < 15) return "Selamat siang";
  if (hour >= 15 && hour < 18) return "Selamat sore";
  return "Selamat malam";
}

const timeFormatter = new Intl.DateTimeFormat("id-ID", { hour: "2-digit", minute: "2-digit" });

/** "Hari ini", "Kemarin", atau "29 Desember"; tahun hanya ditulis bila bukan tahun ini. */
export function formatDayId(
  iso: string,
  month: "long" | "short" = "long",
  nowMs = Date.now(),
): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "Tanggal tidak diketahui";
  const now = new Date(nowMs);
  const midnight = (value: Date) =>
    new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const daysAgo = Math.round((midnight(now) - midnight(date)) / 86_400_000);
  if (daysAgo === 0) return "Hari ini";
  if (daysAgo === 1) return "Kemarin";
  return new Intl.DateTimeFormat("id-ID", {
    day: "numeric",
    month,
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  }).format(date);
}

/** "Hari ini, 19.30" atau "29 Des, 19.30". */
export function formatDayTimeId(
  iso: string | null | undefined,
  fallback = "Belum ada",
  nowMs = Date.now(),
): string {
  return iso && !Number.isNaN(new Date(iso).getTime())
    ? `${formatDayId(iso, "short", nowMs)}, ${formatTimeId(iso)}`
    : fallback;
}

export function formatTimeId(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : timeFormatter.format(date);
}

/** Sisa waktu dibulatkan ke bawah supaya tidak menjanjikan lebih. Detik hanya di menit terakhir. */
export function formatTimeRemaining(iso: string | null | undefined, nowMs = Date.now()): string {
  const targetMs = iso ? new Date(iso).getTime() : Number.NaN;
  if (Number.isNaN(targetMs)) return "Tidak diketahui";
  const seconds = Math.floor((targetMs - nowMs) / 1000);
  if (seconds <= 0) return "Sudah kedaluwarsa";
  if (seconds < 60) return `${seconds} detik lagi`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60
    ? `${minutes} menit lagi`
    : `${Math.floor(minutes / 60)} jam ${minutes % 60} menit lagi`;
}

/**
 * Data contoh menandai namanya dengan "(Demo)" atau "(Sintetis)". Tiap layar sudah menulis
 * "Data contoh", jadi penanda itu tidak diulang di setiap nama.
 */
export function displayName(name: string): string {
  return name.replace(/\s*\((?:demo|sintetis)\b[^)]*\)\s*$/i, "") || name;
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

export type StatusIcon = "check" | "warning" | "cross" | "clock" | "progress" | "info";

export interface StatusPresentation {
  readonly label: string;
  readonly tone: BadgeTone;
  /** Diisi bila ikon bawaan warnanya kurang tepat, misalnya "menunggu" memakai jam. */
  readonly icon?: StatusIcon;
}

export function getProposalStatusPresentation(
  status: ProposalAggregateStatus | ProposalStatus,
): StatusPresentation {
  switch (status) {
    case "PENDING":
      return { label: "Menunggu persetujuan", tone: "warn", icon: "clock" };
    case "APPROVED":
      return { label: "Disetujui", tone: "neutral", icon: "check" };
    case "EXECUTING":
      return { label: "Sedang dijalankan", tone: "info" };
    case "VERIFIED":
      return { label: "Sudah dicek ulang", tone: "ok" };
    case "PARTIAL":
      return { label: "Sebagian berhasil", tone: "warn" };
    case "UNVERIFIED":
      return { label: "Belum terverifikasi", tone: "warn" };
    case "FAILED":
      return { label: "Gagal", tone: "danger" };
    case "REJECTED":
      return { label: "Ditolak", tone: "neutral", icon: "cross" };
    case "EXPIRED":
      return { label: "Kedaluwarsa", tone: "neutral", icon: "clock" };
    case "SUPERSEDED":
      return { label: "Diganti usulan baru", tone: "neutral", icon: "progress" };
    default:
      return { label: String(status), tone: "neutral" };
  }
}

export function getExecutionStatusPresentation(status: ExecutionStatus): StatusPresentation {
  switch (status) {
    case "QUEUED":
      return { label: "Menunggu antrean", tone: "neutral", icon: "clock" };
    case "EXECUTING":
      return { label: "Sedang dijalankan", tone: "info" };
    case "VERIFIED":
      return { label: "Sudah dicek ulang", tone: "ok" };
    case "FAILED":
      return { label: "Gagal, harga tetap", tone: "danger" };
    case "UNKNOWN":
      return { label: "Belum pasti, dicek ulang", tone: "warn", icon: "progress" };
    case "UNVERIFIED":
      return { label: "Belum terverifikasi", tone: "warn" };
    case "STALE":
      return { label: "Harga toko berbeda", tone: "warn" };
    case "EXPIRED":
      return { label: "Lewat batas waktu", tone: "neutral", icon: "clock" };
    default:
      return { label: String(status), tone: "neutral" };
  }
}

export function getBadgeClasses(tone: BadgeTone): string {
  switch (tone) {
    case "ok":
      return "bg-status-ok-bg text-status-ok";
    case "warn":
      return "bg-warn-bg text-warn";
    case "danger":
      return "bg-danger-bg text-danger";
    case "info":
      return "bg-info-bg text-info";
    case "neutral":
    default:
      return "bg-surface-subtle text-text-secondary";
  }
}

export function getToneTextClass(tone: BadgeTone): string {
  switch (tone) {
    case "ok":
      return "text-status-ok";
    case "warn":
      return "text-warn";
    case "danger":
      return "text-danger";
    case "info":
      return "text-info";
    case "neutral":
    default:
      return "text-text-secondary";
  }
}

export function getConnectionStatusPresentation(status: ConnectionStatus): StatusPresentation {
  switch (status) {
    case "CONNECTED":
      return { label: "Terhubung", tone: "ok" };
    case "REAUTH_REQUIRED":
      return { label: "Perlu masuk lagi ke toko", tone: "warn" };
    case "DISCONNECTED":
      return { label: "Terputus", tone: "neutral", icon: "cross" };
    case "ERROR":
      return { label: "Toko bermasalah", tone: "danger" };
    default:
      return { label: String(status), tone: "neutral" };
  }
}

export function formatProposalSource(source: ProposalSource): string {
  switch (source) {
    case "AGENT":
      return "Agent";
    case "FIXED_FLOW":
      return "Agent";
    case "FORM":
      return "Anda";
    default:
      return String(source);
  }
}

/** Kenapa untung satu harga belum bisa dihitung, dan apa yang bisa dilakukan pemilik. */
export function formatExclusionReason(reason: string | null | undefined): string | null {
  if (!reason) return null;
  switch (reason) {
    case "cost_incomplete":
      return "Untungnya baru bisa dihitung setelah harga modal diisi.";
    case "listing_price_missing":
      return "Harga jual di toko ini belum terbaca. Ambil data terbaru di halaman Toko.";
    case "connection_fee_rate_missing":
      return "Potongan toko ini belum diketahui, jadi untungnya belum bisa dihitung.";
    case "listing_requires_reconciliation":
      return "Harga di toko belum pasti. Cek langsung di toko, lalu ambil data terbaru.";
    case "listing_inactive":
      return "Produk ini sedang tidak aktif di toko.";
    case "listing_freshness_stale":
    case "listing_freshness_conflict":
      return "Harga yang tersimpan sudah lama. Ambil data terbaru di halaman Toko.";
    case "listing_freshness_unknown":
      return "Harga belum pernah dibaca dari toko. Ambil data terbaru di halaman Toko.";
    case "financial_inputs_invalid":
      return "Harga atau modalnya tidak bisa dihitung. Periksa lagi angka modalnya.";
    default:
      return "Untungnya belum bisa dihitung.";
  }
}

/** Kode dari `assertProposalItemsSnapshotsCurrent` dan detail usulan, dalam bahasa pemilik. */
export function formatStaleReason(reason: string): string {
  switch (reason.trim().toLowerCase()) {
    case "cost_version_stale":
    case "product_cost_missing":
    case "cost_incomplete":
      return "Modal produknya diubah setelah usulan dibuat.";
    case "listing_price_changed":
      return "Harga di toko sudah berubah setelah usulan dibuat.";
    case "listing_snapshot_not_fresh":
    case "listing_snapshot_version_stale":
      return "Data toko sudah diperbarui setelah usulan dibuat.";
    case "fee_rate_stale":
      return "Potongan tokonya berubah setelah usulan dibuat.";
    case "product_not_active":
    case "listing_inactive_or_missing_price":
      return "Produknya sudah tidak aktif di toko.";
    case "connection_not_connected":
      return "Tokonya sedang tidak tersambung.";
    case "update_price_capability_unavailable":
      return "Harga di toko ini belum bisa diubah dari CariLaba.";
    case "get_price_capability_unavailable":
      return "Harga di toko ini belum bisa dibaca ulang dari CariLaba.";
    case "listing_requires_reconciliation":
      return "Harga di toko belum pasti. Cek langsung di toko dulu.";
    case "proposal_expired":
    case "expired":
      return "Masa berlaku usulan 15 menit sudah habis.";
    case "reset_epoch_mismatch":
      return "Usulan ini dibuat sebelum toko contoh direset.";
    default:
      return "Datanya berubah setelah usulan dibuat.";
  }
}

export const SIMULATOR_FAIL_MODE_COPY: Record<
  SimulatorFailMode,
  { readonly label: string; readonly hint: string }
> = {
  NORMAL: { label: "Normal", hint: "Toko berjalan seperti biasa." },
  FAIL_ONCE: {
    label: "Gagal sekali",
    hint: "Perubahan harga berikutnya ditolak sekali, lalu normal lagi.",
  },
  FAIL_BEFORE_WRITE: {
    label: "Selalu gagal",
    hint: "Semua perubahan harga ditolak. Harga di toko tetap.",
  },
  TIMEOUT_AFTER_WRITE: {
    label: "Tidak menjawab",
    hint: "Harga berubah, tapi toko tidak memberi jawaban.",
  },
  RATE_LIMITED: {
    label: "Terlalu ramai",
    hint: "Toko menolak sementara karena terlalu banyak permintaan.",
  },
};

/** Target untung bawaan alur Agent (`margin_review`); hanya dipakai sebagai garis pembanding. */
export const TARGET_MARGIN_RATE = "0.15";
/** Ambang "untung tipis" yang sama dengan `lowMarginListingCount` dari backend. */
export const LOW_MARGIN_RATE = "0.10";

/**
 * Posisi batang (0 sampai 100) untuk margin backend; penuh berarti untung 50% atau lebih. Murni
 * ukuran gambar, bukan perhitungan uang.
 */
export function marginBarPercent(rate: string | null | undefined): number {
  const value = Number(rate ?? 0);
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value * 200));
}

export type ProfitLevel = "loss" | "below" | "reached";

/** Batasnya sama dengan target backend. Untung nol tetap "di bawah target", bukan rugi. */
export function profitLevel(margin: string): ProfitLevel {
  if (margin.startsWith("-")) return "loss";
  return Number(margin) < Number(TARGET_MARGIN_RATE) ? "below" : "reached";
}

/** Satu warna untuk satu tingkat untung, sama di semua halaman. */
export const PROFIT_FILL: Record<ProfitLevel, string> = {
  loss: "bg-chart-loss",
  below: "bg-chart-thin",
  reached: "bg-chart-good",
};

export function isLowMargin(rate: string | null | undefined): boolean {
  return rate !== null && rate !== undefined && Number(rate) < Number(LOW_MARGIN_RATE);
}

/** Tinggi/lebar batang relatif terhadap nilai terbesar di grafik yang sama (0 sampai 100). */
export function relativeBarPercent(value: string | null | undefined, max: number): number {
  const amount = Number(value ?? 0);
  if (!Number.isFinite(amount) || max <= 0) return 0;
  return Math.max(0, Math.min(100, (amount / max) * 100));
}

export function initialsOf(name: string): string {
  return name
    .split(/\s+/)
    .filter((part) => /^[\p{L}\p{N}]/u.test(part))
    .slice(0, 2)
    .map((part) => part.charAt(0).toUpperCase())
    .join("");
}

export function storeLetter(provider: ProviderCode | string): string {
  return provider === "simulator-b" ? "B" : provider === "simulator-a" ? "A" : "?";
}

/** "15.000" (NUMERIC tiga desimal) menjadi "15"; pecahan nyata seperti "1.500" menjadi "1,5". */
export function formatStockSnapshot(raw: string | null): string | null {
  if (raw === null) return null;
  const [whole = "", fraction = ""] = raw.split(".");
  const trimmed = fraction.replace(/0+$/, "");
  return trimmed ? `${whole},${trimmed}` : whole;
}

/** Untuk menyambung "Hari ini, 19.30" di tengah kalimat. Nama bulan tidak ikut dikecilkan. */
export function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

/** Huruf besar di awal label yang diambil dari tengah kalimat. */
export function upperFirst(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** Titik ribuan untuk isian rupiah. Teks yang bukan angka dibiarkan supaya pemilik melihatnya. */
export function formatDigitsInput(raw: string): string {
  const digits = raw.replace(/[.\s]/g, "");
  return /^\d+$/.test(digits)
    ? digits.replace(/^0+(?=\d)/, "").replace(/\B(?=(\d{3})+(?!\d))/g, ".")
    : raw;
}
