import type { CostSource } from "@carilaba/domain";

export const COST_FIELDS = [
  { key: "cogs", label: "Harga modal", hint: "wajib diisi" },
  { key: "packaging", label: "Kemasan", hint: null },
  { key: "sellerDiscount", label: "Diskon dari Anda", hint: null },
  { key: "adsPerUnit", label: "Iklan", hint: null },
  { key: "returnsPerUnit", label: "Cadangan retur", hint: null },
  { key: "otherFixedPerUnit", label: "Biaya lain", hint: null },
] as const;

export type CostFieldKey = (typeof COST_FIELDS)[number]["key"];

export const COST_SOURCES: readonly CostSource[] = [
  "OWNER_INPUT",
  "ESTIMATE",
  "PROVIDER_DATA",
  "CONNECTION_CONFIG",
  "TRANSACTION_DATA",
];

/** Asal angka yang bukan dari pemilik. Perkiraan ditandai dengan kotak centangnya sendiri. */
export const COST_SOURCE_LABELS: Partial<Record<CostSource, string>> = {
  PROVIDER_DATA: "data toko",
  CONNECTION_CONFIG: "pengaturan toko",
  TRANSACTION_DATA: "data penjualan",
};

export function mapCostFields<T>(fn: (key: CostFieldKey) => T): Record<CostFieldKey, T> {
  return {
    cogs: fn("cogs"),
    packaging: fn("packaging"),
    sellerDiscount: fn("sellerDiscount"),
    adsPerUnit: fn("adsPerUnit"),
    returnsPerUnit: fn("returnsPerUnit"),
    otherFixedPerUnit: fn("otherFixedPerUnit"),
  };
}
