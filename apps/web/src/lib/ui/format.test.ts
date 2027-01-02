import { describe, expect, it } from "vitest";

import {
  displayName,
  formatCount,
  formatDayId,
  formatDayTimeId,
  formatDigitsInput,
  formatExclusionReason,
  formatIdrShort,
  formatMonthId,
  formatPercentFromDecimalRate,
  formatRatePercent,
  formatStaleReason,
  formatTimeRemaining,
  lowerFirst,
  marginBarPercent,
  profitLevel,
  relativeBarPercent,
  upperFirst,
} from "./format";

describe("persen", () => {
  it.each([
    ["0.15", "15,0%"],
    ["0.1", "10,0%"],
    ["0.0825", "8,3%"],
    ["0.099499", "9,9%"],
    ["0.0995", "10,0%"],
    ["-0.0425", "-4,3%"],
    ["-0.0001", "0,0%"],
    ["0", "0,0%"],
    ["1", "100,0%"],
    ["12.345678", "1234,6%"],
  ])("hasil hitungan %s selalu satu angka di belakang koma: %s", (rate, expected) => {
    expect(formatPercentFromDecimalRate(rate)).toBe(expected);
  });

  it.each([
    ["0.19", "19%"],
    ["0.190000", "19%"],
    ["0.1", "10%"],
    ["0.125", "12,5%"],
    ["0.0825", "8,25%"],
    ["0", "0%"],
  ])("tarif %s ditulis tanpa nol di belakang: %s", (rate, expected) => {
    expect(formatRatePercent(rate)).toBe(expected);
  });

  it.each([null, undefined, "", "abc"])("memakai teks pengganti untuk %s", (rate) => {
    expect(formatPercentFromDecimalRate(rate, "Belum ada")).toBe("Belum ada");
    expect(formatRatePercent(rate, "Belum ada")).toBe("Belum ada");
  });
});

describe("jumlah", () => {
  it("memakai titik untuk ribuan", () => {
    expect(formatCount(13)).toBe("13");
    expect(formatCount(1250)).toBe("1.250");
  });
});

describe("waktu", () => {
  const now = new Date(2027, 0, 1, 19, 35).getTime();
  const at = (...args: [number, number, number, number, number]) => new Date(...args).toISOString();

  it("menyebut hari dengan kata yang dipakai sehari-hari", () => {
    expect(formatDayId(at(2027, 0, 1, 0, 5), "long", now)).toBe("Hari ini");
    expect(formatDayId(at(2026, 11, 31, 23, 50), "long", now)).toBe("Kemarin");
    expect(formatDayId(at(2026, 11, 29, 8, 0), "long", now)).toBe("29 Desember 2026");
    expect(formatDayTimeId(at(2027, 0, 1, 19, 30), "Belum pernah", now)).toBe("Hari ini, 19.30");
    expect(formatDayTimeId(null, "Belum pernah", now)).toBe("Belum pernah");
  });

  it.each([
    [12 * 60 + 59, "12 menit lagi"],
    [60, "1 menit lagi"],
    [59, "59 detik lagi"],
    [0, "Sudah kedaluwarsa"],
    [65 * 60, "1 jam 5 menit lagi"],
  ])("sisa %i detik dibaca %s", (seconds, expected) => {
    expect(formatTimeRemaining(new Date(now + seconds * 1000).toISOString(), now)).toBe(expected);
  });
});

describe("nama", () => {
  it.each([
    ["Toko Simulator A (Demo)", "Toko Simulator A"],
    ["Demo UMKM Alpha (Sintetis)", "Demo UMKM Alpha"],
    ["Kaos Polos (Demo, Biaya Belum Lengkap)", "Kaos Polos"],
    ["Kaos Polos Katun (Ukuran M)", "Kaos Polos Katun (Ukuran M)"],
    ["(Demo)", "(Demo)"],
  ])("%s ditampilkan sebagai %s", (name, expected) => {
    expect(displayName(name)).toBe(expected);
  });
});

describe("alasan dari backend tidak pernah tampil sebagai kode", () => {
  it.each([
    "product_not_active",
    "product_cost_missing",
    "cost_incomplete",
    "cost_version_stale",
    "connection_not_connected",
    "fee_rate_stale",
    "listing_inactive_or_missing_price",
    "listing_snapshot_not_fresh",
    "listing_snapshot_version_stale",
    "listing_price_changed",
    "recommendation_not_ready",
    "recommendation_snapshot_mismatch",
    "update_price_capability_unavailable",
    "get_price_capability_unavailable",
    "listing_requires_reconciliation",
    "proposal_expired",
    "reset_epoch_mismatch",
    "snapshot_invalid",
  ])("usulan basi: %s", (code) => {
    expect(formatStaleReason(code)).not.toMatch(/_|listing|fee|snapshot/i);
  });

  it.each([
    "listing_inactive",
    "listing_requires_reconciliation",
    "listing_price_missing",
    "cost_incomplete",
    "connection_fee_rate_missing",
    "listing_freshness_stale",
    "listing_freshness_unknown",
    "listing_freshness_conflict",
    "financial_inputs_invalid",
  ])("untung belum dihitung: %s", (code) => {
    expect(formatExclusionReason(code)).not.toMatch(/_|listing|fee|COGS|margin/i);
  });
});

describe("isian rupiah", () => {
  it.each([
    ["193000", "193.000"],
    ["193.000", "193.000"],
    ["1 250 000", "1.250.000"],
    ["0072000", "72.000"],
    ["0", "0"],
    ["500", "500"],
    ["", ""],
    ["12a", "12a"],
    ["-5000", "-5000"],
  ])("%s ditulis %s", (raw, expected) => {
    expect(formatDigitsInput(raw)).toBe(expected);
  });
});

it("hanya huruf pertama yang dikecilkan, nama bulan tetap", () => {
  expect(lowerFirst("Hari ini, 19.30")).toBe("hari ini, 19.30");
  expect(lowerFirst("3 Jan 2027, 08.00")).toBe("3 Jan 2027, 08.00");
  expect(lowerFirst("")).toBe("");
});

describe("angka ringkas di grafik", () => {
  it.each([
    ["0", "Rp0"],
    ["950", "Rp950"],
    ["12500", "Rp12,5 rb"],
    ["999990", "Rp1 jt"],
    ["3853250", "Rp3,9 jt"],
    ["410000000", "Rp410 jt"],
    ["2800000000", "Rp2,8 M"],
    ["-1500000", "-Rp1,5 jt"],
  ])("%s ditulis %s", (value, expected) => {
    expect(formatIdrShort(value)).toBe(expected);
  });

  it("menulis nama bulan dari kode bulan", () => {
    expect(formatMonthId("2026-12")).toBe("Desember 2026");
    expect(formatMonthId("2026-08", "short")).toBe("Agu");
  });
});

describe("batang", () => {
  it("penuh di 50% dan tidak pernah keluar dari tempatnya", () => {
    expect(marginBarPercent("0.15")).toBe(30);
    expect(marginBarPercent("0.8")).toBe(100);
    expect(marginBarPercent("-0.2")).toBe(0);
    expect(marginBarPercent(null)).toBe(0);
  });

  it("memakai nilai terbesar sebagai ukuran penuh", () => {
    expect(relativeBarPercent("50", 200)).toBe(25);
    expect(relativeBarPercent("300", 200)).toBe(100);
    expect(relativeBarPercent("10", 0)).toBe(0);
  });
});

describe("tingkat untung", () => {
  it.each([
    ["-0.000001", "loss"],
    ["0", "below"],
    ["0.149999", "below"],
    ["0.15", "reached"],
  ])("margin %s masuk kelompok %s", (margin, level) => {
    expect(profitLevel(margin)).toBe(level);
  });
});

describe("huruf pertama", () => {
  it("dibesarkan tanpa mengubah sisanya", () => {
    expect(upperFirst("kaos Polos UMKM")).toBe("Kaos Polos UMKM");
    expect(upperFirst("")).toBe("");
  });
});
