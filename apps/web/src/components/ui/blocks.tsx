import { useId, type ComponentProps, type ReactNode } from "react";

import { cx } from "@/components/ui/primitives";

/**
 * Bar di atas halaman, sama di semua halaman: satu keadaan, satu kalimat, dan tombolnya. Sengaja
 * tanpa gambar supaya yang terbaca lebih dulu adalah tugasnya.
 */
export function Banner({
  id,
  title,
  detail,
  children,
}: {
  readonly id: string;
  readonly title: ReactNode;
  readonly detail: ReactNode;
  readonly children?: ReactNode;
}) {
  return (
    <section aria-labelledby={id} className="@container rounded-card bg-action-soft">
      <div className="flex flex-col gap-4 p-4 @xl:flex-row @xl:items-center @xl:gap-6 @xl:px-6 @xl:py-5">
        <div className="min-w-0 flex-1">
          <h2
            id={id}
            className="text-lg leading-6 font-bold tracking-[-0.015em] text-balance @xl:text-xl @xl:leading-[26px]"
          >
            {title}
          </h2>
          <div className="mt-1 text-sm leading-5 text-text-secondary">{detail}</div>
        </div>
        {children && (
          <div className="flex shrink-0 flex-wrap items-center gap-2.5 *:min-h-12 *:px-5 @max-xl:*:grow">
            {children}
          </div>
        )}
      </div>
    </section>
  );
}

/**
 * Kelompok daftar dengan jumlahnya. Radio bawaan, jadi tombol panah memindahkan pilihannya; di
 * ponsel deretannya digeser ke samping.
 */
export function FilterTabs<T extends string>({
  label,
  options,
  value,
  onChange,
}: {
  readonly label: string;
  readonly options: readonly {
    readonly value: T;
    readonly label: string;
    readonly count: number;
  }[];
  readonly value: T;
  readonly onChange: (value: T) => void;
}) {
  const name = useId();
  return (
    <fieldset className="min-w-0">
      <legend className="sr-only">{label}</legend>
      <div className="flex w-fit max-w-full gap-1 overflow-x-auto rounded-control border border-hairline bg-surface-card p-1 [scrollbar-width:none]">
        {options.map((option) => (
          <label key={option.value} className="relative block shrink-0 cursor-pointer">
            <input
              type="radio"
              name={name}
              value={option.value}
              checked={option.value === value}
              onChange={() => onChange(option.value)}
              className="peer absolute inset-x-0 -inset-y-1 appearance-none rounded-md -outline-offset-3!"
            />
            <span className="relative flex min-h-9 items-center gap-1.5 rounded-md px-2 text-sm leading-5 font-semibold whitespace-nowrap text-text-secondary transition-colors peer-checked:bg-text-primary peer-checked:text-surface-card peer-not-checked:hover:bg-surface-subtle peer-not-checked:hover:text-text-primary @2xl:px-3">
              {option.label}
              <span className="font-medium tabular-nums">{option.count}</span>
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/**
 * Daftar dalam satu kartu: judul dan saringannya di atas (`LIST_HEADER_CLASS`), baris selebar kartu
 * (`LIST_BODY_CLASS`), lalu tombol halaman. Di ponsel hanya barisnya yang berkartu supaya
 * saringannya selebar layar.
 */
export function ListCard({ className, ...rest }: ComponentProps<"section">) {
  return (
    <section
      className={cx(
        "@container min-w-0 scroll-mt-4 sm:overflow-hidden sm:rounded-card sm:border sm:border-hairline sm:bg-surface-card",
        className,
      )}
      {...rest}
    />
  );
}

export const LIST_HEADER_CLASS =
  "flex flex-wrap items-center justify-between gap-x-3 gap-y-3 max-sm:mb-3 sm:gap-x-4 sm:px-6 sm:py-4";

export const LIST_BODY_CLASS =
  "border-hairline max-sm:overflow-hidden max-sm:rounded-card max-sm:border max-sm:bg-surface-card sm:border-t";

/** Kepala tabel dan kepala tanggal di dalam daftar. */
export const LIST_BAND_CLASS =
  "bg-surface-subtle px-4 text-[13px] leading-[18px] font-medium text-text-secondary sm:px-6";

/** Baris yang bisa ditekan. Cincin fokusnya digambar ke dalam karena barisnya menyentuh tepi kartu. */
export const ROW_LINK_CLASS =
  "px-4 transition-colors focus-visible:-outline-offset-3 hover:bg-surface-subtle active:bg-hairline/60 sm:px-6";
