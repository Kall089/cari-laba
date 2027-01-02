"use client";

import { useSyncExternalStore } from "react";

const KEY = "carilaba:sidebar";
const CHANGED = "carilaba:sidebar-changed";

function subscribe(onChange: () => void) {
  window.addEventListener(CHANGED, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(CHANGED, onChange);
    window.removeEventListener("storage", onChange);
  };
}

function readRail(): boolean {
  try {
    return window.localStorage.getItem(KEY) === "rail";
  } catch {
    return false;
  }
}

/** Pilihan pemilik untuk mengecilkan sidebar jadi rel ikon, diingat di browser ini. */
export function useSidebarRail() {
  const rail = useSyncExternalStore(subscribe, readRail, () => false);
  const toggle = () => {
    try {
      window.localStorage.setItem(KEY, rail ? "full" : "rail");
    } catch {
      return;
    }
    window.dispatchEvent(new Event(CHANGED));
  };
  return { rail, toggle };
}
