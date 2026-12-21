import { describe, expect, it } from "vitest";

describe("F0.2 test toolchain smoke check", () => {
  it("executes TypeScript tests on Node.js >=20", () => {
    const majorVersion = Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10);
    expect(majorVersion).toBeGreaterThanOrEqual(20);
  });

  it("supports strict discriminated union narrowing", () => {
    type CheckResult = { ok: true; value: string } | { ok: false; error: string };
    const sample: CheckResult = { ok: true, value: "vitest-ready" };

    expect(sample.ok).toBe(true);
    if (sample.ok) {
      expect(sample.value).toBe("vitest-ready");
    }
  });
});
