"use client";

import type { ReactNode } from "react";

import { AgentMarkdown } from "@/components/agent/agent-markdown";
import { AgentStepList } from "@/components/agent/agent-step-list";
import { OwnerAvatar } from "@/components/ui/owner-avatar";
import { BrandMark, cx } from "@/components/ui/primitives";
import { useSession } from "@/components/ui/session-provider";
import type { AgentStep } from "@/lib/ui/agent-steps";
import { displayName, formatTimeId } from "@/lib/ui/format";

export function AgentAvatar({
  size = "sm",
  className,
}: {
  readonly size?: "sm" | "md";
  readonly className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={cx(
        className,
        "inline-flex shrink-0 items-center justify-center rounded-full bg-action-soft",
        size === "md" ? "h-11 w-11" : "h-8 w-8 sm:h-10 sm:w-10",
      )}
    >
      <BrandMark size={40} className={size === "md" ? "h-10 w-10" : "h-7.5 w-7.5 sm:h-9 sm:w-9"} />
    </span>
  );
}

function SentTime({ at, className }: { readonly at: string; readonly className: string }) {
  return (
    <time dateTime={at} className={cx("text-xs leading-4 tabular-nums", className)}>
      {formatTimeId(at)}
    </time>
  );
}

/** Pertanyaan pemilik, di kanan seperti aplikasi pesan pada umumnya. */
export function OwnerTurn({
  at,
  children,
}: {
  readonly at: string | null;
  readonly children: ReactNode;
}) {
  const { session } = useSession();
  const workspace = session?.workspace;
  return (
    <div className="flex items-end justify-end gap-3">
      <div className="flex max-w-[88%] flex-wrap items-end gap-x-4 gap-y-0.5 rounded-card rounded-br-[4px] bg-emphasis px-4 py-2.5 text-on-emphasis sm:max-w-[75%]">
        <p className="text-[15px] leading-[22px] whitespace-pre-line [overflow-wrap:anywhere]">
          <span className="sr-only">Anda: </span>
          {children}
        </p>
        {at && <SentTime at={at} className="mb-0.5 ml-auto text-emphasis-muted" />}
      </div>
      {workspace && (
        <OwnerAvatar
          name={displayName(workspace.name)}
          isDemo={workspace.isDemo}
          size={40}
          className="max-sm:hidden"
        />
      )}
    </div>
  );
}

export interface AgentEvidence {
  readonly steps: readonly AgentStep[];
  readonly disclaimers: readonly string[];
  /** Jawaban ini dihitung alur tetap CariLaba, bukan Gemini. */
  readonly fixedFlow: boolean;
}

/** Giliran Agent: satu gelembung putih, lalu tindakan lanjutannya di bawah gelembung. */
export function AgentTurn({
  title,
  detail,
  at,
  aside,
  footer,
  evidence,
  actions,
  children,
}: {
  readonly title: ReactNode;
  readonly detail?: ReactNode;
  readonly at?: string | null;
  readonly aside?: ReactNode;
  /** Bagian bawah gelembung, misalnya total dan tombolnya. */
  readonly footer?: ReactNode;
  readonly evidence?: AgentEvidence | null;
  readonly actions?: ReactNode;
  readonly children?: ReactNode;
}) {
  const textOnly = !children && !footer;
  return (
    <div className="flex animate-rise gap-2.5 sm:gap-3">
      <AgentAvatar />
      <div className="min-w-0 flex-1 space-y-3">
        <div
          className={cx(
            "overflow-hidden rounded-card rounded-tl-[4px] bg-surface-card",
            // Wadah @container tidak ikut menghitung lebar isinya, jadi jangan dipadukan dengan w-fit.
            textOnly ? "w-fit max-w-full sm:max-w-[88%]" : "@container",
          )}
        >
          <div className="px-4 pt-3.5 pb-3 sm:px-5 sm:pt-4">
            <div className="flex items-start justify-between gap-4">
              <h2 className="text-base leading-[22px] font-bold tracking-[-0.01em] text-balance sm:text-lg sm:leading-6">
                <span className="sr-only">Agent: </span>
                {title}
              </h2>
              {aside}
            </div>
            {detail &&
              (typeof detail === "string" ? (
                <AgentMarkdown content={detail} className="mt-1.5" />
              ) : (
                <div className="mt-1 text-[15px] leading-[22px] text-text-secondary">{detail}</div>
              ))}
            {children}
          </div>
          {footer && (
            <div className="flex items-center gap-4 border-t border-hairline px-4 py-4 max-sm:flex-col max-sm:items-stretch sm:px-5">
              {footer}
            </div>
          )}
          {evidence ? (
            <EvidenceDetails evidence={evidence} at={at ?? null} divided={Boolean(footer)} />
          ) : (
            at && (
              <p className="px-4 pb-3 text-right sm:px-5">
                <SentTime at={at} className="text-text-secondary" />
              </p>
            )
          )}
        </div>
        {actions}
      </div>
    </div>
  );
}

/** Asal angka: langkah yang dilaporkan backend dan catatannya. Dibuka hanya bila pemilik ingin tahu. */
function EvidenceDetails({
  evidence: { steps, disclaimers, fixedFlow },
  at,
  divided,
}: {
  readonly evidence: AgentEvidence;
  readonly at: string | null;
  readonly divided: boolean;
}) {
  return (
    <div className={cx("relative px-4 pb-1 sm:px-5", divided && "border-t border-hairline pt-1")}>
      <details>
        <summary className="inline-flex min-h-11 items-center rounded-control text-sm font-semibold underline underline-offset-4 hover:no-underline">
          Dari mana angka ini?
        </summary>
        <div className="grid gap-6 pt-2 pb-4 @lg:grid-cols-2">
          {steps.length > 0 && (
            <div>
              <h3 className="text-sm leading-5 font-semibold">Yang dikerjakan Agent</h3>
              <AgentStepList steps={steps} className="mt-3" />
            </div>
          )}
          <div>
            <h3 className="text-sm leading-5 font-semibold">Catatan hitungan</h3>
            <ul className="mt-3 space-y-2 text-sm leading-5 text-text-secondary">
              {fixedFlow && <li>Dihitung dengan alur tetap CariLaba, tanpa Gemini.</li>}
              {disclaimers.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </div>
        </div>
      </details>
      {at && (
        <SentTime
          at={at}
          className={cx(
            "absolute right-4 text-text-secondary sm:right-5",
            divided ? "top-4.5" : "top-3.5",
          )}
        />
      )}
    </div>
  );
}
