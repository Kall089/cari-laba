import { describe, expect, it } from "vitest";

import { readPriceResult } from "./agent-result";

const thinItem = {
  listingId: "l-1",
  productName: "Kaos Polos",
  connectionDisplayName: "Toko Simulator A (Demo)",
  sellingPrice: "85000",
  currentMargin: "0.080588",
  costCompleteness: "ESTIMATED",
  // Bidang lain dari backend boleh ikut tanpa mengganggu.
  breakEvenPrice: "76544",
};

const newPrice = {
  listingId: "l-1",
  expectedPrice: "85000",
  targetPrice: "94000",
  currentMargin: "0.080588",
  targetMargin: "0.15",
  costCompleteness: "COMPLETE",
  targetAlreadyMet: false,
};

describe("hasil alur tetap Agent", () => {
  it("menulis harga yang untungnya tipis beserta yang dilewati", () => {
    const result = readPriceResult({
      action: "ANALYSIS_ONLY",
      maxMarginPct: "0.1",
      evaluatedCount: 11,
      lowMarginCount: 1,
      missingPriceCount: 1,
      incompleteCount: 2,
      items: [thinItem],
    });
    expect(result?.title).toBe("1 harga untungnya tipis");
    expect(result?.text).toBe("Dari 11 harga yang diperiksa, ini yang untungnya 10% atau kurang.");
    expect(result?.notes).toEqual([
      "2 harga dilewati karena modalnya belum lengkap.",
      "1 harga dilewati karena harganya belum ada.",
    ]);
    expect(result?.canPropose).toBe(true);
    expect(result?.rows[0]).toEqual({
      listingId: "l-1",
      productName: "Kaos Polos",
      storeName: "Toko Simulator A (Demo)",
      price: "85000",
      margin: "0.080588",
      newPrice: null,
      newMargin: null,
      estimated: true,
    });
  });

  it("menyebut harga baru sebagai hitungan, bukan perubahan", () => {
    const result = readPriceResult({
      action: "RECOMMEND",
      proposalEligibleCount: 1,
      recommendations: [newPrice],
    });
    expect(result?.title).toBe("1 harga baru sudah dihitung");
    expect(result?.text).toMatch(/Harga toko belum berubah/);
    expect(result?.canPropose).toBe(true);
    expect(result?.rows[0]).toMatchObject({ price: "85000", newPrice: "94000", newMargin: "0.15" });
  });

  it("tidak menawarkan usulan bila targetnya sudah tercapai atau hitungannya ditolak", () => {
    const met = readPriceResult({
      action: "RECOMMEND",
      proposalEligibleCount: 0,
      recommendations: [{ ...newPrice, targetAlreadyMet: true }],
    });
    expect(met?.title).toBe("Belum ada harga yang perlu diubah");
    expect(met?.rows[0]?.newPrice).toBeNull();
    expect(met?.canPropose).toBe(false);

    const rejected = readPriceResult({
      action: "PROPOSE",
      recommendations: [],
      rejected: [{ listingId: "l-1", errorCode: "X", message: "Perubahan terlalu besar." }],
    });
    expect(rejected?.title).toBe("Harga barunya belum bisa dihitung");
    expect(rejected?.notes).toEqual(["Ada yang belum bisa dihitung: Perubahan terlalu besar."]);
    expect(rejected?.canPropose).toBe(false);
  });

  it("membedakan tidak ada yang tipis dari tidak ada yang bisa diperiksa", () => {
    const facts = { action: "ANALYSIS_ONLY", maxMarginPct: "0.1", lowMarginCount: 0 };
    expect(readPriceResult({ ...facts, evaluatedCount: 11 })?.title).toBe(
      "Tidak ada harga yang untungnya tipis",
    );
    expect(readPriceResult({ ...facts, evaluatedCount: 0 })?.title).toBe(
      "Belum ada harga yang bisa diperiksa",
    );
  });

  it("menyebut angkanya bila batas yang dipakai bukan 10%", () => {
    const facts = { action: "ANALYSIS_ONLY", maxMarginPct: "0.15", evaluatedCount: 11 };
    const found = readPriceResult({ ...facts, items: [thinItem] });
    expect(found?.title).toBe("1 harga untungnya 15% atau kurang");
    expect(found?.text).toBe("Ini dari 11 harga yang diperiksa.");

    const none = readPriceResult(facts);
    expect(none?.title).toBe("Semua harga sudah di atas 15%");
    expect(none?.canPropose).toBe(false);
  });

  it("meneruskan batas atau daftar harga yang sama ke langkah berikutnya", () => {
    const byLimit = readPriceResult({
      action: "ANALYSIS_ONLY",
      maxMarginPct: "0.1",
      evaluatedCount: 11,
      items: [thinItem],
    });
    expect(byLimit?.scope).toEqual({ maxMarginPct: "0.1" });

    const byList = readPriceResult({ action: "RECOMMEND", recommendations: [newPrice] });
    expect(byList?.scope).toEqual({ listingIds: ["l-1"] });
  });

  it("jujur bila katalog belum terbaca semua", () => {
    const result = readPriceResult({
      action: "ANALYSIS_ONLY",
      maxMarginPct: "0.1",
      evaluatedCount: 500,
      catalogTruncated: true,
      items: [thinItem],
    });
    expect(result?.notes).toEqual(["Belum semua barang terbaca, jadi hasilnya belum lengkap."]);
  });

  it.each([
    ["jawaban Gemini", { mode: "AGENT", executedTools: ["get_products"] }],
    ["bentuk yang tidak dikenal", { action: "ANALYSIS_ONLY", items: [{ listingId: 5 }] }],
    ["kosong", {}],
  ])("%s dibiarkan memakai teks aslinya", (_label, facts) => {
    expect(readPriceResult(facts)).toBeNull();
  });
});
