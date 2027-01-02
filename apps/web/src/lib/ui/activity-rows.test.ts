import type { ActivityItemDto } from "@carilaba/domain";
import { describe, expect, it } from "vitest";

import { mergeAgentRuns, mergeRepeats } from "./activity-rows";

const item = (id: string, eventType: string, agentRunId: string | null = null) =>
  ({ id, eventType, links: { agentRunId } }) as unknown as ActivityItemDto;

const priceItem = (id: string, listingId: string) =>
  ({ id, eventType: "EXECUTION_VERIFIED", links: { listingId } }) as unknown as ActivityItemDto;

const ids = (items: readonly ActivityItemDto[]) => items.map(({ id }) => id);

describe("baris Riwayat", () => {
  it("menyatukan catatan satu percakapan Agent dan menyimpan yang lebih awal", () => {
    const rows = mergeAgentRuns([
      item("selesai-2", "AGENT_RUN_COMPLETED", "run-2"),
      item("mulai-2", "AGENT_RUN_STARTED", "run-2"),
      item("selesai-1", "AGENT_RUN_COMPLETED", "run-1"),
      item("tanya-1", "AGENT_RUN_WAITING_CLARIFICATION", "run-1"),
      item("mulai-1", "AGENT_RUN_STARTED", "run-1"),
    ]);
    expect(rows.map((row) => row.item.id)).toEqual(["selesai-2", "selesai-1"]);
    expect(rows.map((row) => ids(row.earlier))).toEqual([["mulai-2"], ["tanya-1", "mulai-1"]]);
  });

  it("tidak menyembunyikan usulan atau perubahan harga dari percakapan yang sama", () => {
    const rows = mergeAgentRuns([
      item("harga", "EXECUTION_VERIFIED", "run-1"),
      item("setuju", "PROPOSAL_APPROVED", "run-1"),
      item("usulan", "PROPOSAL_CREATED", "run-1"),
      item("selesai", "AGENT_RUN_COMPLETED", "run-1"),
      item("mulai", "AGENT_RUN_STARTED", "run-1"),
      item("masuk", "AUTH_LOGIN"),
    ]);
    expect(rows.map((row) => row.item.id)).toEqual([
      "harga",
      "setuju",
      "usulan",
      "selesai",
      "masuk",
    ]);
  });

  it("menggabungkan catatan berurutan yang bunyinya sama", () => {
    const rows = mergeRepeats(
      mergeAgentRuns([
        item("a", "CONNECTION_CATALOG_SYNCED"),
        item("b", "CONNECTION_CATALOG_SYNCED"),
        item("masuk", "AUTH_LOGIN"),
        item("c", "CONNECTION_CATALOG_SYNCED"),
      ]),
      ({ eventType }) => eventType,
    );
    expect(rows.map((row) => row.item.id)).toEqual(["a", "masuk", "c"]);
    expect(rows.map((row) => ids(row.repeats))).toEqual([["b"], [], []]);
  });

  it("tidak pernah menggabungkan dua perubahan harga", () => {
    const rows = mergeRepeats(
      mergeAgentRuns([priceItem("kopi", "listing-1"), priceItem("madu", "listing-2")]),
      () => "Harga toko berubah",
    );
    expect(rows.map((row) => row.item.id)).toEqual(["kopi", "madu"]);
  });
});
