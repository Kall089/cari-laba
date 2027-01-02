import { describe, expect, it } from "vitest";

import { heightOf, roundScale, smoothCurve, unbrokenRuns } from "./trend-curve";

describe("garis tren", () => {
  const values = [14, 20, 17, 22, 21, 26];
  const curve = smoothCurve(values);

  it("melewati nilai setiap bulan", () => {
    values.forEach((value, month) => {
      expect(curve.find(({ x }) => x === month)?.value).toBe(value);
    });
  });

  it("tidak pernah melebihi dua bulan yang dihubungkannya", () => {
    for (const { x, value } of curve) {
      const before = values[Math.floor(x)] ?? 0;
      const after = values[Math.ceil(x)] ?? 0;
      expect(value).toBeGreaterThanOrEqual(Math.min(before, after) - 1e-9);
      expect(value).toBeLessThanOrEqual(Math.max(before, after) + 1e-9);
    }
  });

  it("bisa dimulai dari bulan ke berapa pun", () => {
    const shifted = smoothCurve([5, 7], 3);
    expect(shifted[0]).toEqual({ x: 3, value: 5 });
    expect(shifted.at(-1)).toEqual({ x: 4, value: 7 });
  });

  it("aman untuk satu bulan dan tanpa bulan", () => {
    expect(smoothCurve([9], 2)).toEqual([{ x: 2, value: 9 }]);
    expect(smoothCurve([])).toEqual([]);
  });
});

describe("bulan tanpa catatan", () => {
  it("memutus garis, bukan dianggap nol", () => {
    expect(unbrokenRuns([2, 4, null, null, 10, 12])).toEqual([
      { start: 0, values: [2, 4] },
      { start: 4, values: [10, 12] },
    ]);
  });

  it("tetap menggambar nilai nol yang memang tercatat", () => {
    expect(unbrokenRuns([0, null, 0])).toEqual([
      { start: 0, values: [0] },
      { start: 2, values: [0] },
    ]);
    expect(unbrokenRuns([null, null])).toEqual([]);
  });
});

describe("sumbu rupiah", () => {
  it.each([
    [0, 26_037_000, [0, 10_000_000, 20_000_000, 30_000_000]],
    [0, 7_257_000, [0, 2_000_000, 4_000_000, 6_000_000, 8_000_000]],
    [-1_500_000, 12_000_000, [-5_000_000, 0, 5_000_000, 10_000_000, 15_000_000]],
    [0, 2_800_000_000, [0, 1_000_000_000, 2_000_000_000, 3_000_000_000]],
  ])("memakai angka bulat untuk %d sampai %d", (low, high, ticks) => {
    expect(roundScale(low, high).ticks).toEqual(ticks);
  });

  it("selalu memuat nol dan semua nilainya", () => {
    for (const [low, high] of [
      [3, 999],
      [-40, -2],
      [0, 0],
      [-7_777, 123_456],
    ] as const) {
      const scale = roundScale(low, high);
      expect(scale.ticks).toContain(0);
      expect(scale.floor).toBeLessThanOrEqual(low);
      expect(scale.top).toBeGreaterThanOrEqual(high);
      expect(scale.ticks.length).toBeLessThanOrEqual(6);
    }
  });

  it("mengubah nilai jadi tinggi dari dasar grafik", () => {
    const scale = roundScale(-1_500_000, 12_000_000);
    expect(heightOf(-5_000_000, scale)).toBe(0);
    expect(heightOf(0, scale)).toBe(25);
    expect(heightOf(15_000_000, scale)).toBe(100);
  });
});
