"use client";

import {
  ChevronsUpDown,
  CircleCheck,
  Clock,
  House,
  LogOut,
  Menu,
  MessageSquareText,
  Package,
  PanelLeftClose,
  PanelLeftOpen,
  RotateCcw,
  Store,
} from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";

import type { SummaryResponseDto } from "@carilaba/domain";

import { DemoResetModal } from "@/components/ui/demo-reset-modal";
import {
  BrandMark,
  Button,
  buttonClass,
  cx,
  Dialog,
  DialogBody,
  Notice,
} from "@/components/ui/primitives";
import { OwnerAvatar } from "@/components/ui/owner-avatar";
import { ThemeToggle } from "@/components/ui/theme-toggle";
import { useSession } from "@/components/ui/session-provider";
import { apiGet } from "@/lib/ui/api-client";
import { displayName } from "@/lib/ui/format";
import { useSidebarRail } from "@/lib/ui/use-sidebar-rail";

/**
 * Hard Surface Lock (`MVP_CORE_MAXIMIZATION.md §4.1`, `INFORMATION_ARCHITECTURE.md §2`):
 * Primary navigation MUST expose EXACTLY these 6 MVP Inti pages.
 */
const PRIMARY_NAV_ITEMS = [
  { href: "/beranda", label: "Beranda", icon: House },
  { href: "/agent", label: "Agent", icon: MessageSquareText },
  { href: "/persetujuan", label: "Persetujuan", icon: CircleCheck },
  { href: "/produk", label: "Produk", icon: Package },
  { href: "/toko", label: "Toko", icon: Store },
  { href: "/riwayat", label: "Riwayat", icon: Clock },
] as const;

/** Di ponsel, dua halaman ini dibuka lewat tab "Lainnya" supaya targetnya tetap lega. */
const MOBILE_MORE_HREFS: readonly string[] = ["/toko", "/riwayat"];

/** Baris di bawah sidebar. Saat sidebar mengecil, tulisannya tetap dibaca pembaca layar. */
const UTILITY_CLASS =
  "flex h-11 w-full items-center justify-center gap-3 rounded-xl text-sm font-medium text-text-secondary transition-colors hover:bg-surface-subtle hover:text-text-primary active:bg-hairline full:justify-start full:gap-[18px] full:px-3.5";
const RAIL_TEXT_CLASS = "sr-only full:not-sr-only";

function isCurrent(pathname: string, href: string): boolean {
  return pathname === href || pathname.startsWith(`${href}/`);
}

export function AppShell({ children }: { readonly children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const { session, loading, error, refreshSession, logout } = useSession();
  const [resetModalOpen, setResetModalOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);
  const { rail, toggle: toggleRail } = useSidebarRail();
  const workspaceId = session?.workspace.id;
  const resetEpoch = session?.workspace.resetEpoch;

  // Angka di menu hanya penanda; bila gagal dimuat, halaman tetap bisa dipakai.
  useEffect(() => {
    if (!workspaceId) return;
    const controller = new AbortController();
    const load = () =>
      apiGet<SummaryResponseDto>("/api/summary", controller.signal)
        .then((res) => setPendingCount(res.pendingProposalCount))
        .catch(() => undefined);
    void load();
    window.addEventListener("carilaba:proposals-changed", load);
    return () => {
      controller.abort();
      window.removeEventListener("carilaba:proposals-changed", load);
    };
  }, [workspaceId, resetEpoch, pathname]);

  const handleResetCompleted = useCallback(async () => {
    await refreshSession();
    router.refresh();
  }, [refreshSession, router]);

  // Kerangka dan halaman langsung tampil sambil sesi dibaca; tanpa sesi, arahkan masuk.
  if (!loading && !session) {
    return (
      <div className="flex min-h-dvh items-center justify-center p-6">
        <div className="flex max-w-md flex-col items-center rounded-card border border-hairline bg-surface-card p-6 text-center">
          <BrandMark size={56} />
          {error ? (
            <>
              <p className="mt-3 text-base font-semibold">CariLaba belum bisa dibuka</p>
              <p className="mt-1 text-sm leading-5 text-text-secondary">{error}</p>
              <Button variant="primary" className="mt-4" onClick={() => void refreshSession()}>
                Coba lagi
              </Button>
            </>
          ) : (
            <>
              <p className="mt-3 text-base font-semibold">Mengarahkan ke halaman masuk...</p>
              <Link href="/login" className={buttonClass("primary", "mt-4")}>
                Masuk ke CariLaba
              </Link>
            </>
          )}
        </div>
      </div>
    );
  }

  const workspace = session?.workspace;
  const workspaceName = workspace ? displayName(workspace.name) : "";
  const moreActive = MOBILE_MORE_HREFS.some((href) => isCurrent(pathname, href));
  const storeKind = workspace?.isDemo ? "Toko contoh" : "Toko Anda";

  const openReset = () => {
    setMoreOpen(false);
    setResetModalOpen(true);
  };

  const isAgent = isCurrent(pathname, "/agent");

  return (
    <div data-sidebar={rail ? "rail" : "full"} className="min-h-dvh w-full md:flex">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:top-4 focus:left-4 focus:z-50 focus:rounded-control focus:bg-action-bg focus:px-4 focus:py-2.5 focus:text-sm focus:font-semibold focus:text-on-action"
      >
        Langsung ke konten utama
      </a>

      {/*
          Ponsel: bilah atas dan tab bawah. Tablet: rel ikon. Laptop: sidebar penuh yang bisa dikecilkan.
          Halaman dengan `data-decision-bar` memakai bilah keputusannya sendiri sebagai ganti tab bawah.
        */}
      <header className="flex items-center justify-between px-4 pt-3 md:sticky md:top-0 md:h-dvh md:w-21 md:shrink-0 md:flex-col md:items-stretch md:justify-start md:overflow-y-auto md:border-r md:border-hairline md:bg-surface-card md:px-3.5 md:pt-5 md:pb-4 full:w-66 full:px-4">
        <div className="flex shrink-0 items-center gap-2 md:flex-col full:flex-row full:pl-2">
          <Link
            href="/beranda"
            aria-label="CariLaba, ke Beranda"
            className="flex min-h-11 flex-1 items-center gap-2.5 rounded-control"
          >
            <BrandMark size={40} className="-ml-1.5 md:ml-0 full:-ml-1.5" />
            <span className="text-lg font-extrabold tracking-[-0.03em] md:hidden full:inline full:text-[21px]">
              CariLaba
            </span>
          </Link>
          <button
            type="button"
            aria-expanded={!rail}
            aria-label={rail ? "Lebarkan menu" : "Kecilkan menu"}
            title={rail ? "Lebarkan menu" : "Kecilkan menu"}
            onClick={toggleRail}
            className="hidden h-11 w-11 items-center justify-center rounded-control text-text-secondary transition-colors hover:bg-surface-subtle hover:text-text-primary active:bg-hairline lg:inline-flex"
          >
            {rail ? (
              <PanelLeftOpen className="h-5 w-5" aria-hidden="true" />
            ) : (
              <PanelLeftClose className="h-5 w-5" aria-hidden="true" />
            )}
          </button>
        </div>
        {workspace?.isDemo && (
          <span className="text-[13px] font-medium text-text-secondary md:hidden">Data contoh</span>
        )}

        <nav
          aria-label="Navigasi utama"
          className="fixed inset-x-0 bottom-0 z-30 border-t border-hairline bg-surface-card pb-[env(safe-area-inset-bottom)] md:static md:mt-6 md:border-0 md:pb-0 max-md:[body:has([data-decision-bar])_&]:hidden"
        >
          <ul className="grid grid-cols-5 md:grid-cols-1 md:gap-1">
            {PRIMARY_NAV_ITEMS.map((item) => {
              const Icon = item.icon;
              const isActive = isCurrent(pathname, item.href);
              const badge = item.href === "/persetujuan" ? pendingCount : 0;
              return (
                <li
                  key={item.href}
                  className={cx(MOBILE_MORE_HREFS.includes(item.href) && "max-md:hidden")}
                >
                  <Link
                    href={item.href}
                    aria-current={isActive ? "page" : undefined}
                    className={cx(
                      "group relative flex h-15 flex-col items-center justify-center gap-0.5 text-[11px] leading-4 transition-colors md:h-15 md:rounded-xl full:h-12 full:flex-row full:justify-start full:gap-3 full:px-2 full:text-[15px]",
                      isActive
                        ? "font-semibold text-text-primary full:bg-action-soft full:font-bold"
                        : "font-medium text-text-secondary hover:text-text-primary md:hover:bg-surface-subtle md:active:bg-hairline",
                    )}
                  >
                    {/* Kotak coral menandai halaman yang dibuka, juga saat menu mengecil dan di ponsel. */}
                    <span
                      className={cx(
                        "inline-flex h-7 w-11 shrink-0 items-center justify-center rounded-[10px] transition-colors md:h-8 full:w-8",
                        isActive && "bg-action-bg text-on-action",
                      )}
                    >
                      <Icon className="h-5 w-5" aria-hidden="true" />
                    </span>
                    <span>{item.label}</span>
                    {badge > 0 && (
                      <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full bg-text-primary px-1.5 text-[11px] font-bold text-surface-card max-lg:absolute max-lg:top-0.5 max-lg:left-[calc(50%+0.625rem)] lg:not-in-data-[sidebar=full]:absolute lg:not-in-data-[sidebar=full]:top-0.5 lg:not-in-data-[sidebar=full]:left-[calc(50%+0.625rem)] full:mr-1 full:ml-auto">
                        {badge}
                        <span className="sr-only"> usulan menunggu</span>
                      </span>
                    )}
                  </Link>
                </li>
              );
            })}
            <li className="md:hidden">
              <button
                type="button"
                aria-haspopup="dialog"
                onClick={() => setMoreOpen(true)}
                className={cx(
                  "flex h-15 w-full flex-col items-center justify-center gap-0.5 text-[11px] leading-4",
                  moreActive
                    ? "font-semibold text-text-primary"
                    : "font-medium text-text-secondary",
                )}
              >
                <span
                  className={cx(
                    "inline-flex h-7 w-11 items-center justify-center rounded-[10px]",
                    moreActive && "bg-action-bg text-on-action",
                  )}
                >
                  <Menu className="h-5 w-5" aria-hidden="true" />
                </span>
                Lainnya
              </button>
            </li>
          </ul>
        </nav>

        <div className="hidden pt-4 md:mt-auto md:block">
          <ThemeToggle className={UTILITY_CLASS} labelClassName={RAIL_TEXT_CLASS} />
          <div className="mt-2 border-t border-hairline pt-2">
            {workspace ? (
              <AccountMenu
                name={workspaceName}
                kind={storeKind}
                isDemo={workspace.isDemo}
                onReset={openReset}
                onLogout={() => void logout()}
              />
            ) : (
              <span
                aria-hidden="true"
                className="mx-auto block h-14 w-10 animate-pulse rounded-control bg-hairline full:w-full"
              />
            )}
          </div>
        </div>
      </header>

      <div
        className={cx(
          "flex min-w-0 flex-1 flex-col gap-4 px-4 pt-3 pb-24 max-md:[body:has([data-decision-bar])_&]:pb-0",
          // Agent memakai seluruh layar seperti aplikasi pesan; halaman lain dibatasi supaya nyaman dibaca.
          isAgent ? "md:gap-0 md:p-0" : "md:px-7 md:pt-7 md:pb-12 xl:px-10 xl:pt-9",
        )}
      >
        {workspace && workspace.resetState !== "ACTIVE" && (
          <Notice
            tone={workspace.resetState === "RESETTING" ? "warn" : "danger"}
            role="alert"
            title={
              workspace.resetState === "RESETTING"
                ? "Toko contoh sedang direset"
                : "Reset sebelumnya belum selesai"
            }
            action={workspace.isDemo ? <Button onClick={openReset}>Lihat reset</Button> : undefined}
            className={isAgent ? "md:rounded-none md:px-6" : "mx-auto w-full max-w-[1240px]"}
          >
            {workspace.resetState === "RESETTING"
              ? "Persetujuan, perubahan harga, dan pengambilan data ditahan sebentar."
              : "Perubahan harga masih ditahan supaya aman. Ulangi reset untuk melanjutkan."}
          </Notice>
        )}

        <main
          id="main-content"
          tabIndex={-1}
          className={cx("flex-1 outline-none", !isAgent && "mx-auto w-full max-w-[1240px]")}
        >
          {children}
        </main>
      </div>

      {moreOpen && (
        <Dialog title="Lainnya" closeLabel="Tutup menu lainnya" onClose={() => setMoreOpen(false)}>
          <DialogBody>
            <div className="flex items-center gap-3">
              <OwnerAvatar name={workspaceName} isDemo={workspace?.isDemo ?? false} size={48} />
              <div className="min-w-0">
                <p className="text-base leading-[22px] font-bold">{workspaceName}</p>
                <p className="text-[13px] text-text-secondary">{storeKind}</p>
              </div>
            </div>
            <ul className="divide-y divide-hairline border-t border-hairline">
              {PRIMARY_NAV_ITEMS.filter((item) => MOBILE_MORE_HREFS.includes(item.href)).map(
                ({ href, label, icon: Icon }) => (
                  <li key={href}>
                    <Link
                      href={href}
                      onClick={() => setMoreOpen(false)}
                      className="flex min-h-14 items-center gap-3 text-base font-semibold"
                    >
                      <Icon className="h-5 w-5" aria-hidden="true" />
                      {label}
                    </Link>
                  </li>
                ),
              )}
              <li>
                <ThemeToggle className="flex min-h-14 w-full items-center gap-3 text-base font-semibold" />
              </li>
              {workspace?.isDemo && (
                <li>
                  <button
                    type="button"
                    onClick={openReset}
                    className="flex min-h-14 w-full items-center gap-3 text-base font-semibold"
                  >
                    <RotateCcw className="h-5 w-5" aria-hidden="true" />
                    Reset toko contoh
                  </button>
                </li>
              )}
              <li>
                <button
                  type="button"
                  onClick={() => void logout()}
                  className="flex min-h-14 w-full items-center gap-3 text-base font-semibold"
                >
                  <LogOut className="h-5 w-5" aria-hidden="true" />
                  Keluar
                </button>
              </li>
            </ul>
          </DialogBody>
        </Dialog>
      )}

      {workspace?.isDemo && resetModalOpen && (
        <DemoResetModal
          onClose={() => setResetModalOpen(false)}
          onResetCompleted={handleResetCompleted}
        />
      )}
    </div>
  );
}

const MENU_ITEM_CLASS =
  "flex min-h-11 w-full items-center gap-3 rounded-control px-3 text-left text-sm font-medium transition-colors hover:bg-surface-subtle active:bg-hairline";

/** Yang jarang dipakai dikumpulkan di sini supaya menu utamanya hanya berisi halaman. */
function AccountMenu({
  name,
  kind,
  isDemo,
  onReset,
  onLogout,
}: {
  readonly name: string;
  readonly kind: string;
  readonly isDemo: boolean;
  readonly onReset: () => void;
  readonly onLogout: () => void;
}) {
  const menuId = useId();
  const menuRef = useRef<HTMLDivElement>(null);
  return (
    <>
      <button
        type="button"
        popoverTarget={menuId}
        aria-label={`Menu akun ${name}`}
        title="Menu akun"
        className="flex min-h-14 w-full items-center justify-center gap-3 rounded-xl transition-colors hover:bg-surface-subtle active:bg-hairline full:justify-start full:px-2"
      >
        <OwnerAvatar name={name} isDemo={isDemo} size={40} />
        <span className="hidden min-w-0 flex-1 text-left full:block">
          <span className="block text-sm leading-[18px] font-bold [overflow-wrap:anywhere]">
            {name}
          </span>
          <span className="mt-0.5 block text-[13px] leading-[18px] text-text-secondary">
            {kind}
          </span>
        </span>
        <ChevronsUpDown
          className="hidden h-4 w-4 shrink-0 text-text-secondary full:block"
          aria-hidden="true"
        />
      </button>
      <div
        ref={menuRef}
        id={menuId}
        popover="auto"
        role="group"
        aria-label="Menu akun"
        className="inset-auto bottom-21 left-3.5 m-0 w-56 rounded-xl border border-hairline bg-surface-card p-1.5 text-text-primary shadow-xl open:animate-rise full:left-4 full:w-58"
      >
        {isDemo && (
          <button
            type="button"
            className={MENU_ITEM_CLASS}
            onClick={() => {
              // Ditutup lebih dulu, supaya fokus kembali ke tombol akun setelah dialognya selesai.
              menuRef.current?.hidePopover();
              onReset();
            }}
          >
            <RotateCcw className="h-5 w-5 shrink-0 text-text-secondary" aria-hidden="true" />
            Reset toko contoh
          </button>
        )}
        <button type="button" className={MENU_ITEM_CLASS} onClick={onLogout}>
          <LogOut className="h-5 w-5 shrink-0 text-text-secondary" aria-hidden="true" />
          Keluar
        </button>
      </div>
    </>
  );
}
