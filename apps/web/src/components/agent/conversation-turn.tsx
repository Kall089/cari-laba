import type { AgentClarificationOption, MarginReviewAction } from "@carilaba/domain";
import { ChevronRight, Info, Loader2 } from "lucide-react";

import { AgentAnswer } from "@/components/agent/agent-answer";
import { QuickQuestions, type AgentTasks } from "@/components/agent/agent-start";
import { AgentStepList } from "@/components/agent/agent-step-list";
import { AgentAvatar, AgentTurn, OwnerTurn } from "@/components/agent/agent-turn";
import { ProposalPreview } from "@/components/proposals/proposal-preview";
import { Button, Notice, SkeletonRows } from "@/components/ui/primitives";
import { ProductImage } from "@/components/ui/product-visuals";
import { readPriceResult, type PriceScope } from "@/lib/ui/agent-result";
import { buildAgentSteps, type AgentStep } from "@/lib/ui/agent-steps";
import type { ListingInfo } from "@/lib/ui/catalog";
import { formatDayTimeId, lowerFirst } from "@/lib/ui/format";
import { isRunActive, type AgentTurnData } from "@/lib/ui/use-agent-runs";

/** Kalimat selama Agent bekerja, sesuai tugas yang diminta. */
const WORKING_TITLE: Record<MarginReviewAction, string> = {
  ANALYSIS_ONLY: "Sedang memeriksa untung",
  RECOMMEND: "Sedang menghitung harga baru",
  PROPOSE: "Sedang menyiapkan usulan",
};

export interface TurnHandlers {
  readonly tasks: AgentTasks;
  readonly onNextStep: (action: "RECOMMEND" | "PROPOSE", scope: PriceScope) => void;
  readonly onSelectOption: (turn: AgentTurnData, option: AgentClarificationOption) => void;
  readonly onReconnect: () => void;
}

/** Satu pertanyaan dan jawabannya. Tombol lanjutan hanya ada di giliran terakhir. */
export function ConversationTurn({
  turn,
  isLast,
  busy,
  lostReason,
  targetMargin,
  listings,
  handlers,
}: {
  readonly turn: AgentTurnData;
  readonly isLast: boolean;
  readonly busy: boolean;
  readonly lostReason: string | null;
  readonly targetMargin: string;
  readonly listings: ReadonlyMap<string, ListingInfo>;
  readonly handlers: TurnHandlers;
}) {
  const { request, status } = turn;
  const active = isRunActive(status) && lostReason === null;
  const steps = buildAgentSteps(turn.events, active);
  const outcomes = turn.events.filter((event) => event.payload.type !== "progress");
  const hasProposal = outcomes.some((event) => event.payload.type === "proposal_ref");
  const disclaimers = [
    ...new Set(
      outcomes.flatMap(({ payload }) =>
        payload.type === "response_summary" ? payload.disclaimers : [],
      ),
    ),
  ];
  const evidenceOf = (fixedFlow: boolean) =>
    steps.length > 0 || disclaimers.length > 0 ? { steps, disclaimers, fixedFlow } : null;
  const startedAt = turn.events[0]?.createdAt;
  const quickQuestions = (asked?: string) =>
    isLast &&
    !active && (
      <QuickQuestions
        targetMargin={targetMargin}
        asked={asked}
        busy={busy}
        tasks={handlers.tasks}
      />
    );

  const ownerPrompt = request?.message ?? turn.userMessage ?? null;

  return (
    <>
      {ownerPrompt ? (
        <OwnerTurn at={turn.sentAt}>{ownerPrompt}</OwnerTurn>
      ) : (
        startedAt && (
          <p className="text-center text-[13px] leading-[18px] text-text-secondary">
            Percakapan {lowerFirst(formatDayTimeId(startedAt))}.
          </p>
        )
      )}

      {active &&
        outcomes.length === 0 &&
        (request || status ? (
          <AgentWorking
            title={
              request?.workflow ? WORKING_TITLE[request.workflow.action] : "Sedang mencari jawaban"
            }
            steps={steps}
          />
        ) : (
          <SkeletonRows rows={2} label="Membuka percakapan..." className="h-28" />
        ))}

      {outcomes.map(({ eventId, payload, createdAt }) => {
        if (payload.type === "response_summary") {
          // Untuk alur tetap (tanpa blocks), ringkasan usulan sudah tampil sebagai pratinjau dengan harganya.
          const hasDynamicBlocks = Array.isArray(payload.blocks) && payload.blocks.length > 0;
          if (hasProposal && !hasDynamicBlocks) return null;
          const result = readPriceResult(payload.facts);
          return (
            <AgentAnswer
              key={eventId}
              title={payload.title}
              body={payload.body}
              at={createdAt}
              result={result}
              {...(payload.blocks ? { blocks: payload.blocks } : {})}
              listings={listings}
              evidence={evidenceOf(result !== null)}
              actions={
                isLast && result?.canPropose ? (
                  <div className="flex flex-wrap gap-2.5">
                    {result.rows.every((row) => row.newPrice === null) && (
                      <Button
                        disabled={busy}
                        onClick={() => handlers.onNextStep("RECOMMEND", result.scope)}
                      >
                        Hitung harga barunya dulu
                      </Button>
                    )}
                    <Button
                      variant="primary"
                      disabled={busy}
                      onClick={() => handlers.onNextStep("PROPOSE", result.scope)}
                    >
                      Siapkan usulan
                    </Button>
                  </div>
                ) : (
                  quickQuestions(request?.workflow?.maxMarginPct)
                )
              }
            />
          );
        }
        if (payload.type === "clarification") {
          const canReply = isLast && payload.options.length > 0;
          return (
            <AgentTurn
              key={eventId}
              title={payload.question}
              at={createdAt}
              {...(canReply ? { detail: "Pilih satu untuk melanjutkan." } : {})}
            >
              {canReply && (
                <ClarificationOptions
                  options={payload.options}
                  disabled={busy}
                  onSelect={(option) => handlers.onSelectOption(turn, option)}
                />
              )}
            </AgentTurn>
          );
        }
        if (payload.type === "proposal_ref") {
          return (
            <ProposalPreview
              key={eventId}
              proposalId={payload.proposalId}
              itemCount={payload.itemCount}
              expiresAt={payload.expiresAt}
              at={createdAt}
              evidence={evidenceOf(false)}
            />
          );
        }
        if (payload.type === "error") {
          return (
            <AgentNotice
              key={eventId}
              title="Agent berhenti di tengah jalan"
              text={`${payload.message} Tidak ada harga yang berubah.`}
              {...(isLast && payload.fallbackAvailable
                ? { action: "Pakai alur tetap", onAction: handlers.tasks.onCheckThin }
                : {})}
            />
          );
        }
        return null;
      })}

      {!active && lostReason === null && outcomes.length === 0 && (
        <AgentTurn
          title="Tidak ada jawaban yang tersimpan"
          detail="Coba tanyakan lagi. Tidak ada harga yang berubah."
          actions={quickQuestions()}
        />
      )}
      {lostReason !== null && (
        <AgentNotice
          title={request ? "Kabar dari Agent terputus" : "Percakapan belum bisa dibuka"}
          text={`${lostReason} Tidak ada harga yang berubah.`}
          action="Coba lagi"
          onAction={handlers.onReconnect}
        />
      )}
    </>
  );
}

function AgentWorking({
  title,
  steps,
}: {
  readonly title: string;
  readonly steps: readonly AgentStep[];
}) {
  return (
    <AgentTurn
      title={title}
      detail="Harga toko belum berubah."
      actions={
        <p className="flex items-start gap-2 text-[13px] leading-[18px] text-text-secondary">
          <Info className="mt-px h-4 w-4 shrink-0" aria-hidden="true" />
          Boleh buka halaman lain. Hasilnya tersimpan di Percakapan lama.
        </p>
      }
    >
      <div className="mt-4 mb-1 border-t border-hairline pt-4">
        {steps.length === 0 ? (
          <p className="flex items-center gap-3 text-[15px] leading-[22px] text-text-secondary">
            <Loader2 className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />
            Menunggu langkah pertama...
          </p>
        ) : (
          <AgentStepList steps={steps} />
        )}
      </div>
    </AgentTurn>
  );
}

function AgentNotice({
  title,
  text,
  action,
  onAction,
}: {
  readonly title: string;
  readonly text: string;
  readonly action?: string;
  readonly onAction?: () => void;
}) {
  return (
    <div className="flex gap-2.5 sm:gap-3">
      <AgentAvatar />
      <Notice
        tone="danger"
        role="alert"
        title={title}
        action={action && <Button onClick={onAction}>{action}</Button>}
        className="min-w-0 flex-1 rounded-card rounded-tl-[4px]"
      >
        {text}
      </Notice>
    </div>
  );
}

/** Pilihan jawaban dari backend. Barang tampil dengan gambarnya supaya cepat dikenali. */
function ClarificationOptions({
  options,
  disabled,
  onSelect,
}: {
  readonly options: readonly AgentClarificationOption[];
  readonly disabled: boolean;
  readonly onSelect: (option: AgentClarificationOption) => void;
}) {
  return (
    <ul className="mt-3 divide-y divide-hairline border-y border-hairline">
      {options.map((option) => (
        <li key={option.id}>
          <button
            type="button"
            disabled={disabled}
            onClick={() => onSelect(option)}
            className="group flex min-h-16 w-full items-center gap-3.5 py-3 text-left disabled:cursor-not-allowed disabled:text-text-secondary"
          >
            {["product", "listing", "variant"].includes(option.kind) && (
              <ProductImage name={option.label} size={44} />
            )}
            <span className="min-w-0 flex-1">
              <span className="block text-[15px] leading-[22px] font-semibold group-hover:underline group-hover:underline-offset-4">
                {option.label}
              </span>
              {option.description && (
                <span className="block text-sm leading-5 text-text-secondary">
                  {option.description}
                </span>
              )}
            </span>
            <ChevronRight className="h-5 w-5 shrink-0 text-text-secondary" aria-hidden="true" />
          </button>
        </li>
      ))}
    </ul>
  );
}
