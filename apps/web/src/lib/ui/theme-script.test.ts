import { runInNewContext } from "node:vm";

import { describe, expect, it, vi } from "vitest";

import { THEME_KEY, THEME_SCRIPT } from "./theme-script";

function run({ saved, device }: { saved: string | null | Error; device: "dark" | "light" }) {
  const toggle = vi.fn();
  runInNewContext(THEME_SCRIPT, {
    localStorage: {
      getItem: (key: string) => {
        if (saved instanceof Error) throw saved;
        return key === THEME_KEY ? saved : null;
      },
    },
    matchMedia: (query: string) => ({ matches: query.includes("dark") && device === "dark" }),
    document: { documentElement: { classList: { toggle } } },
  });
  return toggle.mock.calls[0];
}

describe("tampilan terang dan gelap sebelum halaman digambar", () => {
  it("mengikuti perangkat selama pemilik belum memilih", () => {
    expect(run({ saved: null, device: "dark" })).toEqual(["dark", true]);
    expect(run({ saved: null, device: "light" })).toEqual(["dark", false]);
  });

  it("mendahulukan pilihan pemilik", () => {
    expect(run({ saved: "light", device: "dark" })).toEqual(["dark", false]);
    expect(run({ saved: "dark", device: "light" })).toEqual(["dark", true]);
  });

  it("tetap jalan saat penyimpanan peramban ditutup", () => {
    expect(run({ saved: new Error("diblokir"), device: "dark" })).toEqual(["dark", true]);
  });
});
