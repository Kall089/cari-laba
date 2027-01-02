"use client";

import type {
  AgentConversationDetailDto,
  AgentEventDto,
  AgentMode,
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
  /** `null` saat dibuka ulang dari riwayat; `userMessage` tetap tersedia dari server. */
  readonly request: CreateAgentRunRequest | null;
  /** Pertanyaan asli pemilik yang tersimpan di PostgreSQL untuk pemulihan riwayat utuh. */
  readonly userMessage?: string | null;
  /** Mode otoritatif run dari backend (`FIXED` | `AGENT`), tetap akurat setelah reload. */
  readonly mode?: AgentMode | null;
  readonly sentAt: string | null;
  /** `null` sampai kabar pertama diterima. */
  readonly status: AgentRunStatus | null;
  readonly events: readonly AgentEventDto[];
}

export function isRunActive(status: AgentRunStatus | null): boolean {
  return status === null || status === "QUEUED" || status === "RUNNING";
}

function savedRun(runId: string): AgentTurnData {
  return {
    runId,
    request: null,
    userMessage: null,
    mode: null,
    sentAt: null,
    status: null,
    events: [],
  };
}

function mergeEvents(
  current: readonly AgentEventDto[],
  incoming: readonly AgentEventDto[],
): readonly AgentEventDto[] {
  const known = new Set(current.map((event) => event.eventId));
  const fresh = incoming.filter((event) => !known.has(event.eventId));
  return fresh.length === 0 ? current : [...current, ...fresh].sort((a, b) => a.seq - b.seq);
}

function mapDetailToTurns(detail: AgentConversationDetailDto): readonly AgentTurnData[] {
  return detail.turns.map((turn) => ({
    runId: turn.runId,
    request: null,
    userMessage: turn.userMessage,
    mode: turn.mode,
    sentAt: turn.startedAt,
    status: turn.status,
    events: [...turn.events].sort((a, b) => a.seq - b.seq),
  }));
}

/**
 * Mengelola satu thread percakapan penuh (`PART A — Conversation Persistence`):
 * - Dapat memuat ulang seluruh turn + visualisasi dari `GET /api/agent/conversations/:id`.
 * - Tetap kompatibel dengan tautan lama `/agent?runId=...` (otomatis memulihkan thread penuh
 *   bila run tersebut memiliki `conversationId`).
 * - Hanya mem-poll run terakhir bila statusnya masih aktif (`QUEUED | RUNNING`).
 */
export function useAgentRuns(initialConversationId: string | null, initialRunId: string | null) {
  const [conversationId, setConversationId] = useState<string | null>(initialConversationId);
  const [hydrateTarget, setHydrateTarget] = useState<{
    readonly id: string;
    readonly nonce: number;
  } | null>(() => (initialConversationId ? { id: initialConversationId, nonce: 0 } : null));
  const [settledHydrateKey, setSettledHydrateKey] = useState<string | null>(null);
  const [turns, setTurns] = useState<readonly AgentTurnData[]>(() =>
    !initialConversationId && initialRunId ? [savedRun(initialRunId)] : [],
  );
  /** Alasan kabar dari Agent terputus. Pekerjaannya sendiri tetap jalan di server. */
  const [lostReason, setLostReason] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  const currentHydrateKey = hydrateTarget ? `${hydrateTarget.id}:${hydrateTarget.nonce}` : null;
  const loadingConversation = currentHydrateKey !== null && settledHydrateKey !== currentHydrateKey;

  // Hydrate full conversation ONLY when explicitly opening an existing conversation from URL/sidebar.
  useEffect(() => {
    if (!hydrateTarget) {
      return;
    }
    const targetKey = `${hydrateTarget.id}:${hydrateTarget.nonce}`;
    const controller = new AbortController();

    apiGet<AgentConversationDetailDto>(
      `/api/agent/conversations/${hydrateTarget.id}`,
      controller.signal,
    )
      .then((detail) => {
        if (controller.signal.aborted) return;
        const hydrated = mapDetailToTurns(detail);
        // Merge with any already-polled events on active turns so live events are never dropped (Finding #2).
        setTurns((prev) => {
          const prevByRunId = new Map(prev.map((t) => [t.runId, t]));
          return hydrated.map((turn) => {
            const existing = prevByRunId.get(turn.runId);
            if (!existing) return turn;
            const keepExistingStatus =
              existing.status !== null && !isRunActive(existing.status) && isRunActive(turn.status);
            return {
              ...turn,
              status: keepExistingStatus ? existing.status : turn.status,
              request: existing.request ?? turn.request,
              events: mergeEvents(turn.events, existing.events),
            };
          });
        });
        setLostReason(null);
        setSettledHydrateKey(targetKey);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setSettledHydrateKey(targetKey);
        setLostReason(err instanceof Error ? err.message : "Percakapan belum bisa dibuka.");
      });

    return () => controller.abort();
  }, [hydrateTarget]);

  const lastTurn = turns.at(-1);
  const activeRunId = lastTurn && isRunActive(lastTurn.status) ? lastTurn.runId : null;
  const initialSeq = lastTurn?.events.at(-1)?.seq ?? 0;

  useEffect(() => {
    if (!activeRunId) return;
    const controller = new AbortController();
    let after = initialSeq;
    let upgradedConversation = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const poll = async () => {
      try {
        const res = await apiGet<ListAgentRunEventsResponseDto>(
          `/api/agent/runs/${activeRunId}/events?after=${after}&limit=50`,
          controller.signal,
        );
        if (controller.signal.aborted) return;
        if (res.events.length > 0) after = res.nextSeq;

        // Upgrade legacy ?runId=... at most ONCE per effect to prevent 900ms re-hydration loop (Finding #2).
        if (!upgradedConversation && !conversationId && res.conversationId && turns.length <= 1) {
          upgradedConversation = true;
          setConversationId(res.conversationId);
          setHydrateTarget((prev) => ({
            id: res.conversationId!,
            nonce: (prev?.nonce ?? 0) + 1,
          }));
          window.history.replaceState(null, "", `/agent?conversationId=${res.conversationId}`);
        }

        setTurns((prev) =>
          prev.map((turn) =>
            turn.runId === activeRunId
              ? {
                  ...turn,
                  userMessage: res.userMessage ?? turn.userMessage ?? turn.request?.message ?? null,
                  mode: res.mode ?? turn.mode ?? turn.request?.mode ?? null,
                  status: res.status,
                  events: mergeEvents(turn.events, res.events),
                }
              : turn,
          ),
        );

        if (isRunActive(res.status) || res.hasMore) {
          timer = setTimeout(() => void poll(), POLL_MS);
        } else {
          window.dispatchEvent(new Event("carilaba:proposals-changed"));
          window.dispatchEvent(new Event("carilaba:conversations-changed"));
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
    // Intentionally keyed on `activeRunId` & `attempt` to avoid restarting poll loop on every event merge.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeRunId, attempt]);

  const add = useCallback(
    (turn: AgentTurnData, nextConversationId?: string | null) => {
      setLostReason(null);
      if (nextConversationId && nextConversationId !== conversationId) {
        // Track conversationId immediately without triggering a blank reload flash.
        setConversationId(nextConversationId);
        window.dispatchEvent(new Event("carilaba:conversations-changed"));
      }
      setTurns((prev) => [...prev, turn]);
    },
    [conversationId],
  );

  /** Membuka percakapan penuh dari sidebar atau URL, atau memulai percakapan kosong baru bila `null`. */
  const openConversation = useCallback((nextConversationId: string | null) => {
    setLostReason(null);
    if (nextConversationId === null) {
      setConversationId(null);
      setHydrateTarget(null);
      setTurns([]);
      return;
    }
    setTurns([]);
    setConversationId(nextConversationId);
    setHydrateTarget((prev) => ({ id: nextConversationId, nonce: (prev?.nonce ?? 0) + 1 }));
  }, []);

  /** Membuka satu run legacy (`?runId=...`), atau mengosongkan layar bila `null`. */
  const open = useCallback((runId: string | null) => {
    setLostReason(null);
    setConversationId(null);
    setHydrateTarget(null);
    setTurns(runId ? [savedRun(runId)] : []);
  }, []);

  const reconnect = useCallback(() => {
    setLostReason(null);
    if (conversationId && turns.length === 0) {
      setHydrateTarget((prev) => ({ id: conversationId, nonce: (prev?.nonce ?? 0) + 1 }));
    } else {
      setAttempt((value) => value + 1);
    }
  }, [conversationId, turns.length]);

  return {
    conversationId,
    setConversationId,
    loadingConversation,
    turns,
    lostReason,
    add,
    open,
    openConversation,
    reconnect,
  };
}
