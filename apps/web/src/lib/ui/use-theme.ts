"use client";

import { useSyncExternalStore } from "react";

import { THEME_KEY } from "@/lib/ui/theme-script";

const CHANGED = "carilaba:theme-changed";

const isDark = () => document.documentElement.classList.contains("dark");

function subscribe(onChange: () => void) {
  const device = window.matchMedia("(prefers-color-scheme: dark)");
  // Ikut berganti saat dipilih di tab lain atau saat perangkatnya berganti mode.
  const sync = () => {
    let choice: string | null = null;
    try {
      choice = window.localStorage.getItem(THEME_KEY);
    } catch {
      return;
    }
    document.documentElement.classList.toggle("dark", choice ? choice === "dark" : device.matches);
    onChange();
  };
  window.addEventListener(CHANGED, onChange);
  window.addEventListener("storage", sync);
  device.addEventListener("change", sync);
  return () => {
    window.removeEventListener(CHANGED, onChange);
    window.removeEventListener("storage", sync);
    device.removeEventListener("change", sync);
  };
}

/** Mode terang atau gelap. Pilihannya diingat di browser ini. */
export function useTheme() {
  const dark = useSyncExternalStore(subscribe, isDark, () => false);
  const toggle = () => {
    document.documentElement.classList.toggle("dark", !dark);
    try {
      window.localStorage.setItem(THEME_KEY, dark ? "light" : "dark");
    } catch {
      // Tidak tersimpan, tetapi tetap berlaku sampai halaman dimuat ulang.
    }
    window.dispatchEvent(new Event(CHANGED));
  };
  return { dark, toggle };
}
