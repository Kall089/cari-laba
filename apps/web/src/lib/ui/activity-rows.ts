import type { ActivityItemDto } from "@carilaba/domain";

export interface ActivityRowData {
  readonly item: ActivityItemDto;
  /** Catatan lebih awal dari percakapan Agent yang sama, mulai dari yang paling baru. */
  readonly earlier: readonly ActivityItemDto[];
  /** Catatan lain yang berurutan dan bunyinya persis sama, mulai dari yang paling baru. */
  readonly repeats: readonly ActivityItemDto[];
}

/** Percakapan Agent yang dicatat di satu kejadian; `null` untuk kejadian lain. */
export const runIdOf = ({ eventType, links }: ActivityItemDto) =>
  eventType.startsWith("AGENT_RUN_") ? links.agentRunId : null;

/**
 * Satu percakapan Agent tercatat saat mulai dan saat selesai. Di daftar cukup satu baris, yang
 * terbaru, supaya perubahan harga tidak tenggelam. Catatan lainnya tetap ada di buktinya.
 */
export function mergeAgentRuns(items: readonly ActivityItemDto[]): readonly ActivityRowData[] {
  const rows: ActivityRowData[] = [];
  const earlierByRun = new Map<string, ActivityItemDto[]>();
  for (const item of items) {
    const runId = runIdOf(item);
    const known = runId === null ? undefined : earlierByRun.get(runId);
    if (known) {
      known.push(item);
      continue;
    }
    const earlier: ActivityItemDto[] = [];
    if (runId !== null) earlierByRun.set(runId, earlier);
    rows.push({ item, earlier, repeats: [] });
  }
  return rows;
}

/**
 * Catatan berurutan dengan bunyi yang sama jadi satu baris. Usulan dan perubahan harga tidak pernah
 * digabung, karena masing-masing punya buktinya sendiri. `labelOf` sudah memuat tanggalnya.
 */
export function mergeRepeats(
  rows: readonly ActivityRowData[],
  labelOf: (item: ActivityItemDto) => string,
): readonly ActivityRowData[] {
  const merged: { row: ActivityRowData; label: string | null; repeats: ActivityItemDto[] }[] = [];
  for (const row of rows) {
    const { proposalId, executionId, listingId } = row.item.links;
    const label = (proposalId ?? executionId ?? listingId) ? null : labelOf(row.item);
    const last = merged.at(-1);
    if (last && label !== null && last.label === label) last.repeats.push(row.item);
    else merged.push({ row, label, repeats: [] });
  }
  return merged.map(({ row, repeats }) => ({ ...row, repeats }));
}
