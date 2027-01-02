import type { AgentEventDto, AgentEventPayload } from "@carilaba/domain";
import { describe, expect, it } from "vitest";

import { describeRun } from "./agent-recent";

function events(...payloads: readonly AgentEventPayload[]): readonly AgentEventDto[] {
  return payloads.map(
    (payload, index) => ({ seq: index + 1, payload }) as unknown as AgentEventDto,
  );
}

const summary = {
  type: "response_summary",
  title: "Judul dari server",
  facts: { mode: "AGENT" },
} as unknown as AgentEventPayload;

describe("judul percakapan Agent yang lama", () => {
  it("mendahulukan usulan harga yang sudah dibuat", () => {
    const proposal = { type: "proposal_ref", itemCount: 3 } as unknown as AgentEventPayload;
    expect(describeRun(events(proposal, summary))).toBe("3 harga baru disiapkan");
  });

  it("memakai kalimat hasil yang sama dengan layar percakapan", () => {
    const fixed = {
      type: "response_summary",
      title: "Judul dari server",
      facts: { action: "ANALYSIS_ONLY", maxMarginPct: "0.1", evaluatedCount: 4 },
    } as unknown as AgentEventPayload;
    expect(describeRun(events(fixed))).toBe("Tidak ada harga yang untungnya tipis");
    expect(describeRun(events(summary))).toBe("Judul dari server");
  });

  it("menyebut pertanyaan balik, kegagalan, dan yang belum selesai apa adanya", () => {
    const question = { type: "clarification", question: "Kaos yang mana?" };
    expect(describeRun(events(question as unknown as AgentEventPayload))).toBe("Kaos yang mana?");
    expect(describeRun(events({ type: "error" } as unknown as AgentEventPayload))).toBe(
      "Berhenti di tengah jalan",
    );
    expect(describeRun([])).toBe("Masih dikerjakan");
  });
});
