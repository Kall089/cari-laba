import Image from "next/image";

import { cx } from "@/components/ui/primitives";
import { initialsOf } from "@/lib/ui/format";

/** Gambar pemilik toko contoh. Toko sungguhan memakai inisial karena belum ada unggah foto. */
export function OwnerAvatar({
  name,
  isDemo,
  size,
  className,
}: {
  readonly name: string;
  readonly isDemo: boolean;
  readonly size: number;
  readonly className?: string;
}) {
  return isDemo ? (
    <Image
      src="/brand/owner-demo.svg"
      alt=""
      width={size}
      height={size}
      loading="eager"
      className={cx("shrink-0", className)}
    />
  ) : (
    <span
      aria-hidden="true"
      style={{ width: size, height: size, fontSize: size * 0.27 }}
      className={cx(
        "inline-flex shrink-0 items-center justify-center rounded-full bg-emphasis-border font-bold text-on-emphasis",
        className,
      )}
    >
      {initialsOf(name)}
    </span>
  );
}
