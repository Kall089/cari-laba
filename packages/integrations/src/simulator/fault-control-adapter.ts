import type {
  SimulatorFaultControlContext,
  SimulatorFaultControlPort,
  SimulatorFaultControlResult,
} from "@carilaba/domain";

import type { SimulatorControlAdapter } from "../contracts/adapter";
import { mapIntegrationErrorToAppError } from "../contracts/errors";

/**
 * Concrete adapter bridging domain `SimulatorFaultControlPort` to `SimulatorControlAdapter`
 * over internal HTTP (ADR-005, DG-4.4) with normalized 27-code `AppError` mapping.
 */
export class SimulatorFaultControlAdapter implements SimulatorFaultControlPort {
  private readonly controlAdapter: SimulatorControlAdapter;

  constructor(controlAdapter: SimulatorControlAdapter) {
    this.controlAdapter = controlAdapter;
  }

  public async setFaultMode(
    context: SimulatorFaultControlContext,
  ): Promise<SimulatorFaultControlResult> {
    try {
      const result = await this.controlAdapter.setFaultMode(
        {
          workspaceId: context.workspaceId,
          provider: context.provider,
          resetEpoch: context.resetEpoch,
          correlationId: context.correlationId,
        },
        {
          mode: context.failMode,
          targetExternalListingId: context.failListingId,
          idempotencyKey: context.idempotencyKey,
        },
      );

      return {
        failMode: result.faultMode,
        failListingId: result.targetExternalListingId,
        resetEpoch: result.resetEpoch,
        providerRequestId: result.providerRequestId,
        updatedAt: result.updatedAt,
      };
    } catch (error) {
      throw mapIntegrationErrorToAppError(error);
    }
  }
}
