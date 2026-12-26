"use client";

import {
  AlertTriangle,
  Bot,
  CheckSquare,
  History,
  Home,
  LogOut,
  Package,
  RotateCcw,
  Store,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useState, type ReactNode } from "react";

import { DemoResetModal } from "@/components/ui/demo-reset-modal";
import { useSession } from "@/components/ui/session-provider";

/**
 * Hard Surface Lock (`MVP_CORE_MAXIMIZATION.md §4.1`, `INFORMATION_ARCHITECTURE.md §2`):
 * Primary navigation MUST expose EXACTLY these 6 MVP Inti pages.
 */
const PRIMARY_NAV_ITEMS = [
  { href: "/beranda", label: "Beranda", icon: Home },
  { href: "/agent", label: "Agent", icon: Bot },
  { href: "/persetujuan", label: "Persetujuan", icon: CheckSquare },
  { href: "/produk", label: "Produk", icon: Package },
  { href: "/toko", label: "Toko", icon: Store },
  { href: "/riwayat", label: "Riwayat", icon: History },
] as const;

export function AppShell({ children }: { readonly children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const { session, loading, error, refreshSession, logout } = useSession();
  const [resetModalOpen, setResetModalOpen] = useState(false);

  const handleResetCompleted = useCallback(async () => {
    await refreshSession();
    router.refresh();
  }, [refreshSession, router]);

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-surface-canvas p-6">
        <div role="status" aria-live="polite" className="text-center">
          <p className="text-base font-semibold text-text-primary">Memuat workspace CariLaba...</p>
          <p className="mt-1 text-sm text-text-secondary">
            Memverifikasi sesi pemilik usaha dan status toko.
          </p>
        </div>
      </div>
    );
  }

  if (!session) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-surface-canvas p-6">
        <div className="max-w-md rounded-[18px] border border-border-control/30 bg-surface-card p-6 text-center">
          <p className="text-base font-semibold text-text-primary">
            {error ?? "Mengarahkan ke halaman masuk..."}
          </p>
          <Link
            href="/login"
            className="mt-4 inline-flex min-h-[44px] items-center justify-center rounded-xl bg-action-bg px-5 py-2.5 text-sm font-bold text-on-action"
          >
            Masuk ke CariLaba
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-screen flex-col bg-surface-canvas text-text-primary">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-xl focus:bg-action-bg focus:px-4 focus:py-2.5 focus:text-sm focus:font-bold focus:text-on-action"
      >
        Langsung ke konten utama
      </a>

      <header className="sticky top-0 z-30 border-b border-border-control/30 bg-surface-card/95 backdrop-blur">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <Link
              href="/beranda"
              className="flex items-center gap-2 rounded-lg text-lg font-extrabold tracking-tight text-text-primary"
            >
              <span className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-action-bg text-sm font-black text-on-action">
                CL
              </span>
              <span>CariLaba</span>
            </Link>
            <span className="hidden h-5 w-px bg-border-control/40 sm:inline-block" />
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold text-text-primary">
                {session.workspace.name}
              </span>
              {session.workspace.isDemo && (
                <span className="inline-flex items-center rounded-lg border border-amber-700/35 bg-amber-100 px-2 py-0.5 text-xs font-bold text-amber-950">
                  SIMULATOR DEMO · Epoch #{session.workspace.resetEpoch}
                </span>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2">
            {session.workspace.isDemo && (
              <button
                type="button"
                onClick={() => setResetModalOpen(true)}
                className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-border-control/60 bg-surface-card px-3.5 py-2 text-xs font-semibold text-text-primary hover:bg-surface-canvas"
              >
                <RotateCcw className="h-4 w-4" aria-hidden="true" />
                <span>Reset Demo</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => void logout()}
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-border-control/60 bg-surface-card px-3.5 py-2 text-xs font-semibold text-text-secondary hover:bg-surface-canvas hover:text-text-primary"
            >
              <LogOut className="h-4 w-4" aria-hidden="true" />
              <span>Keluar</span>
            </button>
          </div>
        </div>

        <nav
          aria-label="Navigasi utama"
          className="mx-auto max-w-7xl overflow-x-auto border-t border-border-control/20 px-4 sm:px-6"
        >
          <ul className="flex items-center gap-1 py-1.5">
            {PRIMARY_NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const isActive = pathname === item.href || pathname.startsWith(`${item.href}/`);
              return (
                <li key={item.href} className="shrink-0">
                  <Link
                    href={item.href}
                    aria-current={isActive ? "page" : undefined}
                    className={`inline-flex min-h-[44px] items-center gap-2 rounded-xl px-3.5 py-2 text-sm font-semibold transition-colors ${
                      isActive
                        ? "bg-action-bg text-on-action"
                        : "text-text-secondary hover:bg-surface-canvas hover:text-text-primary"
                    }`}
                  >
                    <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
                    <span>{item.label}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </nav>
      </header>

      {session.workspace.resetState !== "ACTIVE" && (
        <div
          role="alert"
          className="border-b border-danger/30 bg-danger/10 px-4 py-3 text-sm text-danger"
        >
          <div className="mx-auto flex max-w-7xl items-center justify-between gap-3 sm:px-2">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>
                {session.workspace.resetState === "RESETTING"
                  ? "Workspace sedang dalam proses Demo Reset. Mutasi sementara dibekukan."
                  : "Demo Reset sebelumnya belum selesai (RESET_FAILED). Buka dialog Reset Demo untuk mengulang."}
              </span>
            </div>
            {session.workspace.isDemo && (
              <button
                type="button"
                onClick={() => setResetModalOpen(true)}
                className="min-h-[36px] shrink-0 rounded-lg border border-danger px-3 py-1 text-xs font-bold text-danger hover:bg-danger/10"
              >
                Buka Reset Demo
              </button>
            )}
          </div>
        </div>
      )}

      <main
        id="main-content"
        tabIndex={-1}
        className="mx-auto w-full max-w-7xl flex-1 px-4 py-6 sm:px-6"
      >
        {children}
      </main>

      <footer className="border-t border-border-control/20 bg-surface-card/70 px-4 py-3 text-xs text-text-secondary sm:px-6">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-2">
          <span>
            CariLaba MVP Inti · Seluruh perhitungan margin, guardrails, dan eksekusi dikendalikan
            backend &amp; persetujuan pemilik usaha.
          </span>
          <span>Data toko berjalan pada Simulator A &amp; B (REAL_WRITE_ENABLED=false)</span>
        </div>
      </footer>

      {session.workspace.isDemo && (
        <DemoResetModal
          open={resetModalOpen}
          currentEpoch={session.workspace.resetEpoch}
          onClose={() => setResetModalOpen(false)}
          onResetCompleted={handleResetCompleted}
        />
      )}
    </div>
  );
}
