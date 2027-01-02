import { createHash } from "node:crypto";

import type { ProviderCapability, ProviderCode } from "@carilaba/domain";

import type {
  IntegrationCallContext,
  ListMarketplaceProductsResult,
  MarketplaceAdapter,
  NormalizedMarketplaceProduct,
  ObservedPrice,
  PriceWriteResult,
  ResetReadBackVerificationResult,
  ResetSimulatorWorkspaceInput,
  ResetSimulatorWorkspaceResult,
  SetSimulatorFaultInput,
  SetSimulatorFaultResult,
  SimulatorControlAdapter,
  UpdatePriceRequest,
} from "../contracts/adapter";
import { IntegrationError, isIntegrationError } from "../contracts/errors";
import {
  assertRealMarketplaceWriteDisabled,
  fromSimulatorWireProvider,
  SIMULATOR_MVP_CAPABILITIES,
  toSimulatorWireProvider,
} from "../providers/provider-routing";
import { assertSafeExternalSegment, SimulatorHttpClient } from "./http-client";
import {
  getPriceWireResponseSchema,
  listListingsWireResponseSchema,
  resetWorkspaceWireResponseSchema,
  setFaultModeWireResponseSchema,
  updatePriceWireResponseSchema,
} from "./schemas";

function computeCanonicalResetDigest(input: {
  readonly listings: readonly Pick<
    NormalizedMarketplaceProduct,
    "externalListingId" | "externalVariantId" | "price"
  >[];
  readonly fixtureVersion: string;
  readonly resetEpoch: number;
}): string {
  const sortedListings = [...input.listings]
    .sort((a, b) => {
      const idCmp = a.externalListingId.localeCompare(b.externalListingId, "en");
      if (idCmp !== 0) {
        return idCmp;
      }
      return (a.externalVariantId ?? "").localeCompare(b.externalVariantId ?? "", "en");
    })
    .map((item) => ({
      externalListingId: item.externalListingId,
      externalVariantId: item.externalVariantId ?? null,
      price: item.price ?? null,
    }));

  const canonical = JSON.stringify({
    fixtureVersion: input.fixtureVersion,
    resetEpoch: input.resetEpoch,
    faultMode: "NORMAL",
    listings: sortedListings,
  });

  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/**
 * Concrete Simulator A/B MarketplaceAdapter & SimulatorControlAdapter (T-CORE-04-ADAPT).
 * Encapsulates ADR-005 wire protocol (sim-a / sim-b), strict Zod validation,
 * timeout isolation, secret redaction, and REAL_WRITE_ENABLED=false enforcement.
 */
export class SimulatorMarketplaceAdapter implements MarketplaceAdapter, SimulatorControlAdapter {
  private readonly httpClient: SimulatorHttpClient;
  private readonly env: Readonly<Record<string, string | undefined>>;

  constructor(
    httpClient: SimulatorHttpClient,
    options: { readonly env?: Readonly<Record<string, string | undefined>> } = {},
  ) {
    this.httpClient = httpClient;
    this.env = options.env ?? process.env;
  }

  public getCapabilities(provider: ProviderCode): readonly ProviderCapability[] {
    toSimulatorWireProvider(provider);
    return SIMULATOR_MVP_CAPABILITIES;
  }

  public async listProducts(
    context: IntegrationCallContext,
    options: { readonly cursor?: string | null; readonly limit?: number } = {},
  ): Promise<ListMarketplaceProductsResult> {
    assertRealMarketplaceWriteDisabled(this.env);
    toSimulatorWireProvider(context.provider);

    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 200);
    const params = new URLSearchParams({ limit: String(limit) });
    if (options.cursor) {
      params.set("cursor", options.cursor);
    }

    const { data } = await this.httpClient.requestJson({
      provider: context.provider,
      method: "GET",
      path: `/listings?${params.toString()}`,
      workspaceId: context.workspaceId,
      resetEpoch: context.resetEpoch,
      correlationId: context.correlationId,
      timeoutMs: this.httpClient.timeouts.readTimeoutMs,
      responseSchema: listListingsWireResponseSchema,
    });

    const observedAt = new Date(data.observedAt);
    const items: NormalizedMarketplaceProduct[] = data.items.map((item) => ({
      externalListingId: item.externalListingId,
      externalVariantId: item.externalVariantId,
      variantLabel: item.variantLabel,
      providerSku: item.sku,
      title: item.title,
      category: item.category,
      price: item.price,
      currencyCode: item.currency,
      stockSnapshot: item.stock,
      minPrice: item.minPrice,
      maxPrice: item.maxPrice,
      priceStep: item.priceStep,
      status: item.status,
      observedAt: new Date(item.updatedAt),
    }));

    return {
      items,
      nextCursor: data.nextCursor,
      resetEpoch: data.resetEpoch,
      observedAt,
      providerRequestId: data.providerRequestId,
    };
  }

  public async getPrice(
    context: IntegrationCallContext,
    input: { readonly externalListingId: string; readonly externalVariantId?: string | null },
  ): Promise<ObservedPrice> {
    assertRealMarketplaceWriteDisabled(this.env);
    toSimulatorWireProvider(context.provider);

    const safeListingId = assertSafeExternalSegment(input.externalListingId, "externalListingId");
    const variantQuery =
      input.externalVariantId && input.externalVariantId.trim().length > 0
        ? `?externalVariantId=${assertSafeExternalSegment(input.externalVariantId, "externalVariantId")}`
        : "";

    const { data } = await this.httpClient.requestJson({
      provider: context.provider,
      method: "GET",
      path: `/listings/${safeListingId}/price${variantQuery}`,
      workspaceId: context.workspaceId,
      resetEpoch: context.resetEpoch,
      correlationId: context.correlationId,
      timeoutMs: this.httpClient.timeouts.readTimeoutMs,
      responseSchema: getPriceWireResponseSchema,
    });

    return {
      externalListingId: data.externalListingId,
      externalVariantId: data.externalVariantId,
      price: data.price,
      currencyCode: data.currency,
      minPrice: data.minPrice,
      maxPrice: data.maxPrice,
      priceStep: data.priceStep,
      status: data.status,
      resetEpoch: data.resetEpoch,
      observedAt: new Date(data.observedAt),
      providerRequestId: data.providerRequestId,
    };
  }

  public async updatePrice(
    context: IntegrationCallContext,
    input: UpdatePriceRequest,
  ): Promise<PriceWriteResult> {
    assertRealMarketplaceWriteDisabled(this.env);
    toSimulatorWireProvider(context.provider);

    if (input.currencyCode !== undefined && input.currencyCode !== "IDR") {
      return {
        outcome: "REJECTED",
        error: {
          code: "VALIDATION_ERROR",
          safeMessage: "Mata uang selain IDR tidak didukung pada MVP Inti.",
          retryHint: "NEVER",
          operationMayHaveApplied: false,
        },
      };
    }

    const safeListingId = assertSafeExternalSegment(input.externalListingId, "externalListingId");

    try {
      const { data, replayed } = await this.httpClient.requestJson({
        provider: context.provider,
        method: "POST",
        path: `/listings/${safeListingId}/price-updates`,
        workspaceId: context.workspaceId,
        resetEpoch: context.resetEpoch,
        correlationId: context.correlationId,
        idempotencyKey: input.idempotencyKey,
        isExternalWrite: true,
        timeoutMs: this.httpClient.timeouts.writeTimeoutMs,
        body: {
          externalVariantId: input.externalVariantId ?? null,
          expectedPrice: input.expectedPrice,
          targetPrice: input.targetPrice,
          currency: "IDR",
          resetEpoch: context.resetEpoch,
          ...(input.operationId ? { operationId: input.operationId } : {}),
          correlationId: context.correlationId,
        },
        responseSchema: updatePriceWireResponseSchema,
      });

      return {
        outcome: "ACCEPTED",
        providerRequestId: data.providerRequestId,
        acceptedAt: data.processedAt,
        appliedPrice: data.appliedPrice,
        replayed,
      };
    } catch (error) {
      if (isIntegrationError(error)) {
        const normalized = error.normalized;
        if (normalized.code === "UNKNOWN_OUTCOME" || normalized.operationMayHaveApplied === true) {
          return {
            outcome: "UNKNOWN",
            providerRequestId: normalized.providerRequestId,
            error: normalized,
          };
        }
        return {
          outcome: "REJECTED",
          providerRequestId: normalized.providerRequestId,
          error: normalized,
        };
      }

      return {
        outcome: "UNKNOWN",
        error: {
          code: "UNKNOWN_OUTCOME",
          safeMessage:
            "Terjadi kegagalan tak terduga saat pembaruan harga; lakukan read-back untuk verifikasi.",
          retryHint: "RECONCILE_FIRST",
          operationMayHaveApplied: true,
        },
      };
    }
  }

  public async setFaultMode(
    context: IntegrationCallContext,
    input: SetSimulatorFaultInput,
  ): Promise<SetSimulatorFaultResult> {
    assertRealMarketplaceWriteDisabled(this.env);
    toSimulatorWireProvider(context.provider);

    const { data } = await this.httpClient.requestJson({
      provider: context.provider,
      method: "POST",
      path: "/faults",
      workspaceId: context.workspaceId,
      resetEpoch: context.resetEpoch,
      correlationId: context.correlationId,
      idempotencyKey: input.idempotencyKey,
      timeoutMs: this.httpClient.timeouts.writeTimeoutMs,
      body: {
        mode: input.mode,
        targetExternalListingId:
          input.mode === "NORMAL" ? null : (input.targetExternalListingId ?? null),
        resetEpoch: context.resetEpoch,
      },
      responseSchema: setFaultModeWireResponseSchema,
    });

    return {
      workspaceId: data.workspaceId,
      provider: fromSimulatorWireProvider(data.provider),
      faultMode: data.faultMode,
      targetExternalListingId: data.targetExternalListingId,
      resetEpoch: data.resetEpoch,
      providerRequestId: data.providerRequestId,
      updatedAt: data.updatedAt,
    };
  }

  public async resetWorkspace(
    context: IntegrationCallContext,
    input: ResetSimulatorWorkspaceInput,
  ): Promise<ResetSimulatorWorkspaceResult> {
    assertRealMarketplaceWriteDisabled(this.env);
    toSimulatorWireProvider(context.provider);

    const { data } = await this.httpClient.requestJson({
      provider: context.provider,
      method: "POST",
      path: "/reset",
      workspaceId: context.workspaceId,
      resetEpoch: input.expectedEpoch,
      correlationId: context.correlationId,
      idempotencyKey: input.resetId,
      timeoutMs: this.httpClient.timeouts.resetTimeoutMs,
      body: {
        resetId: input.resetId,
        expectedEpoch: input.expectedEpoch,
        newEpoch: input.newEpoch,
      },
      responseSchema: resetWorkspaceWireResponseSchema,
    });

    return {
      resetId: data.resetId,
      workspaceId: data.workspaceId,
      provider: fromSimulatorWireProvider(data.provider),
      resetEpoch: data.resetEpoch,
      faultMode: data.faultMode,
      listingCount: data.listingCount,
      fixtureVersion: data.fixtureVersion,
      fixtureDigest: data.fixtureDigest,
      providerRequestId: data.providerRequestId,
      resetAt: data.resetAt,
    };
  }

  public async verifyResetReadBack(
    context: IntegrationCallContext,
    expected: {
      readonly resetEpoch: number;
      readonly expectedDigest: string;
      readonly expectedListingCount: number;
      readonly fixtureVersion: string;
    },
  ): Promise<ResetReadBackVerificationResult> {
    const collected: NormalizedMarketplaceProduct[] = [];
    let cursor: string | null = null;
    let observedResetEpoch = expected.resetEpoch;
    let latestObservedAt = new Date(0);
    let guardPages = 0;

    do {
      guardPages += 1;
      if (guardPages > 20) {
        throw new IntegrationError({
          code: "PROVIDER_UNAVAILABLE",
          safeMessage: "Read-back reset simulator melebihi batas halaman maksimum.",
          retryHint: "NEVER",
          operationMayHaveApplied: false,
        });
      }

      const page = await this.listProducts(
        { ...context, resetEpoch: expected.resetEpoch },
        { cursor, limit: 200 },
      );
      observedResetEpoch = page.resetEpoch;
      if (page.observedAt.getTime() > latestObservedAt.getTime()) {
        latestObservedAt = page.observedAt;
      }
      collected.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor !== null);

    const computedDigest = computeCanonicalResetDigest({
      listings: collected,
      fixtureVersion: expected.fixtureVersion,
      resetEpoch: observedResetEpoch,
    });

    return {
      verified:
        observedResetEpoch === expected.resetEpoch &&
        collected.length === expected.expectedListingCount &&
        computedDigest === expected.expectedDigest,
      observedListingCount: collected.length,
      computedDigest,
      expectedDigest: expected.expectedDigest,
      observedResetEpoch,
      observedAt: latestObservedAt,
      items: collected,
    };
  }
}
