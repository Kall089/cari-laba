"use client";

import type { SummaryResponseDto } from "@carilaba/domain";
import { MessageSquareText, Package, Wallet, type LucideIcon } from "lucide-react";
import Link from "next/link";
import { useId, type ReactNode } from "react";

import { cx, Segmented, Switch } from "@/components/ui/primitives";
import { StoreMark } from "@/components/ui/product-visuals";
import type { SavedConversation } from "@/lib/ui/agent-recent";
import {
  displayName,
  formatDayTimeId,
  formatRatePercent,
  lowerFirst,
  relativeBarPercent,
} from "@/lib/ui/format";

const TARGET_OPTIONS = ["0.10", "0.15", "0.20", "0.25"].map((value) => ({
  value,
  label: formatRatePercent(value),
}));

export interface AgentSources {
  readonly productCount: number;
  readonly incompleteCount: SummaryResponseDto["incompleteCostCount"];
  readonly stores: readonly {
    readonly provider: string;
    readonly name: string;
    readonly feeRate: string;
  }[];
  readonly readAt: string | null;
}

/** Panel kanan di layar lebar; di layar kecil isinya dibuka lewat tombol Pengaturan. */
export function AgentPanel({
  targetMargin,
  onTargetChange,
  consentGranted,
  consentBusy,
  onToggleConsent,
  sources,
  conversations,
  currentConversationId,
  onOpenConversation,
}: {
  readonly targetMargin: string;
  readonly onTargetChange: (value: string) => void;
  readonly consentGranted: boolean;
  readonly consentBusy: boolean;
  readonly onToggleConsent: () => void;
  /** `null` selama masih dibaca atau bila gagal dibaca. */
  readonly sources: AgentSources | null;
  /** `null` selama belum terbaca. */
  readonly conversations: readonly SavedConversation[] | null;
  readonly currentConversationId: string | null;
  readonly onOpenConversation: (conversationId: string) => void;
}) {
  return (
    <div className="divide-y divide-hairline *:py-6 *:first:pt-0 *:last:pb-0">
      <PanelSection
        title="Target untung"
        detail={`Harga baru dihitung sampai untungnya ${formatRatePercent(targetMargin)}.`}
      >
        <Segmented
          label="Target untung"
          options={TARGET_OPTIONS}
          value={targetMargin}
          onChange={onTargetChange}
          className="mt-3.5"
        />
      </PanelSection>

      <section className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className={PANEL_TITLE_CLASS}>AI Google Gemini</h2>
          <p className={PANEL_DETAIL_CLASS}>
            {consentGranted ? "Boleh menjawab pertanyaan bebas." : "Belum diizinkan menjawab."}
          </p>
        </div>
        <Switch
          checked={consentGranted}
          label="Izin memakai AI Google Gemini"
          disabled={consentBusy}
          onClick={onToggleConsent}
        />
      </section>

      {conversations && (
        <PanelSection
          title="Riwayat percakapan"
          {...(conversations.length === 0
            ? { detail: "Seluruh percakapan Anda tersimpan otomatis di sini." }
            : {})}
          action={
            conversations.length > 0 && (
              <Link
                href="/riwayat?category=AGENT"
                className="-my-3 inline-flex min-h-11 items-center rounded-control text-[13px] font-semibold text-text-secondary underline underline-offset-4 hover:text-text-primary"
              >
                Aktivitas
              </Link>
            )
          }
        >
          {conversations.length > 0 && (
            <ul className="-mx-2.5 mt-2 max-h-[340px] space-y-0.5 overflow-y-auto pr-0.5">
              {conversations.map((conv) => (
                <li key={conv.conversationId}>
                  <Link
                    href={`/agent?conversationId=${conv.conversationId}`}
                    aria-current={
                      conv.conversationId === currentConversationId ? "true" : undefined
                    }
                    onClick={(event) => {
                      if (event.metaKey || event.ctrlKey || event.shiftKey) return;
                      event.preventDefault();
                      onOpenConversation(conv.conversationId);
                    }}
                    className="group flex items-start gap-3 rounded-xl px-2.5 py-2 transition-colors hover:bg-surface-subtle active:bg-hairline aria-[current=true]:bg-action-soft"
                  >
                    <PanelIcon icon={MessageSquareText} />
                    <span className="min-w-0 flex-1">
                      <span className="line-clamp-1 text-sm leading-5 font-semibold text-text-primary">
                        {conv.title}
                      </span>
                      {conv.lastPreview && (
                        <span className="mt-0.5 line-clamp-1 block text-xs leading-4 text-text-secondary">
                          {conv.lastPreview}
                        </span>
                      )}
                      <span className="mt-0.5 block text-[11px] leading-4 text-text-secondary/90">
                        {conv.turnCount} giliran · {formatDayTimeId(conv.lastActivityAt)}
                      </span>
                    </span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </PanelSection>
      )}

      {sources && <SourceSection {...sources} />}
    </div>
  );
}

/** Data yang dipakai Agent saat menghitung, supaya pemilik tahu jawabannya dari mana. */
function SourceSection({ productCount, incompleteCount, stores, readAt }: AgentSources) {
  const filled = Math.max(productCount - incompleteCount, 0);
  return (
    <PanelSection title="Data yang dibaca">
      <ul className="mt-4 space-y-4">
        <SourceRow
          media={<PanelIcon icon={Package} />}
          title={`${productCount} produk`}
          detail={
            readAt ? `Diambil ${lowerFirst(formatDayTimeId(readAt))}` : "Belum pernah diambil"
          }
        />
        <SourceRow
          media={<PanelIcon icon={Wallet} />}
          title={`${filled} sudah ada modalnya`}
          detail={
            <span
              aria-hidden="true"
              className="mt-1.5 block h-2 overflow-hidden rounded-[3px] bg-chart-track"
            >
              <span
                className="block h-full rounded-[3px] bg-chart-good"
                style={{ width: `${relativeBarPercent(String(filled), productCount)}%` }}
              />
            </span>
          }
        />
        {stores.map((store) => (
          <SourceRow
            key={store.provider}
            media={<StoreMark provider={store.provider} size="md" />}
            title={displayName(store.name)}
            detail={`Potongan ${formatRatePercent(store.feeRate)}`}
          />
        ))}
      </ul>
    </PanelSection>
  );
}

const PANEL_TITLE_CLASS = "text-[15px] leading-5 font-bold";
const PANEL_DETAIL_CLASS = "mt-0.5 text-[13px] leading-[18px] text-text-secondary";

function PanelSection({
  title,
  detail,
  action,
  children,
}: {
  readonly title: string;
  readonly detail?: string;
  readonly action?: ReactNode;
  readonly children: ReactNode;
}) {
  const id = useId();
  return (
    <section aria-labelledby={id}>
      <div className="flex items-center justify-between gap-3">
        <h2 id={id} className={PANEL_TITLE_CLASS}>
          {title}
        </h2>
        {action}
      </div>
      {detail && <p className={PANEL_DETAIL_CLASS}>{detail}</p>}
      {children}
    </section>
  );
}

function PanelIcon({ icon: Icon }: { readonly icon: LucideIcon }) {
  return (
    <span
      aria-hidden="true"
      className={cx(
        "inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-[10px] bg-surface-subtle transition-colors",
        "group-hover:bg-surface-card group-aria-[current=true]:bg-action-bg group-aria-[current=true]:text-on-action",
      )}
    >
      <Icon className="h-[18px] w-[18px]" />
    </span>
  );
}

function SourceRow({
  media,
  title,
  detail,
}: {
  readonly media: ReactNode;
  readonly title: string;
  readonly detail: ReactNode;
}) {
  return (
    <li className="flex items-center gap-3">
      {media}
      <div className="min-w-0 flex-1">
        <p className="text-sm leading-5 font-semibold">{title}</p>
        <div className="text-[13px] leading-[18px] text-text-secondary">{detail}</div>
      </div>
    </li>
  );
}
