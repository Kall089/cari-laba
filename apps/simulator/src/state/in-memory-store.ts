import { randomUUID } from "node:crypto";

import { evaluateWriteFault, validatePriceMutationPreconditions } from "../faults/fault-engine.ts";
import {
  buildListingCompositeKey,
  compareListingsCanonical,
  computeCanonicalPayloadHash,
  computeFixtureDigest,
  FIXTURE_VERSION,
  getFixtureTemplatesV1,
} from "../fixtures/v1.ts";
import {
  SimulatorHttpError,
  type GetPriceResult,
  type ListListingsResult,
  type ResetWorkspaceInput,
  type ResetWorkspaceResponseBody,
  type SetFaultModeInput,
  type SetFaultModeResponseBody,
  type SimulatorListingRecord,
  type SimulatorWorkspaceStateRecord,
  type UpdatePriceInput,
  type UpdatePriceResponseBody,
  type UpdatePriceStoreResult,
  type WireProvider,
} from "../types.ts";
import type { GetPriceQuery, ListListingsQuery, SimulatorStateStore } from "./store.ts";

interface StoredIdempotencyEntry {
  readonly payloadHash: string;
  readonly resetEpoch: number;
  readonly response: unknown;
}

interface WorkspaceProviderBucket {
  state: SimulatorWorkspaceStateRecord;
  listings: Map<string, SimulatorListingRecord>;
  idempotency: Map<string, StoredIdempotencyEntry>;
}

export interface InMemorySimulatorStoreOptions {
  readonly rateLimitRetryAfterSeconds?: number;
  readonly now?: () => Date;
  readonly allowOutsideTest?: boolean;
}

function makeBucketKey(workspaceId: string, provider: WireProvider): string {
  return `${workspaceId.toLowerCase()}::${provider}`;
}

function makeIdempotencyEntryKey(operationType: string, idempotencyKey: string): string {
  return `${operationType}::${idempotencyKey}`;
}

function encodeCursor(externalListingId: string, externalVariantId: string | null): string {
  return Buffer.from(JSON.stringify([externalListingId, externalVariantId]), "utf8").toString(
    "base64url",
  );
}

function decodeCursor(cursor: string): readonly [string, string | null] {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      (parsed[1] === null || typeof parsed[1] === "string")
    ) {
      return [parsed[0], parsed[1]];
    }
  } catch {
    // Fall through to validation error
  }
  throw new SimulatorHttpError({
    code: "VALIDATION_ERROR",
    message: "Parameter cursor tidak valid.",
  });
}

/**
 * In-memory SimulatorStateStore strictly intended for fast unit testing (DG-4.1).
 * Fails closed when NODE_ENV === "production".
 */
export class InMemorySimulatorStore implements SimulatorStateStore {
  private readonly buckets = new Map<string, WorkspaceProviderBucket>();
  private readonly rateLimitRetryAfterSeconds: number;
  private readonly now: () => Date;

  constructor(options: InMemorySimulatorStoreOptions = {}) {
    if (process.env.NODE_ENV === "production" && !options.allowOutsideTest) {
      throw new Error(
        "InMemorySimulatorStore is forbidden in production; use PostgresSimulatorStore (DG-4.1).",
      );
    }
    this.rateLimitRetryAfterSeconds = options.rateLimitRetryAfterSeconds ?? 5;
    this.now = options.now ?? (() => new Date());
  }

  public async initialize(): Promise<void> {
    // No external initialization needed for in-memory test store.
  }

  public async close(): Promise<void> {
    this.buckets.clear();
  }

  private ensureBucket(workspaceId: string, provider: WireProvider): WorkspaceProviderBucket {
    const key = makeBucketKey(workspaceId, provider);
    const existing = this.buckets.get(key);
    if (existing) {
      return existing;
    }

    const nowIso = this.now().toISOString();
    const listings = new Map<string, SimulatorListingRecord>();
    for (const template of getFixtureTemplatesV1(provider)) {
      const composite = buildListingCompositeKey(
        template.externalListingId,
        template.externalVariantId,
      );
      listings.set(composite, {
        ...template,
        version: 1,
        updatedAt: nowIso,
      });
    }

    const bucket: WorkspaceProviderBucket = {
      state: {
        workspaceId: workspaceId.toLowerCase(),
        provider,
        resetEpoch: 0,
        faultMode: "NORMAL",
        failListingId: null,
        failOnceConsumed: false,
        fixtureVersion: FIXTURE_VERSION,
        updatedAt: nowIso,
      },
      listings,
      idempotency: new Map(),
    };

    this.buckets.set(key, bucket);
    return bucket;
  }

  public async listListings(query: ListListingsQuery): Promise<ListListingsResult> {
    const bucket = this.ensureBucket(query.workspaceId, query.provider);
    if (query.expectedResetEpoch !== null && query.expectedResetEpoch !== bucket.state.resetEpoch) {
      throw new SimulatorHttpError({
        code: "RESET_EPOCH_MISMATCH",
        message: "Reset epoch tidak sesuai dengan state simulator saat ini.",
        currentResetEpoch: bucket.state.resetEpoch,
        effectApplied: false,
      });
    }

    const sorted = [...bucket.listings.values()].sort(compareListingsCanonical);
    let startIndex = 0;
    if (query.cursor) {
      const [cursorId, cursorVariant] = decodeCursor(query.cursor);
      const cursorKey = buildListingCompositeKey(cursorId, cursorVariant);
      const idx = sorted.findIndex(
        (item) =>
          buildListingCompositeKey(item.externalListingId, item.externalVariantId) === cursorKey,
      );
      if (idx === -1) {
        throw new SimulatorHttpError({
          code: "VALIDATION_ERROR",
          message: "Cursor tidak ditemukan pada scope workspace ini.",
        });
      }
      startIndex = idx + 1;
    }

    const slice = sorted.slice(startIndex, startIndex + query.limit + 1);
    const hasMore = slice.length > query.limit;
    const items = hasMore ? slice.slice(0, query.limit) : slice;
    const lastItem = items[items.length - 1];

    return {
      items: items.map((item) => ({ ...item })),
      nextCursor:
        hasMore && lastItem
          ? encodeCursor(lastItem.externalListingId, lastItem.externalVariantId)
          : null,
      resetEpoch: bucket.state.resetEpoch,
      observedAt: this.now().toISOString(),
      providerRequestId: `sim-req-${randomUUID()}`,
    };
  }

  public async getPrice(query: GetPriceQuery): Promise<GetPriceResult> {
    const bucket = this.ensureBucket(query.workspaceId, query.provider);
    if (query.expectedResetEpoch !== null && query.expectedResetEpoch !== bucket.state.resetEpoch) {
      throw new SimulatorHttpError({
        code: "RESET_EPOCH_MISMATCH",
        message: "Reset epoch tidak sesuai dengan state simulator saat ini.",
        currentResetEpoch: bucket.state.resetEpoch,
        effectApplied: false,
      });
    }

    const listing = this.findListingOrThrow(
      bucket,
      query.externalListingId,
      query.externalVariantId,
    );

    return {
      externalListingId: listing.externalListingId,
      externalVariantId: listing.externalVariantId,
      price: listing.price,
      currency: listing.currency,
      minPrice: listing.minPrice,
      maxPrice: listing.maxPrice,
      priceStep: listing.priceStep,
      status: listing.status,
      resetEpoch: bucket.state.resetEpoch,
      observedAt: this.now().toISOString(),
      providerRequestId: `sim-req-${randomUUID()}`,
    };
  }

  public async updatePrice(input: UpdatePriceInput): Promise<UpdatePriceStoreResult> {
    const bucket = this.ensureBucket(input.workspaceId, input.provider);
    const providerRequestId = `sim-req-${randomUUID()}`;

    if (input.resetEpoch !== bucket.state.resetEpoch) {
      throw new SimulatorHttpError({
        code: "RESET_EPOCH_MISMATCH",
        message: "Permintaan ditolak karena reset epoch sudah usang.",
        currentResetEpoch: bucket.state.resetEpoch,
        effectApplied: false,
        providerRequestId,
      });
    }

    const payloadHash = computeCanonicalPayloadHash({
      externalListingId: input.externalListingId,
      externalVariantId: input.externalVariantId,
      expectedPrice: input.expectedPrice,
      targetPrice: input.targetPrice,
      currency: input.currency,
      resetEpoch: input.resetEpoch,
    });

    const idemKey = makeIdempotencyEntryKey("PRICE_UPDATE", input.idempotencyKey);
    const existingIdem = bucket.idempotency.get(idemKey);
    if (existingIdem) {
      if (existingIdem.payloadHash !== payloadHash) {
        throw new SimulatorHttpError({
          code: "IDEMPOTENCY_CONFLICT",
          message: "Idempotency-Key telah digunakan untuk payload yang berbeda.",
          effectApplied: false,
          providerRequestId,
        });
      }
      return {
        response: existingIdem.response as UpdatePriceResponseBody,
        replayed: true,
        simulateTimeoutAfterCommit: false,
      };
    }

    const listing = this.findListingOrThrow(
      bucket,
      input.externalListingId,
      input.externalVariantId,
    );

    const faultDecision = evaluateWriteFault({
      state: bucket.state,
      externalListingId: listing.externalListingId,
      providerRequestId,
      rateLimitRetryAfterSeconds: this.rateLimitRetryAfterSeconds,
    });

    if (faultDecision.action === "REJECT_BEFORE_WRITE") {
      if (faultDecision.consumeFailOnce) {
        bucket.state = {
          ...bucket.state,
          faultMode: "NORMAL",
          failListingId: null,
          failOnceConsumed: true,
          updatedAt: this.now().toISOString(),
        };
      }
      throw faultDecision.error;
    }

    validatePriceMutationPreconditions({
      targetPrice: input.targetPrice,
      expectedPrice: input.expectedPrice,
      listing,
      providerRequestId,
    });

    const processedAt = this.now().toISOString();
    const composite = buildListingCompositeKey(
      listing.externalListingId,
      listing.externalVariantId,
    );
    bucket.listings.set(composite, {
      ...listing,
      price: input.targetPrice,
      version: listing.version + 1,
      updatedAt: processedAt,
    });

    const response: UpdatePriceResponseBody = {
      accepted: true,
      externalListingId: listing.externalListingId,
      externalVariantId: listing.externalVariantId,
      appliedPrice: input.targetPrice,
      currency: "IDR",
      resetEpoch: bucket.state.resetEpoch,
      providerRequestId,
      processedAt,
    };

    bucket.idempotency.set(idemKey, {
      payloadHash,
      resetEpoch: bucket.state.resetEpoch,
      response,
    });

    return {
      response,
      replayed: false,
      simulateTimeoutAfterCommit: faultDecision.simulateTimeoutAfterCommit,
    };
  }

  public async setFaultMode(input: SetFaultModeInput): Promise<SetFaultModeResponseBody> {
    const bucket = this.ensureBucket(input.workspaceId, input.provider);
    const providerRequestId = `sim-req-${randomUUID()}`;

    if (input.resetEpoch !== bucket.state.resetEpoch) {
      throw new SimulatorHttpError({
        code: "RESET_EPOCH_MISMATCH",
        message: "Reset epoch tidak sesuai untuk pengaturan fault mode.",
        currentResetEpoch: bucket.state.resetEpoch,
        effectApplied: false,
        providerRequestId,
      });
    }

    const normalizedTarget = input.mode === "NORMAL" ? null : input.targetExternalListingId;
    if (normalizedTarget !== null) {
      const exists = [...bucket.listings.values()].some(
        (item) => item.externalListingId === normalizedTarget,
      );
      if (!exists) {
        throw new SimulatorHttpError({
          code: "NOT_FOUND",
          message: "Target listing untuk fault mode tidak ditemukan pada provider ini.",
          effectApplied: false,
          providerRequestId,
        });
      }
    }

    const payloadHash = computeCanonicalPayloadHash({
      mode: input.mode,
      targetExternalListingId: normalizedTarget,
      resetEpoch: input.resetEpoch,
    });

    if (input.idempotencyKey) {
      const idemKey = makeIdempotencyEntryKey("SET_FAULT_MODE", input.idempotencyKey);
      const existingIdem = bucket.idempotency.get(idemKey);
      if (existingIdem) {
        if (existingIdem.payloadHash !== payloadHash) {
          throw new SimulatorHttpError({
            code: "IDEMPOTENCY_CONFLICT",
            message: "Idempotency-Key telah digunakan untuk konfigurasi fault yang berbeda.",
            effectApplied: false,
            providerRequestId,
          });
        }
        return existingIdem.response as SetFaultModeResponseBody;
      }
    }

    const updatedAt = this.now().toISOString();
    bucket.state = {
      ...bucket.state,
      faultMode: input.mode,
      failListingId: normalizedTarget,
      failOnceConsumed: false,
      updatedAt,
    };

    const response: SetFaultModeResponseBody = {
      workspaceId: bucket.state.workspaceId,
      provider: bucket.state.provider,
      faultMode: bucket.state.faultMode,
      targetExternalListingId: bucket.state.failListingId,
      resetEpoch: bucket.state.resetEpoch,
      providerRequestId,
      updatedAt,
    };

    if (input.idempotencyKey) {
      const idemKey = makeIdempotencyEntryKey("SET_FAULT_MODE", input.idempotencyKey);
      bucket.idempotency.set(idemKey, {
        payloadHash,
        resetEpoch: bucket.state.resetEpoch,
        response,
      });
    }

    return response;
  }

  public async resetWorkspace(input: ResetWorkspaceInput): Promise<ResetWorkspaceResponseBody> {
    const bucket = this.ensureBucket(input.workspaceId, input.provider);
    const providerRequestId = `sim-req-${randomUUID()}`;

    const payloadHash = computeCanonicalPayloadHash({
      resetId: input.resetId,
      expectedEpoch: input.expectedEpoch,
      newEpoch: input.newEpoch,
    });

    const idemKey = makeIdempotencyEntryKey("RESET", input.idempotencyKey);
    const existingIdem = bucket.idempotency.get(idemKey);
    if (existingIdem) {
      if (existingIdem.payloadHash !== payloadHash) {
        throw new SimulatorHttpError({
          code: "IDEMPOTENCY_CONFLICT",
          message: "Idempotency-Key reset telah digunakan untuk parameter reset berbeda.",
          effectApplied: false,
          providerRequestId,
        });
      }
      return existingIdem.response as ResetWorkspaceResponseBody;
    }

    if (input.newEpoch <= input.expectedEpoch) {
      throw new SimulatorHttpError({
        code: "VALIDATION_ERROR",
        message: "newEpoch harus lebih besar daripada expectedEpoch.",
        effectApplied: false,
        providerRequestId,
      });
    }

    if (input.expectedEpoch !== bucket.state.resetEpoch) {
      throw new SimulatorHttpError({
        code: "RESET_EPOCH_MISMATCH",
        message: "expectedEpoch tidak cocok dengan reset epoch simulator saat ini.",
        currentResetEpoch: bucket.state.resetEpoch,
        effectApplied: false,
        providerRequestId,
      });
    }

    const resetAt = this.now().toISOString();
    const restoredListings = new Map<string, SimulatorListingRecord>();
    for (const template of getFixtureTemplatesV1(input.provider)) {
      const composite = buildListingCompositeKey(
        template.externalListingId,
        template.externalVariantId,
      );
      restoredListings.set(composite, {
        ...template,
        version: 1,
        updatedAt: resetAt,
      });
    }

    bucket.listings = restoredListings;
    bucket.state = {
      ...bucket.state,
      resetEpoch: input.newEpoch,
      faultMode: "NORMAL",
      failListingId: null,
      failOnceConsumed: false,
      fixtureVersion: FIXTURE_VERSION,
      updatedAt: resetAt,
    };

    // Preserve RESET idempotency entries across resets while clearing stale PRICE_UPDATE/SET_FAULT_MODE keys
    for (const key of [...bucket.idempotency.keys()]) {
      if (!key.startsWith("RESET::")) {
        bucket.idempotency.delete(key);
      }
    }

    const listingsArray = [...restoredListings.values()].sort(compareListingsCanonical);
    const fixtureDigest = computeFixtureDigest({
      listings: listingsArray,
      faultMode: "NORMAL",
      resetEpoch: input.newEpoch,
    });

    const response: ResetWorkspaceResponseBody = {
      resetId: input.resetId,
      workspaceId: bucket.state.workspaceId,
      provider: bucket.state.provider,
      resetEpoch: input.newEpoch,
      faultMode: "NORMAL",
      listingCount: listingsArray.length,
      fixtureVersion: FIXTURE_VERSION,
      fixtureDigest,
      providerRequestId,
      resetAt,
    };

    bucket.idempotency.set(idemKey, {
      payloadHash,
      resetEpoch: input.newEpoch,
      response,
    });

    return response;
  }

  private findListingOrThrow(
    bucket: WorkspaceProviderBucket,
    externalListingId: string,
    externalVariantId: string | null,
  ): SimulatorListingRecord {
    const exactKey = buildListingCompositeKey(externalListingId, externalVariantId);
    const exact = bucket.listings.get(exactKey);
    if (exact) {
      return exact;
    }

    if (externalVariantId === null) {
      const matchingByListing = [...bucket.listings.values()].filter(
        (item) => item.externalListingId === externalListingId,
      );
      if (matchingByListing.length > 1) {
        throw new SimulatorHttpError({
          code: "VALIDATION_ERROR",
          message: "externalVariantId wajib disertakan untuk listing multi-varian.",
          effectApplied: false,
        });
      }
    }

    throw new SimulatorHttpError({
      code: "NOT_FOUND",
      message: "Listing tidak ditemukan pada workspace dan provider ini.",
      effectApplied: false,
    });
  }

  public async ping(): Promise<boolean> {
    return true;
  }
}
