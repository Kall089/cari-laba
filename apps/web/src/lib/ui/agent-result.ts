import { z } from "zod";

import { formatRatePercent, isLowMargin, LOW_MARGIN_RATE } from "@/lib/ui/format";

/**
 * Membaca `facts` dari alur tetap CariLaba menjadi kalimat dan baris yang mudah dipahami.
 * Semua angka sudah dihitung backend; di sini hanya dipilih dan diberi kata-kata.
 */

const idr = z.string().regex(/^-?\d+$/);
const rate = z.string().regex(/^-?\d+(\.\d+)?$/);
const count = z.number().int().nonnegative();

const analysisItem = z.object({
  listingId: z.string(),
  productName: z.string(),
  connectionDisplayName: z.string(),
  sellingPrice: idr,
  currentMargin: rate,
  costCompleteness: z.string(),
});

const recommendation = z.object({
  listingId: z.string(),
  expectedPrice: idr,
  targetPrice: idr,
  currentMargin: rate,
  targetMargin: rate,
  costCompleteness: z.string(),
  targetAlreadyMet: z.boolean(),
});

const factsSchema = z.object({
  action: z.enum(["ANALYSIS_ONLY", "RECOMMEND", "PROPOSE"]),
  maxMarginPct: rate.nullish(),
  evaluatedCount: count.optional(),
  lowMarginCount: count.optional(),
  proposalEligibleCount: count.optional(),
  incompleteCount: count.default(0),
  missingPriceCount: count.default(0),
  missingFeeCount: count.default(0),
  invalidPriceCount: count.default(0),
  invalidDataCount: count.default(0),
  inactiveCount: count.default(0),
  catalogTruncated: z.boolean().default(false),
  nestedListingsTruncatedCount: count.default(0),
  items: z.array(analysisItem).optional(),
  recommendations: z.array(recommendation).optional(),
  rejected: z.array(z.object({ listingId: z.string(), message: z.string() })).default([]),
});

type Facts = z.infer<typeof factsSchema>;

export interface PriceResultRow {
  readonly listingId: string;
  /** Hasil hitung harga baru hanya membawa ID; namanya dicari di katalog. */
  readonly productName: string | null;
  readonly storeName: string | null;
  readonly price: string;
  readonly margin: string;
  readonly newPrice: string | null;
  readonly newMargin: string | null;
  readonly estimated: boolean;
}

/** Harga mana yang dimaksud hasil ini, supaya langkah berikutnya memakai daftar yang sama. */
export type PriceScope =
  { readonly maxMarginPct: string } | { readonly listingIds: readonly string[] };

export interface PriceResult {
  readonly title: string;
  readonly text: string;
  readonly rows: readonly PriceResultRow[];
  readonly notes: readonly string[];
  /** Ada harga yang bisa diteruskan menjadi usulan. */
  readonly canPropose: boolean;
  readonly scope: PriceScope;
}

type PriceAnswer = Omit<PriceResult, "scope">;

const SKIP_REASONS = [
  ["incompleteCount", "modalnya belum lengkap"],
  ["missingPriceCount", "harganya belum ada"],
  ["missingFeeCount", "potongan tokonya belum ada"],
  ["invalidPriceCount", "harganya tidak valid"],
  ["invalidDataCount", "datanya tidak valid"],
  ["inactiveCount", "barangnya tidak aktif"],
] as const satisfies readonly (readonly [keyof Facts, string])[];

function readNotes(facts: Facts): readonly string[] {
  const notes = SKIP_REASONS.filter(([key]) => facts[key] > 0).map(
    ([key, reason]) => `${facts[key]} harga dilewati karena ${reason}.`,
  );
  for (const message of new Set(facts.rejected.map((item) => item.message))) {
    notes.push(`Ada yang belum bisa dihitung: ${message}`);
  }
  if (facts.catalogTruncated || facts.nestedListingsTruncatedCount > 0) {
    notes.push("Belum semua barang terbaca, jadi hasilnya belum lengkap.");
  }
  return notes;
}

/** `null` berarti bukan hasil alur tetap (misalnya jawaban Gemini); tampilkan teks aslinya. */
export function readPriceResult(raw: Record<string, unknown>): PriceResult | null {
  const parsed = factsSchema.safeParse(raw);
  if (!parsed.success) return null;
  const answer = describeFacts(parsed.data);
  return (
    answer && {
      ...answer,
      scope: parsed.data.maxMarginPct
        ? { maxMarginPct: parsed.data.maxMarginPct }
        : { listingIds: answer.rows.map((row) => row.listingId) },
    }
  );
}

function describeFacts(facts: Facts): PriceAnswer | null {
  const notes = readNotes(facts);
  const limit = facts.maxMarginPct ? formatRatePercent(facts.maxMarginPct) : null;
  const checked = facts.evaluatedCount;
  // "Tipis" hanya untuk ambang 10%; ambang lain disebut angkanya.
  const thinLimit = Number(facts.maxMarginPct ?? LOW_MARGIN_RATE) <= Number(LOW_MARGIN_RATE);

  if (facts.recommendations) {
    const rows = facts.recommendations.map((item) => ({
      listingId: item.listingId,
      productName: null,
      storeName: null,
      price: item.expectedPrice,
      margin: item.currentMargin,
      newPrice: item.targetAlreadyMet ? null : item.targetPrice,
      newMargin: item.targetAlreadyMet ? null : item.targetMargin,
      estimated: item.costCompleteness === "ESTIMATED",
    }));
    const changed = rows.filter((row) => row.newPrice !== null).length;
    return changed > 0
      ? {
          title: `${changed} harga baru sudah dihitung`,
          text: "Ini baru hitungan. Harga toko belum berubah.",
          rows,
          notes,
          canPropose: (facts.proposalEligibleCount ?? 0) > 0,
        }
      : {
          title:
            rows.length > 0
              ? "Belum ada harga yang perlu diubah"
              : "Harga barunya belum bisa dihitung",
          text:
            rows.length > 0
              ? "Harga ini sudah mencapai target untungnya."
              : "Harga toko tidak berubah.",
          rows,
          notes,
          canPropose: false,
        };
  }

  if (facts.items && facts.items.length > 0) {
    const rows = facts.items.map((item) => ({
      listingId: item.listingId,
      productName: item.productName,
      storeName: item.connectionDisplayName,
      price: item.sellingPrice,
      margin: item.currentMargin,
      newPrice: null,
      newMargin: null,
      estimated: item.costCompleteness === "ESTIMATED",
    }));
    rows.sort((a, b) => Number(a.margin) - Number(b.margin));
    return {
      title: !limit
        ? `Untung ${rows.length} harga yang Anda pilih`
        : thinLimit
          ? `${rows.length} harga untungnya tipis`
          : `${rows.length} harga untungnya ${limit} atau kurang`,
      text:
        limit && checked !== undefined
          ? thinLimit
            ? `Dari ${checked} harga yang diperiksa, ini yang untungnya ${limit} atau kurang.`
            : `Ini dari ${checked} harga yang diperiksa.`
          : "Ini untung tiap harga setelah dikurangi potongan toko dan modal.",
      rows,
      notes,
      canPropose: limit !== null || rows.some((row) => isLowMargin(row.margin)),
    };
  }

  if (checked === undefined) return null;
  return checked === 0
    ? {
        title: "Belum ada harga yang bisa diperiksa",
        text: "Lengkapi modal produknya, atau ambil data terbaru di halaman Toko.",
        rows: [],
        notes,
        canPropose: false,
      }
    : {
        title: thinLimit
          ? "Tidak ada harga yang untungnya tipis"
          : `Semua harga sudah di atas ${limit}`,
        text: limit
          ? `${checked} harga sudah diperiksa. Semuanya untung lebih dari ${limit}.`
          : `${checked} harga sudah diperiksa.`,
        rows: [],
        notes,
        canPropose: false,
      };
}
