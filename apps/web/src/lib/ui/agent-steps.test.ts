import type { AgentEventDto } from "@carilaba/domain";
import { describe, expect, it } from "vitest";

import { buildAgentSteps } from "./agent-steps";

function progress(
  seq: number,
  status: "running" | "done" | "failed",
  toolName?: "get_products" | "calculate_margins",
): AgentEventDto {
  return {
    eventId: `event-${seq}`,
    payload: {
      type: "progress",
      schemaVersion: 1,
      stage: toolName ? "tool" : "plan",
      ...(toolName ? { toolName } : {}),
      status,
      message: `pesan ${seq}`,
    },
  } as unknown as AgentEventDto;
}

describe("buildAgentSteps", () => {
  it("menggabungkan event mulai dan selesai dari tool yang sama", () => {
    const steps = buildAgentSteps(
      [
        progress(1, "running", "get_products"),
        progress(2, "done", "get_products"),
        progress(3, "running", "calculate_margins"),
      ],
      true,
    );
    expect(steps.map((s) => [s.toolName, s.state])).toEqual([
      ["get_products", "done"],
      ["calculate_margins", "running"],
    ]);
  });

  it("tidak mengklaim selesai untuk langkah tanpa event penutup", () => {
    const steps = buildAgentSteps([progress(1, "running", "get_products")], false);
    expect(steps[0]?.state).toBe("passed");
  });

  it("mempertahankan kegagalan tool", () => {
    const steps = buildAgentSteps(
      [progress(1, "running", "get_products"), progress(2, "failed", "get_products")],
      false,
    );
    expect(steps).toHaveLength(1);
    expect(steps[0]?.state).toBe("failed");
  });
});
