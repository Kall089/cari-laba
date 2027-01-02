import { Card, CardTitle, cx } from "@/components/ui/primitives";
import { formatIdr, relativeBarPercent } from "@/lib/ui/format";

/**
 * Empat angka ADR-010 sengaja terpisah supaya perkiraan tidak terbaca sebagai hasil nyata.
 * Semua nilai dari backend; batangnya makin gelap untuk angka yang makin pasti. Di kartu sempit
 * angkanya bertumpuk, di kartu selebar halaman berjajar.
 */
export function ImpactStages({
  initial,
  potential,
  approved,
  verified,
  excludedCount = 0,
  className,
}: {
  /** Hanya ringkasan seluruh toko yang punya potensi awal; detail satu usulan tidak. */
  readonly initial?: string | null;
  readonly potential: string | null;
  readonly approved: string | null;
  readonly verified: string | null;
  readonly excludedCount?: number;
  readonly className?: string;
}) {
  const rows = [
    ...(initial === undefined
      ? []
      : [{ label: "Potensi awal", value: initial, bar: "bg-chart-step-1" }]),
    { label: "Potensi sekarang", value: potential, bar: "bg-chart-step-2" },
    { label: "Disetujui", value: approved, bar: "bg-chart-step-3" },
    { label: "Terbukti", value: verified, bar: "bg-chart-step-4" },
  ];
  const max = Math.max(...rows.map((row) => Number(row.value ?? 0)), 0);
  return (
    <Card aria-labelledby="impact-stages" className={cx("@container flex flex-col", className)}>
      <CardTitle id="impact-stages">
        {initial === undefined ? "Perkiraan tambahan untung" : "Potensi tambahan untung"}
      </CardTitle>
      <p className="mt-1 text-sm leading-5 text-text-secondary">
        {max > 0
          ? "Per bulan, bila penjualan tetap."
          : "Angkanya muncul setelah Agent membuat usulan harga."}
      </p>
      <dl
        className={cx(
          "mt-5 flex flex-1 flex-col justify-between gap-4 text-sm leading-5 @xl:grid @xl:gap-x-6",
          rows.length === 4 ? "@xl:grid-cols-4" : "@xl:grid-cols-3",
        )}
      >
        {rows.map((row) => (
          <div
            key={row.label}
            className="flex flex-wrap items-baseline justify-between gap-x-4 @xl:block"
          >
            <dt className="text-text-secondary">{row.label}</dt>
            <dd className="text-base leading-5 font-bold tabular-nums @xl:mt-0.5 @xl:text-xl @xl:leading-7 @xl:tracking-[-0.02em]">
              {formatIdr(row.value, { fallback: "Belum ada" })}
            </dd>
            <dd aria-hidden="true" className="mt-2 h-3.5 w-full rounded-[4px] bg-chart-track">
              <span
                className={cx("block h-full rounded-[4px]", row.bar)}
                style={{ width: `${relativeBarPercent(row.value, max)}%` }}
              />
            </dd>
          </div>
        ))}
      </dl>
      <p className="mt-5 border-t border-hairline pt-4 text-[13px] leading-[18px] text-text-secondary">
        Ini perkiraan, bukan uang yang sudah diterima.
        {excludedCount > 0 &&
          ` ${excludedCount} harga tidak ikut karena data penjualannya belum ada.`}
      </p>
    </Card>
  );
}
