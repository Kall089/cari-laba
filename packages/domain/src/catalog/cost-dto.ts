import { z } from "zod";

import { costCompletenessSchema, type CostCompleteness } from "../enums/domain-enums";
import {
  formatNullableIdrToString,
  nullableNonNegativeIdrStringSchema,
  type CurrencyCode,
  type IdrAmount,
} from "../money/money-idr";

/**
 * Canonical 6-component ProductCost domain record ratified by DG-2.1 (APPROVED 2026-12-20)
 * aligned 1:1 with DATABASE_SCHEMA.md §6.7, BUSINESS_RULES.md §5.1, API_CONTRACTS.md §7.2–7.3,
 * and ADR-006 Erratum DG-2.1.
 *
 * Missing components MUST remain `null` and NEVER be coerced to `0n`.
 */
export interface ProductCostRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly productId: string;
  readonly version: number;
  readonly cogs: IdrAmount | null;
  readonly packaging: IdrAmount | null;
  readonly sellerDiscount: IdrAmount | null;
  readonly adsPerUnit: IdrAmount | null;
  readonly returnsPerUnit: IdrAmount | null;
  readonly otherFixedPerUnit: IdrAmount | null;
  readonly completeness: CostCompleteness;
  readonly source: Readonly<Record<string, unknown>>;
  readonly assumptions: Readonly<Record<string, unknown>>;
  readonly currencyCode: CurrencyCode;
  readonly createdBy: string | null;
  readonly createdAt: Date;
}

/**
 * Shared public JSON DTO returned identically by GET /api/products (`cost`)
 * and PATCH /api/products/:id/cost (`cost`).
 */
export const productCostDtoSchema = z
  .object({
    version: z.number().int().positive(),
    completeness: costCompletenessSchema,
    cogs: nullableNonNegativeIdrStringSchema,
    packaging: nullableNonNegativeIdrStringSchema,
    sellerDiscount: nullableNonNegativeIdrStringSchema,
    adsPerUnit: nullableNonNegativeIdrStringSchema,
    returnsPerUnit: nullableNonNegativeIdrStringSchema,
    otherFixedPerUnit: nullableNonNegativeIdrStringSchema,
    source: z.record(z.string(), z.unknown()),
    assumptions: z.record(z.string(), z.unknown()),
    currencyCode: z.literal("IDR"),
    createdAt: z.string().datetime({ offset: true }),
  })
  .strict();

export type ProductCostDto = z.infer<typeof productCostDtoSchema>;

export function toProductCostDto(record: ProductCostRecord | null): ProductCostDto | null {
  if (record === null) {
    return null;
  }

  return {
    version: record.version,
    completeness: record.completeness,
    cogs: formatNullableIdrToString(record.cogs),
    packaging: formatNullableIdrToString(record.packaging),
    sellerDiscount: formatNullableIdrToString(record.sellerDiscount),
    adsPerUnit: formatNullableIdrToString(record.adsPerUnit),
    returnsPerUnit: formatNullableIdrToString(record.returnsPerUnit),
    otherFixedPerUnit: formatNullableIdrToString(record.otherFixedPerUnit),
    source: { ...record.source },
    assumptions: { ...record.assumptions },
    currencyCode: record.currencyCode,
    createdAt: record.createdAt.toISOString(),
  };
}
