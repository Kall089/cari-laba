import { Lock, SendHorizontal } from "lucide-react";
import type { FormEvent } from "react";

import { Button } from "@/components/ui/primitives";

/** Batas panjang pesan di kontrak API. */
const MAX_LENGTH = 4000;

/** Kotak tanya selalu di bawah percakapan, di tempat yang sama pada semua keadaan. */
export function AgentComposer({
  message,
  placeholder,
  locked,
  sending,
  onChange,
  onSend,
}: {
  readonly message: string;
  readonly placeholder: string;
  /** Agent masih bekerja, atau menunggu jawaban izin. */
  readonly locked: boolean;
  readonly sending: boolean;
  readonly onChange: (value: string) => void;
  readonly onSend: () => void;
}) {
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (message.trim() && !locked && !sending) onSend();
  };
  return (
    <div>
      <form
        onSubmit={submit}
        className="flex items-end gap-2 rounded-card border border-border-control bg-surface-card p-2 pl-4 focus-within:outline-3 focus-within:outline-offset-2 focus-within:outline-focus-ring"
      >
        <label htmlFor="agent-message" className="sr-only">
          Pertanyaan untuk Agent
        </label>
        <textarea
          id="agent-message"
          rows={1}
          value={message}
          maxLength={MAX_LENGTH}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            }
          }}
          placeholder={placeholder}
          className="field-sizing-content max-h-36 min-h-11 min-w-0 flex-1 resize-none bg-transparent py-2.5 text-base leading-6 outline-none placeholder:text-text-secondary sm:text-[15px]"
        />
        <Button
          type="submit"
          variant="primary"
          disabled={locked || sending || message.trim() === ""}
          aria-label="Kirim"
          className="w-11 shrink-0 px-0!"
        >
          <SendHorizontal className="h-5 w-5" aria-hidden="true" />
        </Button>
      </form>
      <p className="mt-2.5 flex items-center justify-center gap-1.5 text-[13px] leading-[18px] text-text-secondary max-md:hidden [@media(max-height:760px)]:hidden">
        <Lock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        Menulis &quot;setuju&quot; di sini tidak mengubah harga toko.
      </p>
    </div>
  );
}
