import { Check, X } from "lucide-react";

import { AgentTurn } from "@/components/agent/agent-turn";
import { Button, cx, Dialog, DialogBody, DialogFooter } from "@/components/ui/primitives";

const TITLE = "Boleh pakai AI Google Gemini?";
const DETAIL = "Gemini menyusun jawabannya, angkanya tetap dihitung CariLaba.";

const DATA_LISTS = [
  {
    title: "Yang dikirim",
    icon: Check,
    tone: "text-status-ok",
    items: ["Pertanyaan Anda", "Nama produk, harga, dan modal", "Jumlah terjual per bulan"],
  },
  {
    title: "Yang tidak pernah dikirim",
    icon: X,
    tone: "text-danger",
    items: ["Data pembeli", "Kata sandi dan kunci toko", "Data toko lain"],
  },
] as const;

interface ConsentProps {
  readonly busy: boolean;
  readonly onAllow: () => void;
  readonly onDecline: () => void;
}

function DataLists() {
  return (
    <div className="grid gap-5 sm:grid-cols-2 sm:gap-6">
      {DATA_LISTS.map(({ title, icon: Icon, tone, items }) => (
        <div key={title}>
          <h3 className="text-sm leading-5 font-semibold">{title}</h3>
          <ul className="mt-2 space-y-2 text-sm leading-5">
            {items.map((item) => (
              <li key={item} className="flex items-start gap-2.5">
                <Icon className={cx("mt-0.5 h-4 w-4 shrink-0", tone)} aria-hidden="true" />
                {item}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

function ConsentButtons({ busy, onAllow, onDecline }: ConsentProps) {
  return (
    <>
      <Button disabled={busy} onClick={onDecline}>
        Jangan izinkan
      </Button>
      <Button variant="primary" disabled={busy} onClick={onAllow}>
        {busy ? "Menyimpan..." : "Izinkan Gemini"}
      </Button>
    </>
  );
}

/** Izin diminta sebelum panggilan Gemini pertama (ADR-008/009), dengan isi datanya disebut jelas. */
export function ConsentTurn(props: ConsentProps) {
  return (
    <AgentTurn
      title={TITLE}
      detail={DETAIL}
      actions={
        <div className="flex flex-wrap items-center gap-2.5">
          <ConsentButtons {...props} />
        </div>
      }
    >
      <div className="mt-4 border-t border-hairline pt-4">
        <DataLists />
        <p className="mt-4 mb-1 text-[13px] leading-[18px] text-text-secondary">
          Izinnya bisa dicabut kapan saja di Pengaturan.
        </p>
      </div>
    </AgentTurn>
  );
}

/** Izin yang dinyalakan lewat Pengaturan, dengan penjelasan yang sama. */
export function ConsentDialog(props: ConsentProps) {
  return (
    <Dialog
      title={TITLE}
      description={DETAIL}
      closeLabel="Tutup dialog izin"
      size="sm"
      locked={props.busy}
      onClose={props.onDecline}
    >
      <DialogBody>
        <DataLists />
      </DialogBody>
      <DialogFooter>
        <ConsentButtons {...props} />
      </DialogFooter>
    </Dialog>
  );
}
