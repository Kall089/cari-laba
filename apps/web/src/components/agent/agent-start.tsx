import { Calculator, ChartColumn, Loader2, SquarePen, type LucideIcon } from "lucide-react";
import Link from "next/link";

import { Banner } from "@/components/ui/blocks";
import { BrandMark, Button, cx } from "@/components/ui/primitives";
import { formatRatePercent, LOW_MARGIN_RATE } from "@/lib/ui/format";

/** Tugas tanpa Gemini: dihitung alur tetap CariLaba, jadi tidak ada data yang dikirim ke luar. */
export interface AgentTasks {
  readonly onCheckThin: () => void;
  readonly onCheckTarget: () => void;
  readonly onPriceOut: () => void;
  readonly onPropose: () => void;
}

export interface AgentStartInfo {
  readonly thinCount: number;
  /** Semua harga yang bisa dihitung sudah sampai target yang sedang dipilih. */
  readonly allReached: boolean;
  readonly incompleteCount: number;
}

interface Tile {
  readonly icon: LucideIcon;
  /** Warnanya mengikuti arti di halaman lain: tipis, cukup untung, belum lengkap. */
  readonly tint: string;
  readonly title: string;
  readonly detail: string;
  readonly href?: string;
  readonly onClick?: () => void;
}

const TILE_CLASS =
  "flex h-full w-full items-center gap-3.5 rounded-xl border border-hairline bg-surface-card px-4 py-3.5 text-left transition-colors hover:border-border-control active:bg-surface-subtle disabled:cursor-not-allowed disabled:text-text-secondary disabled:hover:border-hairline @xl:flex-col @xl:items-start @xl:gap-3 @xl:p-4";

function TileContent({ icon: Icon, tint, title, detail }: Tile) {
  return (
    <>
      <span
        aria-hidden="true"
        className={cx(
          "inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-[10px]",
          tint,
        )}
      >
        <Icon className="h-5 w-5" />
      </span>
      <span className="min-w-0">
        <span className="block text-[15px] leading-5 font-semibold">{title}</span>
        <span className="mt-0.5 block text-[13px] leading-[18px] text-text-secondary">
          {detail}
        </span>
      </span>
    </>
  );
}

/** Layar awal: sapaan di tengah, satu tugas utama, lalu tiga saran yang selalu sama letaknya. */
export function AgentStart({
  info,
  loading,
  targetMargin,
  busy,
  tasks,
}: {
  /** `null` bila jumlahnya belum atau tidak bisa dibaca. Tugasnya tetap bisa dijalankan. */
  readonly info: AgentStartInfo | null;
  /** Selama dibaca tugasnya belum ditulis, supaya tombolnya tidak berganti saat mau ditekan. */
  readonly loading: boolean;
  readonly targetMargin: string;
  readonly busy: boolean;
  readonly tasks: AgentTasks;
}) {
  const target = formatRatePercent(targetMargin);
  const nothingThin = info?.thinCount === 0;
  const incomplete = info?.incompleteCount ?? 0;
  const allReached = nothingThin && info.allReached;
  const task = allReached
    ? {
        title: `Tidak ada harga di bawah target ${target}`,
        detail:
          incomplete > 0
            ? `${incomplete} produk belum ikut dihitung karena modalnya kosong.`
            : "Agent bisa menghitung ulang kapan saja setelah harga atau modalnya berubah.",
        action: null,
      }
    : nothingThin
      ? {
          title: `Masih ada harga di bawah target ${target}`,
          detail: "Lihat mana saja, lalu minta harga barunya.",
          action: { label: `Cek target ${target}`, onClick: tasks.onCheckTarget },
        }
      : {
          title: `Perbaiki ${info ? `${info.thinCount} ` : ""}harga yang untungnya tipis`,
          detail: `Agent menghitung harga baru sampai untungnya ${target}.`,
          action: { label: "Siapkan usulan", onClick: tasks.onPropose },
        };
  const tiles: readonly Tile[] = [
    {
      icon: ChartColumn,
      tint: "bg-action-soft",
      title: "Cek untung tipis",
      detail: `Untungnya ${formatRatePercent(LOW_MARGIN_RATE)} atau kurang`,
      onClick: tasks.onCheckThin,
    },
    {
      icon: Calculator,
      tint: "bg-status-ok-bg",
      title: "Hitung harga baru",
      detail: "Lihat dulu, belum jadi usulan",
      onClick: tasks.onPriceOut,
    },
    {
      icon: SquarePen,
      tint: "bg-warn-bg",
      title: "Isi modal barang",
      detail:
        incomplete > 0 ? `${incomplete} produk belum diisi` : "Supaya untungnya bisa dihitung",
      href: incomplete > 0 ? "/produk?costCompleteness=INCOMPLETE" : "/produk",
    },
  ];

  return (
    <div className="@container my-auto space-y-3 py-2">
      <div className="relative flex flex-col items-center pb-4 text-center">
        {/* Jaringnya berpusat di logo dan memudar sebelum menyentuh judul. */}
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-16 left-1/2 w-[440px] -translate-x-1/2 -translate-y-1/2 [mask-image:linear-gradient(black_58%,transparent_66%)] max-sm:top-14 max-sm:w-[250px]"
        >
          <span className="web-print block w-full opacity-50" />
        </span>
        <BrandMark size={128} className="relative max-sm:h-28 max-sm:w-28" />
        <h2 className="relative -mt-1 text-2xl leading-8 font-bold tracking-[-0.025em] text-balance sm:text-[30px] sm:leading-9">
          Mau mulai dari mana?
        </h2>
        <p className="relative mt-1.5 text-[15px] leading-[22px] text-text-secondary">
          Pilih tugas, atau tulis pertanyaan Anda di bawah.
        </p>
      </div>

      {loading ? (
        <div aria-busy="true" className="h-29 animate-pulse rounded-card bg-hairline/60 sm:h-23">
          <span className="sr-only">Membaca harga dan modal...</span>
        </div>
      ) : (
        <Banner id="fix-heading" title={task.title} detail={task.detail}>
          {task.action && (
            <Button variant="primary" disabled={busy} onClick={task.action.onClick}>
              {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
              {task.action.label}
            </Button>
          )}
        </Banner>
      )}

      <ul aria-label="Saran tugas" className="grid gap-2.5 @xl:grid-cols-3 @xl:gap-3">
        {tiles.map((tile) => (
          <li key={tile.title}>
            {tile.href ? (
              <Link href={tile.href} className={TILE_CLASS}>
                <TileContent {...tile} />
              </Link>
            ) : (
              <button type="button" disabled={busy} onClick={tile.onClick} className={TILE_CLASS}>
                <TileContent {...tile} />
              </button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Pertanyaan lanjutan bila jawabannya tidak punya langkah berikut. Yang baru saja ditanyakan tidak
 * ditawarkan lagi. Jawabannya dari alur tetap, tanpa menunggu izin AI.
 */
export function QuickQuestions({
  targetMargin,
  asked,
  busy,
  tasks,
}: {
  readonly targetMargin: string;
  /** Batas untung di pertanyaan terakhir; kosong untuk pertanyaan bebas. */
  readonly asked: string | undefined;
  readonly busy: boolean;
  readonly tasks: AgentTasks;
}) {
  const questions = [
    ...(asked === undefined
      ? [{ label: "Mana yang untungnya tipis?", onClick: tasks.onCheckThin }]
      : []),
    ...(asked === targetMargin
      ? []
      : [
          {
            label: `Mana yang belum sampai ${formatRatePercent(targetMargin)}?`,
            onClick: tasks.onCheckTarget,
          },
        ]),
  ];
  if (questions.length === 0) return null;
  return (
    <ul aria-label="Pertanyaan lanjutan" className="flex flex-wrap gap-2">
      {questions.map((question) => (
        <li key={question.label}>
          <Button variant="quiet" disabled={busy} onClick={question.onClick}>
            {question.label}
          </Button>
        </li>
      ))}
    </ul>
  );
}
