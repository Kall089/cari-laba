"use client";

import { useEffect, useState } from "react";

import {
  fetchConversations,
  fetchRecentRuns,
  type RecentRun,
  type SavedConversation,
} from "@/lib/ui/agent-recent";

/** Daftar percakapan penuh tersimpan di PostgreSQL untuk sidebar Agent. `null` selama memuat. */
export function useAgentConversations(
  resetEpoch: number | undefined,
): readonly SavedConversation[] | null {
  const [conversations, setConversations] = useState<readonly SavedConversation[] | null>(null);
  useEffect(() => {
    if (resetEpoch === undefined) return;
    const controller = new AbortController();
    const load = () =>
      fetchConversations(controller.signal, 20)
        .then(setConversations)
        .catch(() => undefined);
    void load();
    window.addEventListener("carilaba:proposals-changed", load);
    window.addEventListener("carilaba:conversations-changed", load);
    return () => {
      controller.abort();
      window.removeEventListener("carilaba:proposals-changed", load);
      window.removeEventListener("carilaba:conversations-changed", load);
    };
  }, [resetEpoch]);
  return conversations;
}

/** Percakapan terakhir untuk kompatibilitas lama. `null` selama belum terbaca. */
export function useRecentRuns(resetEpoch: number | undefined): readonly RecentRun[] | null {
  const [recent, setRecent] = useState<readonly RecentRun[] | null>(null);
  useEffect(() => {
    if (resetEpoch === undefined) return;
    const controller = new AbortController();
    const load = () =>
      fetchRecentRuns(controller.signal)
        .then(setRecent)
        .catch(() => undefined);
    void load();
    // Kabar yang sama dikirim saat Agent selesai bekerja, jadi percakapan barunya langsung masuk.
    window.addEventListener("carilaba:proposals-changed", load);
    return () => {
      controller.abort();
      window.removeEventListener("carilaba:proposals-changed", load);
    };
  }, [resetEpoch]);
  return recent;
}
