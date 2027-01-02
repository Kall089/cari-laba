"use client";

import type {
  ProposalDetailResponseDto,
  ReviseProposalRequest,
  ReviseProposalResponseDto,
} from "@carilaba/domain";
import { Loader2 } from "lucide-react";
import { useState, type FormEvent } from "react";

import {
  Button,
  cx,
  Dialog,
  DialogBody,
  DialogFooter,
  FIELD_CLASS,
  LABEL_CLASS,
  Notice,
} from "@/components/ui/primitives";
import { ProductImage, StoreMark } from "@/components/ui/product-visuals";
import { apiPost, generateClientUuid } from "@/lib/ui/api-client";
import { displayName, formatDigitsInput, formatIdr } from "@/lib/ui/format";

export function ReviseDialog({
  detail,
  onClose,
  onRevised,
}: {
  readonly detail: ProposalDetailResponseDto;
  readonly onClose: () => void;
  readonly onRevised: (newProposalId: string) => void;
}) {
  const [drafts, setDrafts] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      detail.items.map((item) => [item.listingId, formatDigitsInput(item.targetPrice)]),
    ),
  );
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setErrorMsg(null);
    try {
      const res = await apiPost<ReviseProposalResponseDto>(
        `/api/proposals/${detail.proposal.id}/revise`,
        {
          version: detail.proposal.version,
          changes: detail.items.map((item) => ({
            listingId: item.listingId,
            // Pemilik biasa menulis titik ribuan; kontrak API hanya menerima digit.
            price: (drafts[item.listingId] ?? "").replace(/[.\s]/g, ""),
          })),
        } satisfies ReviseProposalRequest,
        { idempotencyKey: generateClientUuid() },
      );
      onRevised(res.newProposalId);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Harga belum tersimpan.");
      setSaving(false);
    }
  }

  return (
    <Dialog
      title="Ubah harga usulan"
      description="Disimpan sebagai versi baru. Harga toko belum berubah."
      closeLabel="Tutup ubah harga"
      locked={saving}
      onClose={onClose}
    >
      <form onSubmit={(e) => void handleSubmit(e)} className="flex min-h-0 flex-1 flex-col">
        <DialogBody className="space-y-5">
          {detail.items.map((item) => {
            const fieldId = `revise-${item.listingId}`;
            return (
              <div
                key={item.listingId}
                className="grid grid-cols-[2.75rem_minmax(0,1fr)] items-center gap-x-3.5 gap-y-2.5 sm:grid-cols-[2.75rem_minmax(0,1fr)_11rem]"
              >
                <ProductImage name={item.product.name} size={44} />
                <div className="min-w-0">
                  <label htmlFor={fieldId} className={cx(LABEL_CLASS, "text-[15px] leading-5")}>
                    {displayName(item.product.name)}
                    <span className="sr-only">, {displayName(item.connection.displayName)}</span>
                  </label>
                  <p
                    id={`${fieldId}-now`}
                    className="mt-1 flex items-center gap-1.5 text-[13px] leading-5 text-text-secondary"
                  >
                    <StoreMark provider={item.connection.provider} />
                    Sekarang {formatIdr(item.expectedPrice)}
                  </p>
                </div>
                <div className="relative max-sm:col-span-2">
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-base text-text-secondary sm:text-sm"
                  >
                    Rp
                  </span>
                  <input
                    id={fieldId}
                    type="text"
                    inputMode="numeric"
                    autoComplete="off"
                    required
                    aria-describedby={`${fieldId}-now`}
                    value={drafts[item.listingId] ?? ""}
                    onChange={(e) =>
                      setDrafts((prev) => ({ ...prev, [item.listingId]: e.target.value }))
                    }
                    onBlur={(e) =>
                      setDrafts((prev) => ({
                        ...prev,
                        [item.listingId]: formatDigitsInput(e.target.value),
                      }))
                    }
                    className={cx(FIELD_CLASS, "pl-10 font-semibold")}
                  />
                </div>
              </div>
            );
          })}
          <p className="text-[13px] leading-[18px] text-text-secondary">
            Batas bawah adalah harga impas. Batas atas 30% dari harga sekarang. Bila satu harga
            ditolak, semuanya tidak disimpan.
          </p>
          {errorMsg && (
            <Notice tone="danger" role="alert" title="Belum tersimpan">
              {errorMsg}
            </Notice>
          )}
        </DialogBody>
        <DialogFooter divided>
          <Button disabled={saving} onClick={onClose}>
            Batal
          </Button>
          <Button type="submit" variant="primary" disabled={saving}>
            {saving && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
            Simpan usulan
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
