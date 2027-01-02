"use client";

import {
  AlertTriangle,
  Check,
  ChevronDown,
  Clock,
  Info,
  RotateCw,
  X,
  type LucideIcon,
} from "lucide-react";
import Image from "next/image";
import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  type ButtonHTMLAttributes,
  type HTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
  type SyntheticEvent,
} from "react";

import { useSession } from "@/components/ui/session-provider";
import {
  getBadgeClasses,
  getToneTextClass,
  type BadgeTone,
  type StatusIcon,
  type StatusPresentation,
} from "@/lib/ui/format";

export function cx(...parts: readonly (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(" ");
}

// ---------------------------------------------------------------------------
// Tombol: satu tombol "primary" (coral) per layar. "secondary" untuk pilihan di sebelahnya,
// "quiet" untuk alat bantu seperti saringan dan pindah halaman, dan "danger" hanya untuk langkah
// yang menghentikan atau mengembalikan sesuatu.
// ---------------------------------------------------------------------------

export type ButtonVariant = "primary" | "secondary" | "quiet" | "danger";

const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  primary:
    "border-transparent bg-action-bg font-semibold text-on-action hover:brightness-95 active:brightness-90",
  secondary:
    "border-border-control bg-surface-card font-medium text-text-primary hover:bg-surface-subtle active:bg-hairline",
  quiet:
    "border-hairline bg-surface-card font-medium text-text-primary hover:border-border-control active:bg-surface-subtle",
  danger:
    "border-transparent bg-danger font-semibold text-surface-card hover:brightness-110 active:brightness-90",
};

export function buttonClass(variant: ButtonVariant = "secondary", extra?: string): string {
  return cx(
    "inline-flex min-h-11 items-center justify-center gap-2 rounded-control border px-4 py-2 text-center text-sm transition",
    "disabled:cursor-not-allowed disabled:border-hairline disabled:bg-surface-subtle disabled:text-text-secondary disabled:brightness-100",
    BUTTON_VARIANTS[variant],
    extra,
  );
}

export function Button({
  variant = "secondary",
  className,
  type = "button",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { readonly variant?: ButtonVariant }) {
  return <button type={type} className={buttonClass(variant, className)} {...rest} />;
}

// ---------------------------------------------------------------------------
// Isian
// ---------------------------------------------------------------------------

const FIELD_BASE =
  "min-h-11 w-full rounded-control border bg-surface-card px-3 text-base text-text-primary placeholder:text-text-secondary sm:text-sm";
export const FIELD_CLASS = `${FIELD_BASE} border-border-control`;
export const LABEL_CLASS = "block text-[13px] leading-[18px] font-semibold";

/** Pilihan dengan panah yang sama di semua browser. `label` selalu dibaca pembaca layar. */
export function Select({
  label,
  labelHidden = false,
  quiet = false,
  className,
  children,
  ...rest
}: Omit<SelectHTMLAttributes<HTMLSelectElement>, "id"> & {
  readonly label: ReactNode;
  readonly labelHidden?: boolean;
  /** Garis tipis untuk saringan daftar, supaya tidak menyaingi isi daftarnya. */
  readonly quiet?: boolean;
}) {
  const id = useId();
  return (
    <div className={className}>
      <label htmlFor={id} className={labelHidden ? "sr-only" : cx(LABEL_CLASS, "mb-1.5")}>
        {label}
      </label>
      <div className="relative">
        <select
          id={id}
          className={cx(
            FIELD_BASE,
            "appearance-none truncate pr-8",
            quiet
              ? "border-hairline font-medium transition-colors hover:border-border-control"
              : "border-border-control",
          )}
          {...rest}
        >
          {children}
        </select>
        <ChevronDown
          className="pointer-events-none absolute top-1/2 right-2.5 h-4 w-4 -translate-y-1/2 text-text-primary"
          aria-hidden="true"
        />
      </div>
    </div>
  );
}

/** Pilihan pendek yang semuanya terlihat. Radio bawaan, jadi tombol panah memindahkan pilihannya. */
export function Segmented<T extends string>({
  label,
  options,
  value,
  onChange,
  className,
}: {
  readonly label: string;
  readonly options: readonly { readonly value: T; readonly label: string }[];
  readonly value: T;
  readonly onChange: (value: T) => void;
  readonly className?: string;
}) {
  const name = useId();
  return (
    <fieldset className={className}>
      <legend className="sr-only">{label}</legend>
      <div className="grid auto-cols-fr grid-flow-col gap-1 rounded-control bg-surface-subtle p-1">
        {options.map((option) => (
          <label key={option.value} className="relative block cursor-pointer">
            <input
              type="radio"
              name={name}
              value={option.value}
              checked={option.value === value}
              onChange={() => onChange(option.value)}
              className="peer absolute inset-0 appearance-none rounded-md"
            />
            <span className="relative flex min-h-11 items-center justify-center rounded-md px-1 py-1 text-center text-sm leading-5 font-semibold text-text-secondary transition-colors peer-checked:bg-text-primary peer-checked:text-surface-card peer-not-checked:hover:bg-hairline">
              {option.label}
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** Saklar untuk izin. Keadaannya selalu ditulis juga di sebelahnya, tidak lewat warna saja. */
export function Switch({
  checked,
  label,
  disabled = false,
  onClick,
}: {
  readonly checked: boolean;
  readonly label: string;
  readonly disabled?: boolean;
  readonly onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className="inline-flex h-11 w-14 shrink-0 items-center justify-center rounded-control disabled:cursor-not-allowed disabled:opacity-60"
    >
      <span
        className={cx(
          "relative h-7 w-12 rounded-full border transition-colors",
          checked ? "border-status-ok bg-status-ok" : "border-border-control bg-surface-card",
        )}
      >
        <span
          className={cx(
            "absolute top-1/2 h-5 w-5 -translate-y-1/2 rounded-full transition-[left]",
            checked ? "left-[23px] bg-surface-card" : "left-[3px] bg-border-control",
          )}
        />
      </span>
    </button>
  );
}

// ---------------------------------------------------------------------------
// Permukaan & struktur
// ---------------------------------------------------------------------------

export function Card({ className, ...rest }: HTMLAttributes<HTMLElement>) {
  return (
    <section
      className={cx("rounded-card border border-hairline bg-surface-card p-4 sm:p-6", className)}
      {...rest}
    />
  );
}

export const PAGE_TITLE_CLASS =
  "text-[26px] leading-8 font-extrabold tracking-[-0.03em] text-balance md:text-[34px] md:leading-10";

export function PageHeader({
  title,
  description,
  media,
}: {
  readonly title: ReactNode;
  readonly description: ReactNode;
  readonly media?: ReactNode;
}) {
  const { session } = useSession();
  return (
    <div className={cx("flex justify-between gap-4", media ? "items-center" : "items-start")}>
      {media}
      <div className="min-w-0 flex-1">
        <h1 className={PAGE_TITLE_CLASS}>{title}</h1>
        <p className="mt-1 max-w-3xl text-[15px] leading-[22px] text-text-secondary">
          {description}
        </p>
      </div>
      {session?.workspace.isDemo && (
        <span className="flex shrink-0 items-center text-[13px] font-medium text-text-secondary max-md:hidden md:min-h-11">
          Data contoh
        </span>
      )}
    </div>
  );
}

export function CardTitle({
  id,
  children,
  as: Tag = "h2",
}: {
  readonly id?: string;
  readonly children: ReactNode;
  readonly as?: "h2" | "h3";
}) {
  return (
    <Tag id={id} className="text-xl leading-[26px] font-bold tracking-[-0.015em]">
      {children}
    </Tag>
  );
}

/** Logo CariLaba: di bilah samping, di sebelah jawaban Agent, dan di sapaan Agent. */
export function BrandMark({
  size,
  className,
}: {
  readonly size: number;
  readonly className?: string;
}) {
  return (
    <Image
      src="/brand/mark.svg"
      alt=""
      width={size}
      height={size}
      className={className}
      loading="eager"
    />
  );
}

/** Kotak centang besar. Warnanya sama di semua browser; mode kontras tinggi memakai bawaan. */
export function Checkbox({
  className,
  ...rest
}: Omit<InputHTMLAttributes<HTMLInputElement>, "type">) {
  return (
    <span className={cx("relative inline-flex h-6 w-6 shrink-0", className)}>
      <input
        type="checkbox"
        className="peer h-6 w-6 appearance-none rounded-md border-[1.5px] border-border-control bg-surface-card transition-colors checked:border-text-primary checked:bg-text-primary disabled:cursor-not-allowed disabled:border-hairline disabled:bg-surface-subtle forced-colors:appearance-auto"
        {...rest}
      />
      <Check
        className="pointer-events-none absolute inset-0 m-auto h-4 w-4 text-surface-card opacity-0 peer-checked:opacity-100 forced-colors:hidden"
        strokeWidth={3}
        aria-hidden="true"
      />
    </span>
  );
}

// ---------------------------------------------------------------------------
// Status: selalu ikon + teks, tidak pernah warna saja.
// ---------------------------------------------------------------------------

const ICONS: Record<StatusIcon, LucideIcon> = {
  check: Check,
  warning: AlertTriangle,
  cross: X,
  clock: Clock,
  progress: RotateCw,
  info: Info,
};

const TONE_ICON: Record<BadgeTone, StatusIcon> = {
  ok: "check",
  warn: "warning",
  danger: "cross",
  info: "progress",
  neutral: "info",
};

export function Badge({
  tone,
  icon,
  children,
  className,
}: {
  readonly tone: BadgeTone;
  readonly icon?: StatusIcon | undefined;
  readonly children: ReactNode;
  readonly className?: string;
}) {
  const Icon = ICONS[icon ?? TONE_ICON[tone]];
  return (
    <span
      className={cx(
        "inline-flex w-fit items-center gap-1.5 rounded-control px-2.5 py-1.5 text-[13px] leading-[18px] font-semibold",
        getBadgeClasses(tone),
        className,
      )}
    >
      <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
      <span>{children}</span>
    </span>
  );
}

/** Status tenang untuk baris daftar: ikon dan teks tanpa kotak berwarna. */
export function StatusText({
  value,
  className,
}: {
  readonly value: StatusPresentation;
  readonly className?: string;
}) {
  const Icon = ICONS[value.icon ?? TONE_ICON[value.tone]];
  return (
    <span
      className={cx(
        "inline-flex items-start gap-1.5 text-[13px] leading-[18px] font-medium",
        getToneTextClass(value.tone),
        className,
      )}
    >
      <Icon className="mt-px h-4 w-4 shrink-0" aria-hidden="true" />
      <span>{value.label}</span>
    </span>
  );
}

export function Notice({
  tone,
  icon,
  title,
  children,
  role,
  action,
  onDismiss,
  className,
}: {
  readonly tone: BadgeTone;
  readonly icon?: StatusIcon;
  readonly title?: ReactNode;
  readonly children?: ReactNode;
  readonly role?: "alert" | "status" | "note";
  readonly action?: ReactNode;
  readonly onDismiss?: () => void;
  readonly className?: string;
}) {
  const Icon = ICONS[icon ?? (tone === "danger" ? "warning" : TONE_ICON[tone])];
  return (
    <div
      role={role}
      className={cx(
        "flex flex-wrap items-center gap-x-4 gap-y-3 rounded-xl p-3.5 text-sm leading-5",
        // Abu-abunya hampir sama dengan latar halaman, jadi yang netral memakai kartu bergaris.
        tone === "neutral" ? "border border-hairline bg-surface-card" : getBadgeClasses(tone),
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 basis-56 items-start gap-3">
        <Icon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        <div className="min-w-0">
          {title && <p className="font-semibold">{title}</p>}
          {children && <div className={cx(Boolean(title) && "mt-0.5")}>{children}</div>}
        </div>
      </div>
      {action}
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          className="-my-2 min-h-11 rounded-control px-2 text-[13px] font-semibold underline"
        >
          Tutup
        </button>
      )}
    </div>
  );
}

/** Gagal memuat data: sebut penyebabnya, pastikan harga aman, dan beri satu langkah lanjut. */
export function LoadError({
  message,
  onRetry,
}: {
  readonly message: string;
  readonly onRetry: () => void;
}) {
  return (
    <Notice
      tone="danger"
      role="alert"
      title="Data belum bisa dimuat"
      action={<Button onClick={onRetry}>Coba lagi</Button>}
    >
      {message} Harga toko tidak berubah.
    </Notice>
  );
}

export function EmptyState({
  title,
  icon: Icon,
  children,
  action,
}: {
  readonly title: string;
  readonly icon: LucideIcon;
  readonly children?: ReactNode;
  readonly action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center px-4 py-8 text-center">
      <span
        aria-hidden="true"
        className="inline-flex h-14 w-14 items-center justify-center rounded-full bg-surface-subtle text-text-secondary"
      >
        <Icon className="h-6 w-6" />
      </span>
      <p className="mt-3 text-base leading-[22px] font-semibold [overflow-wrap:anywhere]">
        {title}
      </p>
      {children && (
        <p className="mt-1 max-w-sm text-sm leading-5 text-text-secondary">{children}</p>
      )}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function SkeletonRows({
  rows = 3,
  label,
  className = "h-16",
}: {
  readonly rows?: number;
  readonly label: string;
  readonly className?: string;
}) {
  return (
    <div aria-busy="true" className="space-y-2.5">
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }, (_, i) => (
        <div
          key={i}
          aria-hidden="true"
          className={cx("animate-pulse rounded-xl bg-hairline/60", className)}
        />
      ))}
    </div>
  );
}

/**
 * Pindah halaman untuk daftar berbasis cursor. Tidak tampil bila semuanya muat di satu halaman, dan
 * tombol yang tidak ada tujuannya ikut hilang; letak tombol satunya tidak bergeser.
 */
export function Pagination({
  label,
  page,
  pageCount,
  hasNext,
  busy = false,
  bare = false,
  onPrevious,
  onNext,
}: {
  readonly label: string;
  readonly page: number;
  /** Bila jumlah halamannya diketahui. */
  readonly pageCount?: number;
  readonly hasNext: boolean;
  /** Di luar kartu: tanpa garis dan jarak tepi. */
  readonly bare?: boolean;
  readonly busy?: boolean;
  readonly onPrevious: () => void;
  readonly onNext: () => void;
}) {
  if (page === 1 && !hasNext) return null;
  return (
    <nav
      aria-label={label}
      className={cx(
        "grid grid-cols-[1fr_auto_1fr] items-center gap-3",
        !bare && "border-hairline max-sm:mt-4 sm:border-t sm:px-6 sm:py-4",
      )}
    >
      <Button
        variant="quiet"
        disabled={busy}
        onClick={onPrevious}
        className={cx("justify-self-start", page === 1 && "invisible")}
      >
        Sebelumnya
      </Button>
      <p aria-live="polite" className="text-[13px] leading-[18px] font-medium text-text-secondary">
        Halaman {page}
        {pageCount !== undefined && ` dari ${pageCount}`}
      </p>
      <Button
        variant="quiet"
        disabled={busy}
        onClick={onNext}
        className={cx("justify-self-end", !hasNext && "invisible")}
      >
        Berikutnya
      </Button>
    </nav>
  );
}

// ---------------------------------------------------------------------------
// Pesan singkat di bawah layar, selalu terlihat walau halaman sedang digulir.
// ---------------------------------------------------------------------------

export interface ToastMessage {
  readonly title: string;
  readonly detail?: string;
  readonly tone?: "ok" | "neutral";
}

export function ToastBar({
  icon,
  title,
  detail,
  children,
}: {
  readonly icon: StatusIcon;
  readonly title: string;
  readonly detail?: string | undefined;
  readonly children: ReactNode;
}) {
  const Icon = ICONS[icon];
  return (
    <div className="on-dark fixed inset-x-4 bottom-[calc(4.5rem+env(safe-area-inset-bottom))] z-40 mx-auto flex max-w-[560px] animate-rise items-center gap-3 rounded-card bg-emphasis py-3 pr-3 pl-4 text-on-emphasis shadow-xl md:bottom-6 md:left-26 full:left-71">
      <Icon
        className={cx("h-5 w-5 shrink-0", icon === "check" && "text-emphasis-ok")}
        aria-hidden="true"
      />
      <div className="min-w-0 flex-1">
        <p className="text-sm leading-5 font-semibold">{title}</p>
        {detail && <p className="text-[13px] leading-[18px] text-emphasis-muted">{detail}</p>}
      </div>
      {children}
    </div>
  );
}

const TOAST_MS = 8000;

/** Wadah status selalu ada di halaman supaya pembaca layar mengumumkan isinya saat berubah. */
export function Toast({
  message,
  onClose,
}: {
  readonly message: ToastMessage | null;
  readonly onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const hide = useEffectEvent(() => {
    if (!ref.current?.contains(document.activeElement)) onClose();
  });

  useEffect(() => {
    if (!message) return;
    const timer = setTimeout(() => hide(), TOAST_MS);
    return () => clearTimeout(timer);
  }, [message]);

  return (
    <div ref={ref} role="status">
      {message && (
        <ToastBar
          icon={message.tone === "neutral" ? "info" : "check"}
          title={message.title}
          detail={message.detail}
        >
          <button
            type="button"
            aria-label="Tutup pesan"
            onClick={onClose}
            className="-my-1 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-control transition-colors hover:bg-white/10 active:bg-white/20"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </ToastBar>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Dialog: <dialog> native → fokus terkunci, Escape, dan fokus kembali ke pemicu.
// Di ponsel tampil sebagai lembar bawah dengan aksi yang tetap terlihat.
// ---------------------------------------------------------------------------

interface DialogProps {
  readonly title: ReactNode;
  readonly description?: ReactNode;
  /** Gambar di kiri judul. */
  readonly media?: ReactNode;
  /** Keterangan pendek di atas judul. */
  readonly kicker?: ReactNode;
  readonly closeLabel: string;
  /** Saat true (mutasi berjalan) dialog tidak dapat ditutup. */
  readonly locked?: boolean;
  readonly size?: "sm" | "md" | "lg";
  readonly onClose: () => void;
  readonly children: ReactNode;
}

function useModal(onClose: () => void, locked = false) {
  const ref = useRef<HTMLDialogElement>(null);

  // Ditutup sebelum elemennya dilepas, supaya browser mengembalikan fokus ke tombol pembukanya.
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    if (!node.open) node.showModal();
    return () => node.close();
  }, []);

  return {
    ref,
    onCancel: (event: SyntheticEvent) => {
      event.preventDefault();
      if (!locked) onClose();
    },
    onClose: () => {
      const node = ref.current;
      if (!node || node.open) return;
      if (locked) node.showModal();
      else onClose();
    },
  };
}

const DIALOG_WIDTH = { sm: "sm:max-w-[520px]", md: "sm:max-w-[640px]", lg: "sm:max-w-[840px]" };

export function Dialog({
  title,
  description,
  media,
  kicker,
  closeLabel,
  locked = false,
  size = "md",
  onClose,
  children,
}: DialogProps) {
  const titleId = useId();
  const modal = useModal(onClose, locked);

  return (
    <dialog
      {...modal}
      aria-labelledby={titleId}
      className={cx(
        "mt-auto max-h-[92dvh] w-full max-w-none flex-col overflow-hidden rounded-t-card bg-surface-card text-text-primary shadow-2xl backdrop:bg-black/55 open:flex open:animate-rise sm:m-auto sm:max-h-[88dvh] sm:rounded-card",
        DIALOG_WIDTH[size],
      )}
    >
      <div className="flex items-start justify-between gap-3 px-4 pt-4 sm:gap-4 sm:px-7 sm:pt-7">
        <div className="flex min-w-0 items-start gap-3 sm:gap-4">
          {media}
          <div className="min-w-0">
            {kicker}
            <h2
              id={titleId}
              className="text-[22px] leading-7 font-bold tracking-[-0.02em] text-balance [overflow-wrap:anywhere] sm:text-2xl sm:leading-8"
            >
              {title}
            </h2>
            {description && (
              <div className="mt-1 text-sm leading-5 text-text-secondary">{description}</div>
            )}
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          disabled={locked}
          aria-label={closeLabel}
          className={cx(
            "inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-control bg-surface-subtle hover:bg-hairline active:bg-hairline",
            locked && "invisible",
          )}
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
      {children}
    </dialog>
  );
}

/**
 * Rincian satu baris atau satu kartu: lembar di sisi kanan, atau dari bawah di ponsel. Daftarnya tetap
 * terlihat di belakang, jadi pemilik tidak kehilangan tempatnya.
 */
export function Sheet({
  cover,
  media,
  title,
  description,
  closeLabel,
  footer,
  onClose,
  children,
}: {
  /** Gambar selebar lembar, di atas judul. */
  readonly cover?: ReactNode;
  /** Gambar kecil di kiri judul. */
  readonly media?: ReactNode;
  readonly title: ReactNode;
  readonly description?: ReactNode;
  readonly closeLabel: string;
  readonly footer?: ReactNode;
  readonly onClose: () => void;
  readonly children: ReactNode;
}) {
  const titleId = useId();
  const modal = useModal(onClose);
  return (
    <dialog
      {...modal}
      aria-labelledby={titleId}
      onClick={(event) => event.target === event.currentTarget && onClose()}
      className="mt-auto max-h-[92dvh] w-full max-w-none flex-col overflow-hidden rounded-t-card bg-surface-card text-text-primary shadow-2xl backdrop:bg-black/45 open:flex open:animate-rise sm:my-0 sm:mr-0 sm:ml-auto sm:h-dvh sm:max-h-none sm:max-w-120 sm:rounded-none sm:open:animate-slide"
    >
      <button
        type="button"
        onClick={onClose}
        aria-label={closeLabel}
        className="absolute top-3 right-3 z-10 inline-flex h-11 w-11 items-center justify-center rounded-control border border-hairline bg-surface-card hover:bg-surface-subtle active:bg-hairline sm:top-4 sm:right-4"
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {cover}
        <div
          className={cx(
            "flex items-center gap-4 px-4 sm:px-7",
            cover ? "pt-5" : "pt-4 pr-17 sm:pt-7 sm:pr-20",
          )}
        >
          {media}
          <div className="min-w-0">
            <h2
              id={titleId}
              className="text-[22px] leading-7 font-bold tracking-[-0.02em] text-balance [overflow-wrap:anywhere]"
            >
              {title}
            </h2>
            {description && (
              <div className="mt-1 text-sm leading-5 text-text-secondary">{description}</div>
            )}
          </div>
        </div>
        <div className="space-y-6 px-4 pt-5 pb-6 text-sm sm:px-7">{children}</div>
      </div>
      {footer && (
        <div className="flex gap-3 border-t border-hairline px-4 py-4 *:min-h-12 *:flex-1 sm:px-7">
          {footer}
        </div>
      )}
    </dialog>
  );
}

export function DialogBody({
  className,
  children,
}: {
  readonly className?: string;
  readonly children: ReactNode;
}) {
  return (
    <div
      className={cx(
        "min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4 text-sm sm:px-7 sm:py-5",
        className,
      )}
    >
      {children}
    </div>
  );
}

/** `divided` untuk isi yang bisa digulir: garisnya menandai isi berlanjut di bawah tombol. */
export function DialogFooter({
  divided = false,
  children,
}: {
  readonly divided?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <div
      className={cx(
        "flex flex-wrap items-center justify-end gap-3 px-4 pb-4 max-sm:[&>a]:flex-1 max-sm:[&>button]:flex-1 sm:px-7 sm:pb-7",
        divided ? "border-t border-hairline pt-4 sm:pb-5" : "pt-1",
      )}
    >
      {children}
    </div>
  );
}
