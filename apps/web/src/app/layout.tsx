import type { Metadata } from "next";
import { Plus_Jakarta_Sans } from "next/font/google";

import { THEME_SCRIPT } from "@/lib/ui/theme-script";

import "./globals.css";

const plusJakartaSans = Plus_Jakarta_Sans({
  variable: "--font-plus-jakarta-sans",
  subsets: ["latin"],
  weight: ["400", "500", "600", "700", "800"],
});

export const metadata: Metadata = {
  title: { default: "CariLaba, AI Business Operations Agent", template: "%s | CariLaba" },
  description:
    "Temukan laba yang bocor, perbaiki dengan persetujuanmu. Pusat operasi dan pengambilan keputusan untuk UMKM.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    // Skrip di bawah menambah kelas "dark" sebelum React berjalan, jadi bedanya memang disengaja.
    <html
      lang="id"
      className={`${plusJakartaSans.variable} h-full antialiased`}
      suppressHydrationWarning
    >
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body className="min-h-full flex flex-col bg-surface-canvas text-text-primary font-sans">
        {children}
      </body>
    </html>
  );
}
