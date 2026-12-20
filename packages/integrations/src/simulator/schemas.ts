import { simulatorFailModeSchema } from "@carilaba/domain";
import { z } from "zod";

const POSITIVE_IDR_STRING = /^[1-9]\d{0,17}$/;
const STOCK_STRING = /^\d+(?:\.\d{1,3})?$/;
const WIRE_PROVIDER_SCHEMA = z.enum(["sim-a", "sim-b"]);
const SIM_LISTING_STATUS_SCHEMA = z.enum(["ACTIVE", "INACTIVE"]);

export const simulatorListingWireSchema = z
  .object({
    externalListingId: z.string().min(1).max(255),
    externalVariantId: z.string().min(1).max(255).nullable(),
    variantLabel: z.string().max(180).nullable(),
    sku: z.string().max(160).nullable(),
    title: z.string().min(1).max(300),
    category: z.string().min(1).max(120),
    price: z.string().regex(POSITIVE_IDR_STRING).nullable(),
    currency: z.literal("IDR"),
    stock: z.string().regex(STOCK_STRING).nullable(),
    minPrice: z.string().regex(POSITIVE_IDR_STRING),
    maxPrice: z.string().regex(POSITIVE_IDR_STRING),
    priceStep: z.string().regex(POSITIVE_IDR_STRING),
    status: SIM_LISTING_STATUS_SCHEMA,
    version: z.number().int().min(1),
    updatedAt: z.string().datetime({ offset: true }),
  })
  .strict();

export const listListingsWireResponseSchema = z
  .object({
    items: z.array(simulatorListingWireSchema),
    nextCursor: z.string().min(1).nullable(),
    resetEpoch: z.number().int().min(0),
    observedAt: z.string().datetime({ offset: true }),
    providerRequestId: z.string().min(1).max(160),
  })
  .strict();

export const getPriceWireResponseSchema = z
  .object({
    externalListingId: z.string().min(1).max(255),
    externalVariantId: z.string().min(1).max(255).nullable(),
    price: z.string().regex(POSITIVE_IDR_STRING).nullable(),
    currency: z.literal("IDR"),
    minPrice: z.string().regex(POSITIVE_IDR_STRING),
    maxPrice: z.string().regex(POSITIVE_IDR_STRING),
    priceStep: z.string().regex(POSITIVE_IDR_STRING),
    status: SIM_LISTING_STATUS_SCHEMA,
    resetEpoch: z.number().int().min(0),
    observedAt: z.string().datetime({ offset: true }),
    providerRequestId: z.string().min(1).max(160),
  })
  .strict();

export const updatePriceWireResponseSchema = z
  .object({
    accepted: z.literal(true),
    externalListingId: z.string().min(1).max(255),
    externalVariantId: z.string().min(1).max(255).nullable(),
    appliedPrice: z.string().regex(POSITIVE_IDR_STRING),
    currency: z.literal("IDR"),
    resetEpoch: z.number().int().min(0),
    providerRequestId: z.string().min(1).max(160),
    processedAt: z.string().datetime({ offset: true }),
  })
  .strict();

export const setFaultModeWireResponseSchema = z
  .object({
    workspaceId: z.string().uuid(),
    provider: WIRE_PROVIDER_SCHEMA,
    faultMode: simulatorFailModeSchema,
    targetExternalListingId: z.string().min(1).max(255).nullable(),
    resetEpoch: z.number().int().min(0),
    providerRequestId: z.string().min(1).max(160),
    updatedAt: z.string().datetime({ offset: true }),
  })
  .strict();

export const resetWorkspaceWireResponseSchema = z
  .object({
    resetId: z.string().min(1).max(160),
    workspaceId: z.string().uuid(),
    provider: WIRE_PROVIDER_SCHEMA,
    resetEpoch: z.number().int().min(0),
    faultMode: z.literal("NORMAL"),
    listingCount: z.number().int().min(0),
    fixtureVersion: z.string().min(1).max(32),
    fixtureDigest: z.string().regex(/^[0-9a-f]{64}$/),
    providerRequestId: z.string().min(1).max(160),
    resetAt: z.string().datetime({ offset: true }),
  })
  .strict();

export const simulatorErrorWireSchema = z
  .object({
    code: z.string().min(1).max(80),
    message: z.string().min(1).max(400),
    retryAfter: z.number().int().positive().optional(),
    effectApplied: z.boolean().optional(),
    observedPrice: z.string().regex(POSITIVE_IDR_STRING).nullable().optional(),
    currentResetEpoch: z.number().int().min(0).optional(),
    providerRequestId: z.string().min(1).max(160).optional(),
  })
  .strict();

export type SimulatorErrorWirePayload = z.infer<typeof simulatorErrorWireSchema>;
