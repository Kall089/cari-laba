import type { AgentEventDto, MvpToolName } from "@carilaba/domain";

export interface AgentStep {
  readonly id: string;
  readonly label: string;
  readonly toolName: MvpToolName | null;
  readonly message: string;
  /** `passed`: tidak ada event penutup, jadi tidak diklaim selesai. */
  readonly state: "running" | "done" | "failed" | "passed";
}

const TOOL_LABELS: Record<MvpToolName, string> = {
  get_products: "Membaca produk dan harga",
  get_sales_summary: "Membaca ringkasan penjualan",
  get_cost_config: "Memeriksa modal dan potongan toko",
  calculate_margins: "Menghitung untung",
  recommend_price: "Menghitung harga yang disarankan",
  propose_price_change: "Menyiapkan usulan harga",
  get_proposal_status: "Memeriksa status usulan",
  get_activity: "Membaca riwayat aktivitas",
};

const STAGE_LABELS = {
  plan: "Menyusun rencana",
  tool: "Membaca data",
  validate: "Memeriksa ulang angka",
  propose: "Menyiapkan usulan",
} as const;

/** Menggabungkan pasangan event `running` → `done|failed` menjadi satu langkah. */
export function buildAgentSteps(
  events: readonly AgentEventDto[],
  runActive: boolean,
): readonly AgentStep[] {
  const steps: AgentStep[] = [];
  for (const { eventId, payload } of events) {
    if (payload.type !== "progress") continue;
    const toolName = payload.toolName ?? null;
    const label = toolName ? TOOL_LABELS[toolName] : STAGE_LABELS[payload.stage];
    const step = { label, toolName, message: payload.message, state: payload.status };

    const openIndex = steps.findIndex((s) => s.state === "running" && s.label === label);
    const open = steps[openIndex];
    if (open) {
      steps[openIndex] = { ...step, id: open.id };
    } else {
      steps.push({ ...step, id: eventId });
    }
  }
  return steps.map((step, index) =>
    step.state === "running" && (!runActive || index < steps.length - 1)
      ? { ...step, state: "passed" }
      : step,
  );
}
