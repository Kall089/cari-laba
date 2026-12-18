import type { Metadata } from "next";
import { Plus_Jakarta_Sans } from "next/font/google";
import "./globals.css";

const plusJakartaSans = Plus_Jakarta_Sans({
  variable: "--font-plus-jakarta-sans",
  subsets: ["latin"],
  weight: ["400", "500", "600", "700", "800"],
});

export const metadata: Metadata = {
  title: "CariLaba — AI Business Operations Agent",
  description:
    "Temukan laba yang bocor, perbaiki dengan persetujuanmu. Pusat operasi dan pengambilan keputusan untuk UMKM.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="id" className={`${plusJakartaSans.variable} h-full antialiased`}>
      <body className="min-h-full flex flex-col bg-surface-canvas text-text-primary font-sans">
        {children}
      </body>
    </html>
  );
}
