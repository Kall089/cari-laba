import type {
  AgentConversationSummaryDto,
  AgentEventDto,
  ListActivityResponseDto,
  ListAgentConversationsResponseDto,
  ListAgentRunEventsResponseDto,
} from "@carilaba/domain";

import { readPriceResult } from "@/lib/ui/agent-result";
import { apiGet } from "@/lib/ui/api-client";

const SHOWN = 3;
/** Tugas yang sama sering diulang, jadi dibaca lebih banyak lalu judul kembarnya dibuang. */
const CANDIDATES = 6;

export interface RecentRun {
  readonly runId: string;
  readonly title: string;
  readonly at: string;
}

export type SavedConversation = AgentConversationSummaryDto;

/** Membaca daftar percakapan penuh tersimpan di server, disusun kronologis terbaru di atas. */
export async function fetchConversations(
  signal?: AbortSignal,
  limit = 20,
): Promise<readonly SavedConversation[]> {
  const res = await apiGet<ListAgentConversationsResponseDto>(
    `/api/agent/conversations?limit=${limit}`,
    signal,
  );
  return res.items;
}

/** Judul percakapan lama diambil dari hasilnya, karena pertanyaan aslinya tidak ikut dikirim API. */
export function describeRun(events: readonly AgentEventDto[]): string {
  for (const { payload } of [...events].reverse()) {
    if (payload.type === "proposal_ref") return `${payload.itemCount} harga baru disiapkan`;
  }
  for (const { payload } of [...events].reverse()) {
    if (payload.type === "response_summary") {
      return readPriceResult(payload.facts)?.title ?? payload.title;
    }
    if (payload.type === "clarification") return payload.question;
    if (payload.type === "error") return "Berhenti di tengah jalan";
  }
  return "Masih dikerjakan";
}

async function fetchRunTitle(runId: string, signal?: AbortSignal): Promise<string> {
  const res = await apiGet<ListAgentRunEventsResponseDto>(
    `/api/agent/runs/${runId}/events?after=0&limit=50`,
    signal,
  );
  return describeRun(res.events);
}

/**
 * Hasil tiap percakapan, untuk Riwayat yang catatannya hanya membawa ID. Yang gagal dibaca tidak ikut,
 * jadi barisnya memakai kalimat bawaan dari server.
 */
export async function fetchRunTitles(
  runIds: readonly string[],
  signal?: AbortSignal,
): Promise<ReadonlyMap<string, string>> {
  const titles = await Promise.all(
    [...new Set(runIds)].map(async (id) => {
      try {
        return [[id, await fetchRunTitle(id, signal)] as const];
      } catch {
        return [];
      }
    }),
  );
  return new Map(titles.flat());
}

export async function fetchRecentRuns(signal: AbortSignal): Promise<readonly RecentRun[]> {
  const activity = await apiGet<ListActivityResponseDto>(
    "/api/activity?limit=12&category=AGENT",
    signal,
  );
  const startedAt = new Map<string, string>();
  for (const item of activity.items) {
    const runId = item.links.agentRunId;
    if (runId && !startedAt.has(runId)) startedAt.set(runId, item.createdAt);
  }
  const runs = await Promise.all(
    [...startedAt].slice(0, CANDIDATES).map(async ([runId, at]) => {
      try {
        return [{ runId, at, title: await fetchRunTitle(runId, signal) }];
      } catch {
        return [];
      }
    }),
  );
  const titles = new Set<string>();
  return runs
    .flat()
    .filter(({ title }) => !titles.has(title) && titles.add(title))
    .slice(0, SHOWN);
}
