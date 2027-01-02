"use client";

import type {
  CostSource,
  PatchProductCostRequest,
  PatchProductCostResponseDto,
  ProductCatalogItemDto,
} from "@carilaba/domain";
import { ChevronDown, Loader2 } from "lucide-react";
import { useState, type FormEvent } from "react";

import {
  COST_FIELDS,
  COST_SOURCE_LABELS,
  COST_SOURCES,
  mapCostFields,
  type CostFieldKey,
} from "@/components/products/cost-fields";
import {
  Button,
  Checkbox,
  cx,
  Dialog,
  DialogBody,
  DialogFooter,
  FIELD_CLASS,
  LABEL_CLASS,
  Notice,
  type ToastMessage,
} from "@/components/ui/primitives";
import { ProductImage } from "@/components/ui/product-visuals";
import { apiPatch, generateClientUuid } from "@/lib/ui/api-client";
import { displayName, formatDigitsInput } from "@/lib/ui/format";

export function CostEditor({
  product,
  onClose,
  onSaved,
}: {
  readonly product: ProductCatalogItemDto;
  readonly onClose: () => void;
  readonly onSaved: (message: ToastMessage) => void;
}) {
  const cost = product.cost;
  const savedSource = (cost?.source ?? {}) as Record<string, unknown>;
  const savedNotes = (cost?.assumptions ?? {}) as Record<string, unknown>;

  const [values, setValues] = useState(() =>
    mapCostFields((key) => formatDigitsInput(cost?.[key] ?? "")),
  );
  const [sources, setSources] = useState(() =>
    mapCostFields<CostSource>(
      (key) => COST_SOURCES.find((source) => source === savedSource[key]) ?? "OWNER_INPUT",
    ),
  );
  const [notes, setNotes] = useState(() =>
    mapCostFields((key) => {
      const saved = savedNotes[key];
      return typeof saved === "string" ? saved : "";
    }),
  );
  const [note, setNote] = useState(typeof savedNotes.note === "string" ? savedNotes.note : "");
  const [extrasOpenAtFirst] = useState(
    () => Boolean(note) || EXTRA_FIELDS.some(({ key }) => cost?.[key]),
  );
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    // Pemilik biasa menulis titik ribuan; kontrak API hanya menerima digit. Kosong tetap null.
    const amounts = mapCostFields((key) => values[key].replace(/[.\s]/g, "") || null);

    const assumptions: Record<string, string> = {};
    if (note.trim()) assumptions.note = note.trim();
    for (const field of COST_FIELDS) {
      if (amounts[field.key] === null || sources[field.key] !== "ESTIMATE") continue;
      const basis = notes[field.key].trim() || note.trim();
      if (!basis) {
        setErrorMsg(`Tulis dasar perkiraan untuk ${field.label.toLowerCase()}.`);
        const input = document.getElementById(`cost-estimate-${field.key}`);
        input?.closest("details")?.setAttribute("open", "");
        input?.focus();
        return;
      }
      assumptions[field.key] = basis;
    }

    setSaving(true);
    setErrorMsg(null);
    try {
      const res = await apiPatch<PatchProductCostResponseDto>(
        `/api/products/${product.id}/cost`,
        {
          expectedVersion: cost?.version ?? 0,
          cost: { ...amounts, currencyCode: "IDR" },
          source: Object.fromEntries(
            COST_FIELDS.filter((field) => amounts[field.key] !== null).map((field) => [
              field.key,
              sources[field.key],
            ]),
          ),
          assumptions,
        } satisfies PatchProductCostRequest,
        { idempotencyKey: generateClientUuid() },
      );
      const stale = res.invalidated.proposalCount;
      onSaved({
        title: "Modal tersimpan",
        detail:
          stale > 0
            ? `${stale} usulan lama tidak berlaku lagi karena modalnya berubah.`
            : "Untung sudah dihitung ulang dengan angka terbaru.",
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Modal belum tersimpan.");
      setSaving(false);
    }
  }

  const inputProps = {
    values,
    sources,
    notes,
    onValue: (key: CostFieldKey, value: string) => {
      if (value === values[key]) return;
      setValues({ ...values, [key]: value });
      // Angka dari toko yang diubah pemilik menjadi angka pemilik sendiri.
      if (COST_SOURCE_LABELS[sources[key]]) setSources({ ...sources, [key]: "OWNER_INPUT" });
    },
    onSource: (key: CostFieldKey, source: CostSource) => setSources({ ...sources, [key]: source }),
    onNote: (key: CostFieldKey, value: string) => setNotes({ ...notes, [key]: value }),
  };

  return (
    <Dialog
      title={`Modal ${displayName(product.name)}`}
      description="Kosongkan bila belum tahu. Isi 0 bila memang tidak ada biaya."
      media={<ProductImage name={product.name} size={56} className="max-sm:hidden" />}
      closeLabel="Tutup isian modal"
      size="sm"
      locked={saving}
      onClose={onClose}
    >
      <form onSubmit={(e) => void handleSubmit(e)} className="flex min-h-0 flex-1 flex-col">
        <DialogBody className="space-y-5">
          {MAIN_FIELDS.map((field) => (
            <CostInput key={field.key} field={field} {...inputProps} />
          ))}
          <details
            className="group rounded-control border border-hairline"
            open={extrasOpenAtFirst}
          >
            <summary className="flex min-h-14 list-none items-center gap-3 rounded-control px-4 py-2 transition-colors hover:bg-surface-subtle [&::-webkit-details-marker]:hidden">
              <span className="min-w-0 flex-1">
                <span className="block text-sm leading-5 font-semibold">Biaya tambahan</span>
                <span className="block text-[13px] leading-[18px] text-text-secondary">
                  Diskon, iklan, retur, dan catatan. Boleh kosong.
                </span>
              </span>
              <ChevronDown
                className="h-5 w-5 shrink-0 text-text-secondary transition-transform group-open:rotate-180"
                aria-hidden="true"
              />
            </summary>
            <div className="space-y-5 border-t border-hairline p-4">
              {EXTRA_FIELDS.map((field) => (
                <CostInput key={field.key} field={field} {...inputProps} />
              ))}
              <div>
                <label htmlFor="cost-note" className={LABEL_CLASS}>
                  Catatan
                </label>
                <input
                  id="cost-note"
                  type="text"
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="Contoh: dari nota supplier bulan ini"
                  className={cx(FIELD_CLASS, "mt-1.5")}
                />
              </div>
            </div>
          </details>
          <p className="text-[13px] leading-[18px] text-text-secondary">
            Potongan toko tidak perlu diisi, sudah diambil dari halaman Toko.
          </p>
          {errorMsg && (
            <Notice tone="danger" role="alert" title="Belum tersimpan">
              {errorMsg}
            </Notice>
          )}
        </DialogBody>
        <DialogFooter divided>
          <Button onClick={onClose} disabled={saving}>
            Batal
          </Button>
          <Button type="submit" variant="primary" disabled={saving}>
            {saving && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
            Simpan modal
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

type CostField = (typeof COST_FIELDS)[number];
const MAIN_FIELDS = COST_FIELDS.filter(({ key }) => key === "cogs" || key === "packaging");
const EXTRA_FIELDS = COST_FIELDS.filter((field) => !MAIN_FIELDS.includes(field));

/** Satu biaya: jumlahnya, dan tanda bila angkanya baru perkiraan. */
function CostInput({
  field,
  values,
  sources,
  notes,
  onValue,
  onSource,
  onNote,
}: {
  readonly field: CostField;
  readonly values: Record<CostFieldKey, string>;
  readonly sources: Record<CostFieldKey, CostSource>;
  readonly notes: Record<CostFieldKey, string>;
  readonly onValue: (key: CostFieldKey, value: string) => void;
  readonly onSource: (key: CostFieldKey, source: CostSource) => void;
  readonly onNote: (key: CostFieldKey, value: string) => void;
}) {
  const { key, label, hint } = field;
  const inputId = `cost-${key}`;
  const filled = values[key].trim() !== "";
  const estimated = sources[key] === "ESTIMATE";
  const origin = COST_SOURCE_LABELS[sources[key]];
  return (
    <div>
      {/* Kotak "Perkiraan" ada di baris label, jadi lebar isian tidak berubah saat angka diketik. */}
      <div className="flex items-center justify-between gap-4">
        <label htmlFor={inputId} className={LABEL_CLASS}>
          {label}
          {hint && <span className="font-normal text-text-secondary"> ({hint})</span>}
        </label>
        {filled && (
          <label className="-my-3 flex min-h-11 shrink-0 cursor-pointer items-center gap-2 text-[13px]">
            <Checkbox
              checked={estimated}
              aria-label={`Perkiraan untuk ${label.toLowerCase()}`}
              onChange={(e) => onSource(key, e.target.checked ? "ESTIMATE" : "OWNER_INPUT")}
            />
            Perkiraan
          </label>
        )}
      </div>
      <div className="relative mt-1.5">
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-base text-text-secondary sm:text-sm"
        >
          Rp
        </span>
        <input
          id={inputId}
          type="text"
          inputMode="numeric"
          autoComplete="off"
          value={values[key]}
          onChange={(e) => onValue(key, e.target.value)}
          onBlur={(e) => onValue(key, formatDigitsInput(e.target.value))}
          placeholder="Belum diisi"
          className={cx(FIELD_CLASS, "pl-10")}
        />
      </div>
      {filled && origin && (
        <p className="mt-1.5 text-[13px] leading-[18px] text-text-secondary">Dari {origin}</p>
      )}
      {filled && estimated && (
        <div className="mt-3">
          <label htmlFor={`cost-estimate-${key}`} className={LABEL_CLASS}>
            Dasar perkiraan
          </label>
          <input
            id={`cost-estimate-${key}`}
            type="text"
            value={notes[key]}
            onChange={(e) => onNote(key, e.target.value)}
            placeholder="Contoh: rata-rata 3 bulan terakhir"
            className={cx(FIELD_CLASS, "mt-1.5")}
          />
        </div>
      )}
    </div>
  );
}
