import type { ProposalDetailItemDto } from "@carilaba/domain";

import { Notice } from "@/components/ui/primitives";
import { formatIdr, formatRatePercent } from "@/lib/ui/format";

function readScenario(raw: Record<string, unknown>) {
  const label =
    typeof raw.volumeDropLabel === "string" && raw.volumeDropLabel.trim().length > 0
      ? raw.volumeDropLabel
      : typeof raw.volumeDropRate === "string"
        ? `Penjualan turun ${formatRatePercent(raw.volumeDropRate)}`
        : "Skenario";
  const delta = typeof raw.scenarioMonthlyDelta === "string" ? raw.scenarioMonthlyDelta : null;
  return { label, delta };
}

/**
 * Batang ke kanan berarti untung bertambah, ke kiri berarti berkurang dibanding sekarang. Nilai
 * rupiahnya dari backend; di sini hanya panjang batang yang diatur pada satu skala yang sama.
 */
export function RiskScenarios({
  scenarios,
}: {
  readonly scenarios: ProposalDetailItemDto["riskScenarios"];
}) {
  const rows = scenarios.map(readScenario).filter((row) => row.delta !== null);
  if (rows.length === 0) {
    return (
      <Notice tone="neutral" title="Belum bisa dihitung">
        Data penjualan bulanan produk ini belum ada.
      </Notice>
    );
  }

  const values = rows.map((row) => Number(row.delta));
  const low = Math.min(0, ...values);
  const range = Math.max(0, ...values) - low || 1;
  const zero = (-low / range) * 100;
  const worse = rows.find((row) => row.delta?.startsWith("-"));

  return (
    <div className="space-y-4">
      <dl className="space-y-4">
        {rows.map((row, index) => {
          const value = values[index] ?? 0;
          const width = (Math.abs(value) / range) * 100;
          return (
            <div key={row.label}>
              <div className="flex justify-between gap-4 text-sm leading-5">
                <dt>{row.label}</dt>
                <dd className="font-bold tabular-nums">{formatIdr(row.delta, { signed: true })}</dd>
              </div>
              <dd
                aria-hidden="true"
                className="relative mt-2 h-3 overflow-hidden rounded-[4px] bg-chart-track"
              >
                <span
                  className={`absolute inset-y-0 ${value < 0 ? "rounded-l-[4px] bg-chart-loss" : "rounded-r-[4px] bg-chart-good"}`}
                  style={{ left: `${value < 0 ? zero - width : zero}%`, width: `${width}%` }}
                />
                {zero > 0 && (
                  <span
                    className="absolute inset-y-0 w-0.5 bg-text-primary"
                    style={{ left: `calc(${zero}% - 1px)` }}
                  />
                )}
              </dd>
            </div>
          );
        })}
      </dl>
      {worse ? (
        <Notice tone="warn">
          Kalau {worse.label.charAt(0).toLowerCase() + worse.label.slice(1)}, untungnya jadi lebih
          kecil dari sekarang.
        </Notice>
      ) : (
        <Notice tone="ok">Di semua contoh ini, untungnya tetap lebih besar dari sekarang.</Notice>
      )}
      <p className="text-[13px] leading-[18px] text-text-secondary">
        Selisih untung per bulan dibanding harga sekarang. Ini simulasi, bukan jaminan.
      </p>
    </div>
  );
}
