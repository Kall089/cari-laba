import { Check, Loader2, Minus, X, type LucideIcon } from "lucide-react";

import { cx } from "@/components/ui/primitives";
import type { AgentStep } from "@/lib/ui/agent-steps";

const STEP_STATE: Record<
  AgentStep["state"],
  { readonly icon: LucideIcon; readonly dot: string; readonly text: string }
> = {
  running: { icon: Loader2, dot: "bg-info-bg [&>svg]:animate-spin", text: "sedang berjalan" },
  done: { icon: Check, dot: "bg-status-ok-bg text-status-ok", text: "selesai" },
  failed: { icon: X, dot: "bg-danger-bg text-danger", text: "gagal" },
  passed: {
    icon: Minus,
    dot: "bg-surface-subtle text-text-secondary",
    text: "dilewati ke langkah berikutnya",
  },
};

/** Langkah yang benar-benar dilaporkan backend, bukan perkiraan atau hitungan waktu. */
export function AgentStepList({
  steps,
  className,
}: {
  readonly steps: readonly AgentStep[];
  readonly className?: string;
}) {
  return (
    <ol className={className}>
      {steps.map((step, index) => {
        const { icon: Icon, dot, text } = STEP_STATE[step.state];
        return (
          <li key={step.id} className="relative flex gap-3.5 pb-5 last:pb-0">
            {index < steps.length - 1 && (
              <span
                aria-hidden="true"
                className="absolute top-8 bottom-1 left-3.5 w-px bg-border-control/40"
              />
            )}
            <span
              className={cx(
                "inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full",
                dot,
              )}
            >
              <Icon className="h-4 w-4" aria-hidden="true" />
            </span>
            <div className="min-w-0 flex-1 pt-[3px]">
              <p
                className={cx(
                  "text-[15px] leading-[22px]",
                  step.state === "running" ? "font-semibold" : "font-medium",
                )}
              >
                {step.label}
                <span className="sr-only">, {text}</span>
              </p>
              {step.state === "failed" && (
                <p className="mt-0.5 text-sm leading-5 text-text-secondary">{step.message}</p>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
