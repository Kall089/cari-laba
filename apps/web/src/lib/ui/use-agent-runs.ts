"use client";

import type {
  AgentEventDto,
  AgentRunStatus,
  CreateAgentRunRequest,
  ListAgentRunEventsResponseDto,
} from "@carilaba/domain";
import { useCallback, useEffect, useState } from "react";

import { apiGet } from "@/lib/ui/api-client";

const POLL_MS = 900;

/** Satu pertanyaan pemilik beserta semua kabar dari Agent untuk pertanyaan itu. */
export interface AgentTurnData {
  readonly runId: string;
  /** `null` untuk percakapan lama: API hanya mengembalikan jawabannya. */
  readonly request: CreateAgentRunRequest | null;
  readonly sentAt: string | null;
  /** `null` sampai kabar pertama diterima. */
  readonly status: AgentRunStatus | null;
  readonly events: readonly AgentEventDto[];
}

export function isRunActive(status: AgentRunStatus | null): boolean {
  return status === null || status === "QUEUED" || status === "RUNNING";
}

function savedRun(runId: string): AgentTurnData {
  return { runId, request: null, sentAt: null, status: null, events: [] };
}

function mergeEvents(
  current: readonly AgentEventDto[],
  incoming: readonly AgentEventDto[],
): readonly AgentEventDto[] {
  const known = new Set(current.map((event) => event.eventId));
  const fresh = incoming.filter((event) => !known.has(event.eventId));
  return fresh.length === 0 ? current : [...current, ...fresh].sort((a, b) => a.seq - b.seq);
}

/** Percakapan di layar. Hanya pertanyaan terakhir yang dipantau; yang di atasnya sudah selesai. */
export function useAgentRuns(initialRunId: string | null) {
  const [turns, setTurns] = useState<readonly AgentTurnData[]>(() =>
    initialRunId ? [savedRun(initialRunId)] : [],
  );
  /** Alasan kabar dari Agent terputus. Pekerjaannya sendiri tetap jalan di server. */
  const [lostReason, setLostReason] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const activeRunId = turns.at(-1)?.runId ?? null;

  useEffect(() => {
    if (!activeRunId) return;
    const controller = new AbortController();
    let after = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const poll = async () => {
      try {
        const res = await apiGet<ListAgentRunEventsResponseDto>(
          `/api/agent/runs/${activeRunId}/events?after=${after}&limit=50`,
          controller.signal,
        );
        if (res.events.length > 0) after = res.nextSeq;
        setTurns((prev) =>
          prev.map((turn) =>
            turn.runId === activeRunId
              ? { ...turn, status: res.status, events: mergeEvents(turn.events, res.events) }
              : turn,
          ),
        );
        if (isRunActive(res.status) || res.hasMore) {
          timer = setTimeout(() => void poll(), POLL_MS);
        } else {
          window.dispatchEvent(new Event("carilaba:proposals-changed"));
        }
      } catch (err) {
        if (controller.signal.aborted) return;
        setLostReason(err instanceof Error ? err.message : "Periksa internet Anda.");
      }
    };

    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [activeRunId, attempt]);

  const add = useCallback((turn: AgentTurnData) => {
    setLostReason(null);
    setTurns((prev) => [...prev, turn]);
  }, []);

  /** Membuka satu percakapan lama, atau mengosongkan layar bila `null`. */
  const open = useCallback((runId: string | null) => {
    setLostReason(null);
    setTurns(runId ? [savedRun(runId)] : []);
  }, []);

  const reconnect = useCallback(() => {
    setLostReason(null);
    setAttempt((value) => value + 1);
  }, []);

  return { turns, lostReason, add, open, reconnect };
}
