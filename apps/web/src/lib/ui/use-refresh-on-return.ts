"use client";

import { useEffect, useEffectEvent } from "react";

/** Pindah tab sebentar tidak perlu membaca ulang. */
const AWAY_MS = 10_000;

/** Data dibaca ulang saat pemilik kembali ke tab ini, jadi halamannya tidak perlu tombol muat ulang. */
export function useRefreshOnReturn(refresh: () => void) {
  const run = useEffectEvent(refresh);
  useEffect(() => {
    let leftAt: number | null = null;
    const onChange = () => {
      if (document.visibilityState === "hidden") leftAt = Date.now();
      else if (leftAt !== null && Date.now() - leftAt > AWAY_MS) run();
    };
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  }, []);
}
