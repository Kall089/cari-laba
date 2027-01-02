"use client";

import { Moon, Sun } from "lucide-react";

import { useTheme } from "@/lib/ui/use-theme";

/** Tombol ganti mode. Tulisannya menyebut mode yang akan dipakai setelah ditekan. */
export function ThemeToggle({
  className,
  labelClassName,
}: {
  readonly className: string;
  readonly labelClassName?: string;
}) {
  const { dark, toggle } = useTheme();
  const Icon = dark ? Sun : Moon;
  const label = dark ? "Mode terang" : "Mode gelap";
  return (
    <button type="button" title={label} onClick={toggle} className={className}>
      <Icon className="h-5 w-5 shrink-0" aria-hidden="true" />
      <span className={labelClassName}>{label}</span>
    </button>
  );
}
