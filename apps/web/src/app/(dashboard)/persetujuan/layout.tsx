import type { Metadata } from "next";
import type { ReactNode } from "react";

/** Halamannya komponen klien, jadi judul tab ditulis di sini. */
export const metadata: Metadata = { title: "Persetujuan" };

export default function TitleLayout({ children }: { readonly children: ReactNode }) {
  return children;
}
