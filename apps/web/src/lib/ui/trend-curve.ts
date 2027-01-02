/** Geometri grafik tren. Hanya ukuran gambar: semua rupiahnya sudah dihitung backend. */

export interface CurvePoint {
  /** Posisi di sumbu waktu; 0 = bulan pertama, 1 = bulan kedua, dan seterusnya. */
  readonly x: number;
  readonly value: number;
}

const STEPS = 24;

/**
 * Titik rapat di satu garis halus yang melewati setiap nilai. Di antara dua bulan garisnya tidak
 * pernah melebihi keduanya (kubik monoton), jadi tidak ada puncak yang sebenarnya tidak ada.
 */
export function smoothCurve(values: readonly number[], start = 0): readonly CurvePoint[] {
  const at = (index: number) => values[index] ?? 0;
  const last = values.length - 1;
  const rise = (index: number) => at(index + 1) - at(index);
  const slopes = values.map((_, index) => {
    if (index === 0) return rise(0);
    if (index === last) return rise(last - 1);
    const [before, after] = [rise(index - 1), rise(index)];
    return before * after <= 0 ? 0 : (2 * before * after) / (before + after);
  });

  const points: CurvePoint[] = [];
  for (let index = 0; index < last; index += 1) {
    const [from, to] = [at(index), at(index + 1)];
    const [out, into] = [slopes[index] ?? 0, slopes[index + 1] ?? 0];
    for (let step = 0; step < STEPS; step += 1) {
      const t = step / STEPS;
      const [t2, t3] = [t * t, t * t * t];
      points.push({
        x: start + index + t,
        value:
          (2 * t3 - 3 * t2 + 1) * from +
          (t3 - 2 * t2 + t) * out +
          (3 * t2 - 2 * t3) * to +
          (t3 - t2) * into,
      });
    }
  }
  if (last >= 0) points.push({ x: start + last, value: at(last) });
  return points;
}

/** Potongan bulan berurutan yang datanya ada; bulan tanpa data memutus garisnya. */
export function unbrokenRuns(values: readonly (number | null)[]): readonly {
  readonly start: number;
  readonly values: readonly number[];
}[] {
  const runs: { start: number; values: number[] }[] = [];
  values.forEach((value, index) => {
    if (value === null) return;
    const current = runs.at(-1);
    if (current && current.start + current.values.length === index) current.values.push(value);
    else runs.push({ start: index, values: [value] });
  });
  return runs;
}

export interface ChartScale {
  readonly floor: number;
  readonly top: number;
  readonly ticks: readonly number[];
}

/** Sumbu dengan angka bulat dan paling banyak empat jarak. Nol selalu ikut. */
export function roundScale(lowest: number, highest: number): ChartScale {
  const [low, high] = [Math.min(lowest, 0), Math.max(highest, 0)];
  const span = high - low || 1;
  const unit = 10 ** Math.floor(Math.log10(span / 4));
  const step =
    [1, 2, 2.5, 5, 10].map((size) => size * unit).find((size) => span / size <= 4) ?? span;
  const first = Math.floor(low / step);
  const final = Math.max(Math.ceil(high / step), first + 1);
  return {
    floor: first * step,
    top: final * step,
    ticks: Array.from({ length: final - first + 1 }, (_, index) => (first + index) * step),
  };
}

/** Tinggi dalam persen dari dasar grafik. */
export function heightOf(value: number, { floor, top }: ChartScale): number {
  return ((value - floor) / (top - floor)) * 100;
}
