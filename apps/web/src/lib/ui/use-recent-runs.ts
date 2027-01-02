"use client";

import { useEffect, useState } from "react";

import { fetchRecentRuns, type RecentRun } from "@/lib/ui/agent-recent";

/** Percakapan terakhir untuk panel Agent. `null` selama belum terbaca. */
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
