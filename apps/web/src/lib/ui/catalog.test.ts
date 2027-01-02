import type { NestedListingDto, ProductCatalogItemDto } from "@carilaba/domain";
import { afterEach, describe, expect, it, vi } from "vitest";

import { fetchCatalogPart, hasUsableCost, rankListings, readProfit } from "./catalog";

function listing(margin: string | null, eligible = true): NestedListingDto {
  return {
    id: `listing-${margin}`,
    provider: "simulator-a",
    price: "100000",
    profitability: {
      eligible,
      margin,
      contributionPerUnit: margin === null ? null : "9900",
      effectiveFeeRate: "0.19",
      breakEvenPrice: "88000",
    },
  } as unknown as NestedListingDto;
}

const product = (id: string, listings: readonly NestedListingDto[], completeness = "COMPLETE") =>
  ({ id, name: id, listings, cost: { completeness } }) as unknown as ProductCatalogItemDto;

describe("untung satu harga", () => {
  it.each([
    ["-0.02", "loss"],
    ["0", "below"],
    ["0.149999", "below"],
    ["0.15", "reached"],
  ])("margin %s terbaca %s", (margin, level) => {
    expect(readProfit(listing(margin))).toMatchObject({ level, margin, amount: "9900" });
  });

  it("kosong bila belum bisa dihitung, bukan nol", () => {
    expect(readProfit(undefined)).toBeNull();
    expect(readProfit(listing(null))).toBeNull();
    expect(readProfit(listing("0.2", false))).toBeNull();
  });
});

describe("modal", () => {
  it("dianggap belum ada bila kosong atau belum lengkap", () => {
    expect(hasUsableCost(product("a", []))).toBe(true);
    expect(hasUsableCost(product("a", [], "ESTIMATED"))).toBe(true);
    expect(hasUsableCost(product("a", [], "INCOMPLETE"))).toBe(false);
    expect(hasUsableCost({ cost: null } as unknown as ProductCatalogItemDto)).toBe(false);
  });
});

describe("urutan untung", () => {
  it("dari yang paling tipis, tanpa harga yang belum bisa dihitung", () => {
    const ranked = rankListings([
      product("kopi", [listing("0.155"), listing("0.05")]),
      product("masker", [listing(null)]),
      product("madu", [listing("-0.01")]),
    ]);
    expect(ranked.map(({ product: { id }, margin }) => [id, margin])).toEqual([
      ["madu", "-0.01"],
      ["kopi", "0.05"],
      ["kopi", "0.155"],
    ]);
  });
});

describe("membaca katalog per bagian", () => {
  afterEach(() => vi.unstubAllGlobals());

  function stubPages(total: number) {
    const urls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        urls.push(input);
        const at = Number(new URL(input, "http://localhost").searchParams.get("cursor") ?? 0);
        const nextCursor = at + 1 < total ? String(at + 1) : null;
        return Response.json({ items: [{ id: `p${at}` }], nextCursor, hasMore: !!nextCursor });
      }),
    );
    return urls;
  }

  it("mengikuti cursor sampai habis dan membawa saringannya", async () => {
    const urls = stubPages(2);
    const part = await fetchCatalogPart(undefined, 10, { q: "kopi" });
    expect(part.items.map(({ id }) => id)).toEqual(["p0", "p1"]);
    expect(part.hasMore).toBe(false);
    expect(urls).toHaveLength(2);
    expect(urls.every((url) => url.includes("q=kopi") && url.includes("limit=100"))).toBe(true);
  });

  it("berhenti di batas halaman dan bilang masih ada lanjutannya", async () => {
    const urls = stubPages(9);
    await expect(fetchCatalogPart(undefined, 2)).resolves.toMatchObject({ hasMore: true });
    expect(urls).toHaveLength(2);
  });
});
