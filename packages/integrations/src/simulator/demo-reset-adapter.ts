import {
  parsePositiveIdrString,
  type DemoResetProviderAckSnapshot,
  type DemoResetReadBackListingSnapshot,
  type DemoResetSimulatorCallContext,
  type DemoResetSimulatorPort,
  type DemoResetSimulatorVerifyResult,
} from "@carilaba/domain";

import type { SimulatorControlAdapter } from "../contracts/adapter";
import { mapIntegrationErrorToAppError } from "../contracts/errors";
import {
  assertRealMarketplaceWriteDisabled,
  toSimulatorWireProvider,
} from "../providers/provider-routing";

/**
 * Concrete domain-port adapter implementing `DemoResetSimulatorPort` (`ADR-014`, `CORE-14`)
 * over CORE-04 `SimulatorControlAdapter` (`POST /internal/sim/:provider/reset` & paginated read-back).
 *
 * Guarantees:
 * - Enforces `REAL_WRITE_ENABLED=false` and strictly rejects non-simulator providers (`422 CAPABILITY_UNAVAILABLE`).
 * - Normalizes `IntegrationError` into canonical 27-code `AppError` (never leaks tokens or raw provider payloads).
 * - Preserves `null` prices on null-price fixture listings cleanly without coercing to `0n`.
 */
export class SimulatorDemoResetAdapter implements DemoResetSimulatorPort {
  private readonly controlAdapter: SimulatorControlAdapter;
  private readonly env: Readonly<Record<string, string | undefined>>;

  constructor(
    controlAdapter: SimulatorControlAdapter,
    options: { readonly env?: Readonly<Record<string, string | undefined>> } = {},
  ) {
    this.controlAdapter = controlAdapter;
    this.env = options.env ?? process.env;
  }

  public async resetWorkspace(
    context: DemoResetSimulatorCallContext,
    input: {
      readonly resetId: string;
      readonly expectedEpoch: number;
      readonly newEpoch: number;
    },
  ): Promise<DemoResetProviderAckSnapshot> {
    try {
      assertRealMarketplaceWriteDisabled(this.env);
      toSimulatorWireProvider(context.provider);

      const ack = await this.controlAdapter.resetWorkspace(
        {
          workspaceId: context.workspaceId,
          provider: context.provider,
          resetEpoch: context.resetEpoch,
          correlationId: context.correlationId,
        },
        input,
      );

      return {
        resetId: ack.resetId,
        provider: ack.provider,
        resetEpoch: ack.resetEpoch,
        faultMode: ack.faultMode,
        listingCount: ack.listingCount,
        fixtureVersion: ack.fixtureVersion,
        fixtureDigest: ack.fixtureDigest,
        providerRequestId: ack.providerRequestId,
        resetAt: ack.resetAt,
      };
    } catch (error) {
      throw mapIntegrationErrorToAppError(error);
    }
  }

  public async verifyResetReadBack(
    context: DemoResetSimulatorCallContext,
    expected: {
      readonly resetEpoch: number;
      readonly expectedDigest: string;
      readonly expectedListingCount: number;
      readonly fixtureVersion: string;
    },
  ): Promise<DemoResetSimulatorVerifyResult> {
    try {
      assertRealMarketplaceWriteDisabled(this.env);
      toSimulatorWireProvider(context.provider);

      const result = await this.controlAdapter.verifyResetReadBack(
        {
          workspaceId: context.workspaceId,
          provider: context.provider,
          resetEpoch: context.resetEpoch,
          correlationId: context.correlationId,
        },
        expected,
      );

      const listings: DemoResetReadBackListingSnapshot[] = result.items.map((item) => ({
        externalListingId: item.externalListingId,
        externalVariantId: item.externalVariantId,
        price: item.price === null ? null : parsePositiveIdrString(item.price, "listing.price"),
        stockSnapshot: item.stockSnapshot,
        status: item.status,
      }));

      return {
        verified: result.verified,
        observedListingCount: result.observedListingCount,
        computedDigest: result.computedDigest,
        expectedDigest: result.expectedDigest,
        observedResetEpoch: result.observedResetEpoch,
        observedAt: result.observedAt,
        listings,
      };
    } catch (error) {
      throw mapIntegrationErrorToAppError(error);
    }
  }
}
