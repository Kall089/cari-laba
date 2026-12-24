import type { ProviderCapability, ProviderCode } from "@carilaba/domain";

import { IntegrationError } from "../contracts/errors";

export type SimulatorWireProvider = "sim-a" | "sim-b";

const CANONICAL_TO_WIRE: Readonly<Record<ProviderCode, SimulatorWireProvider>> = {
  "simulator-a": "sim-a",
  "simulator-b": "sim-b",
};

const WIRE_TO_CANONICAL: Readonly<Record<SimulatorWireProvider, ProviderCode>> = {
  "sim-a": "simulator-a",
  "sim-b": "simulator-b",
};

export const SIMULATOR_MVP_CAPABILITIES: readonly ProviderCapability[] = [
  "LIST_PRODUCTS",
  "GET_PRICE",
  "UPDATE_PRICE",
] as const;

/**
 * Maps canonical domain/API provider code (DG-3.2: simulator-a | simulator-b)
 * to internal simulator wire segment (ADR-005: sim-a | sim-b).
 */
export function toSimulatorWireProvider(provider: string): SimulatorWireProvider {
  if (provider === "simulator-a" || provider === "simulator-b") {
    return CANONICAL_TO_WIRE[provider];
  }

  throw new IntegrationError({
    code: "CAPABILITY_UNAVAILABLE",
    safeMessage: "Provider marketplace belum didukung pada MVP Inti.",
    retryHint: "NEVER",
    operationMayHaveApplied: false,
  });
}

export function fromSimulatorWireProvider(wire: string): ProviderCode {
  if (wire === "sim-a" || wire === "sim-b") {
    return WIRE_TO_CANONICAL[wire];
  }

  throw new IntegrationError({
    code: "PROVIDER_UNAVAILABLE",
    safeMessage: "Respons simulator memuat identitas provider yang tidak dikenal.",
    retryHint: "NEVER",
    operationMayHaveApplied: false,
  });
}

/**
 * Enforces MVP Inti safety guard: REAL_WRITE_ENABLED must remain false.
 * Prevents accidental activation of real marketplace writes without phase governance gate.
 */
export function assertRealMarketplaceWriteDisabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): void {
  const raw = env.REAL_WRITE_ENABLED?.trim().toLowerCase();
  if (raw !== undefined && raw !== "" && raw !== "false" && raw !== "0") {
    throw new IntegrationError({
      code: "CAPABILITY_UNAVAILABLE",
      safeMessage:
        "Penulisan ke marketplace nyata dinonaktifkan pada MVP Inti (REAL_WRITE_ENABLED harus false).",
      retryHint: "NEVER",
      operationMayHaveApplied: false,
    });
  }
}
