"use client";

import { useState } from "react";

interface CursorState {
  readonly key: string;
  readonly stack: readonly (string | null)[];
}

/**
 * Paginasi untuk API berbasis cursor. API hanya tahu "berikutnya", jadi cursor halaman yang sudah
 * dilewati disimpan supaya pemilik bisa kembali. `filterKey` baru selalu mulai dari halaman 1.
 */
export function useCursorPages(filterKey: string) {
  const [state, setState] = useState<CursorState>({ key: filterKey, stack: [null] });
  const stack = state.key === filterKey ? state.stack : [null];

  return {
    page: stack.length,
    cursor: stack[stack.length - 1] ?? null,
    goNext: (nextCursor: string) => setState({ key: filterKey, stack: [...stack, nextCursor] }),
    goPrevious: () => {
      if (stack.length > 1) setState({ key: filterKey, stack: stack.slice(0, -1) });
    },
  };
}
