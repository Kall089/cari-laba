import { Check } from "lucide-react";
import { Fragment } from "react";

import { cx } from "@/components/ui/primitives";

const STAGES = ["Analisis", "Usulan", "Persetujuan", "Verifikasi"] as const;

/** Posisi pemilik di alur produk. `current` 1 sampai 4; `finished` berarti semua tahap selesai. */
export function StageSteps({
  current,
  finished = false,
}: {
  readonly current: 1 | 2 | 3 | 4;
  readonly finished?: boolean;
}) {
  return (
    <div>
      <ol aria-label="Tahap perubahan harga" className="flex items-center gap-2 sm:gap-3">
        {STAGES.map((stage, index) => {
          const done = finished || index < current - 1;
          const active = !done && index === current - 1;
          return (
            <Fragment key={stage}>
              {index > 0 && (
                <li
                  aria-hidden="true"
                  className={cx(
                    "h-0.5 flex-1 rounded-full",
                    finished || index < current ? "bg-status-ok" : "bg-border-control/35",
                  )}
                />
              )}
              <li
                aria-current={active ? "step" : undefined}
                className={cx(
                  "flex items-center gap-2.5 text-sm leading-5",
                  active ? "font-semibold" : "text-text-secondary",
                )}
              >
                <span
                  aria-hidden="true"
                  className={cx(
                    "inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[13px] font-bold",
                    done
                      ? "bg-status-ok text-surface-card"
                      : active
                        ? "bg-text-primary text-surface-card"
                        : "border border-border-control",
                  )}
                >
                  {done ? <Check className="h-4 w-4" strokeWidth={2.5} /> : index + 1}
                </span>
                <span className="max-sm:sr-only">
                  {stage}
                  {done && <span className="sr-only"> (selesai)</span>}
                </span>
              </li>
            </Fragment>
          );
        })}
      </ol>
      <p aria-hidden="true" className="mt-2.5 text-sm leading-5 font-semibold sm:hidden">
        {finished ? "Semua langkah selesai" : `Langkah ${current} dari 4: ${STAGES[current - 1]}`}
      </p>
    </div>
  );
}
