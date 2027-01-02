import { z } from "zod";

import type { ProductCostRecord } from "../catalog/cost-dto";
import { productCostDtoSchema } from "../catalog/cost-dto";
import type { CostCompleteness } from "../enums/domain-enums";
import { AppError, type ValidationErrorDetail } from "../errors/app-error";
import {
  addIdr,
  nullableNonNegativeIdrStringSchema,
  parseNullableNonNegativeIdrString,
  type CurrencyCode,
  type IdrAmount,
} from "../money/money-idr";

/**
 * Canonical 6 fixed/unit cost components ratified by DG-2.1 (APPROVED 2026-12-20).
 * Proportional marketplace fee rate (`r`) is strictly excluded from fixed unit cost (`C`)
 * to prevent double counting (BR-COST-005).
 */
export const CANONICAL_COST_COMPONENT_KEYS = [
  "cogs",
  "packaging",
  "sellerDiscount",
  "adsPerUnit",
  "returnsPerUnit",
  "otherFixedPerUnit",
] as const;

export type CostComponentKey = (typeof CANONICAL_COST_COMPONENT_KEYS)[number];

export const OPTIONAL_COST_COMPONENT_KEYS = [
  "packaging",
  "sellerDiscount",
  "adsPerUnit",
  "returnsPerUnit",
  "otherFixedPerUnit",
] as const;

export const COST_SOURCE_VALUES = [
  "OWNER_INPUT",
  "PROVIDER_DATA",
  "CONNECTION_CONFIG",
  "TRANSACTION_DATA",
  "ESTIMATE",
] as const;

export type CostSource = (typeof COST_SOURCE_VALUES)[number];

export const costSourceSchema = z.enum(COST_SOURCE_VALUES);

export const productIdParamSchema = z.string().uuid();

const ASSUMPTION_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const MAX_ASSUMPTION_KEYS = 20;
const MAX_ASSUMPTION_STRING_LENGTH = 500;
const MAX_ASSUMPTION_ARRAY_ITEMS = 20;

/**
 * Assumption keys or flags that indicate proportional marketplace fees are being
 * folded into fixed unit cost `C` — rejected to prevent fee double-counting (BR-COST-005).
 */
const FORBIDDEN_FEE_DOUBLE_COUNT_KEYS = new Set([
  "feerate",
  "marketplacefeerate",
  "commissionrate",
  "providerfeerate",
  "adminfeerate",
  "platformfeerate",
]);

const FORBIDDEN_FEE_DOUBLE_COUNT_BOOL_KEYS = new Set([
  "includesmarketplacefee",
  "feeincludedinfixedcost",
  "includescommissionrate",
  "doublecountmarketplacefee",
]);

const assumptionValueSchema = z.union([
  z.string().max(MAX_ASSUMPTION_STRING_LENGTH),
  z.number().finite(),
  z.boolean(),
  z.array(z.string().max(MAX_ASSUMPTION_STRING_LENGTH)).max(MAX_ASSUMPTION_ARRAY_ITEMS),
]);

export const patchProductCostComponentsSchema = z
  .object({
    cogs: nullableNonNegativeIdrStringSchema,
    packaging: nullableNonNegativeIdrStringSchema,
    sellerDiscount: nullableNonNegativeIdrStringSchema,
    adsPerUnit: nullableNonNegativeIdrStringSchema,
    returnsPerUnit: nullableNonNegativeIdrStringSchema,
    otherFixedPerUnit: nullableNonNegativeIdrStringSchema,
    currencyCode: z.literal("IDR"),
  })
  .strict();

export const patchProductCostSourceSchema = z
  .object({
    cogs: costSourceSchema.optional(),
    packaging: costSourceSchema.optional(),
    sellerDiscount: costSourceSchema.optional(),
    adsPerUnit: costSourceSchema.optional(),
    returnsPerUnit: costSourceSchema.optional(),
    otherFixedPerUnit: costSourceSchema.optional(),
  })
  .strict();

export const patchProductCostAssumptionsSchema = z
  .record(
    z.string().regex(ASSUMPTION_KEY_PATTERN, "Kunci asumsi tidak valid."),
    assumptionValueSchema,
  )
  .refine(
    (obj) => Object.keys(obj).length <= MAX_ASSUMPTION_KEYS,
    `Maksimal ${MAX_ASSUMPTION_KEYS} entri asumsi per versi biaya.`,
  );

/**
 * Strict request contract for `PATCH /api/products/:id/cost` (API_CONTRACTS.md §7.3, DG-2.1).
 * Note: `completeness`, `workspaceId`, `version`, and `feeRate` are intentionally absent
 * and rejected by `.strict()` because the backend computes completeness and enforces tenant scope.
 */
export const patchProductCostRequestSchema = z
  .object({
    expectedVersion: z.number().int().min(0),
    cost: patchProductCostComponentsSchema,
    source: patchProductCostSourceSchema.default({}),
    assumptions: patchProductCostAssumptionsSchema.default({}),
  })
  .strict();

export type PatchProductCostRequest = z.infer<typeof patchProductCostRequestSchema>;

export const costInvalidationSummarySchema = z
  .object({
    recommendationCount: z.number().int().min(0),
    proposalCount: z.number().int().min(0),
  })
  .strict();

export type CostInvalidationSummary = z.infer<typeof costInvalidationSummarySchema>;

export const patchProductCostResponseDtoSchema = z
  .object({
    productId: z.string().uuid(),
    cost: productCostDtoSchema,
    invalidated: costInvalidationSummarySchema,
  })
  .strict();

export type PatchProductCostResponseDto = z.infer<typeof patchProductCostResponseDtoSchema>;

export interface EvaluatedProductCost {
  readonly cogs: IdrAmount | null;
  readonly packaging: IdrAmount | null;
  readonly sellerDiscount: IdrAmount | null;
  readonly adsPerUnit: IdrAmount | null;
  readonly returnsPerUnit: IdrAmount | null;
  readonly otherFixedPerUnit: IdrAmount | null;
  readonly completeness: CostCompleteness;
  readonly isEstimated: boolean;
  readonly totalFixedUnitCost: IdrAmount | null;
  readonly unprovidedOptionalComponents: readonly CostComponentKey[];
  readonly source: Readonly<Partial<Record<CostComponentKey, CostSource>>>;
  readonly assumptions: Readonly<Record<string, unknown>>;
  readonly currencyCode: CurrencyCode;
}

function hasNonEmptyAssumptionNote(value: unknown): boolean {
  if (typeof value === "string") {
    return value.trim().length > 0;
  }
  if (Array.isArray(value)) {
    return value.some((item) => typeof item === "string" && item.trim().length > 0);
  }
  return false;
}

function normalizeAssumptions(
  rawAssumptions: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const sortedKeys = Object.keys(rawAssumptions).sort();
  const normalized: Record<string, unknown> = {};
  for (const key of sortedKeys) {
    const value = rawAssumptions[key];
    if (typeof value === "string") {
      normalized[key] = value.trim();
    } else if (Array.isArray(value)) {
      normalized[key] = value.map((item) => (typeof item === "string" ? item.trim() : item));
    } else {
      normalized[key] = value;
    }
  }
  return Object.freeze(normalized);
}

/**
 * Validates and evaluates a canonical 6-component ProductCost update request.
 *
 * Enforced business invariants (BUSINESS_RULES.md §5, DATABASE_SCHEMA.md §6.7, DG-2.1):
 * 1. Missing (`null`) is NEVER coerced to `0n`.
 * 2. Mandatory `cogs` cannot be `0n` (must be `> 0n` or `null` when unknown -> `INCOMPLETE`).
 * 3. Every non-null component (including explicit `"0"`) must declare a valid `source[field]`.
 * 4. Null components cannot declare a `source[field]` (prevents fabricated provenance).
 * 5. Any component with `source[field] === "ESTIMATE"` requires a non-empty basis in
 *    `assumptions[field]` so estimated assumptions remain visibly traceable.
 * 6. Rejects double-counted proportional marketplace fee metadata in fixed cost assumptions.
 * 7. Computes authoritative `completeness`:
 *    - `INCOMPLETE` when `cogs === null`
 *    - `ESTIMATED` when `cogs > 0n` and at least one provided component has `source === "ESTIMATE"`
 *    - `COMPLETE` when `cogs > 0n` and no provided component has `source === "ESTIMATE"`
 */
export function evaluateProductCostInput(input: PatchProductCostRequest): EvaluatedProductCost {
  const details: ValidationErrorDetail[] = [];

  const parsedAmounts: Record<CostComponentKey, IdrAmount | null> = {
    cogs: parseNullableNonNegativeIdrString(input.cost.cogs, "cost.cogs"),
    packaging: parseNullableNonNegativeIdrString(input.cost.packaging, "cost.packaging"),
    sellerDiscount: parseNullableNonNegativeIdrString(
      input.cost.sellerDiscount,
      "cost.sellerDiscount",
    ),
    adsPerUnit: parseNullableNonNegativeIdrString(input.cost.adsPerUnit, "cost.adsPerUnit"),
    returnsPerUnit: parseNullableNonNegativeIdrString(
      input.cost.returnsPerUnit,
      "cost.returnsPerUnit",
    ),
    otherFixedPerUnit: parseNullableNonNegativeIdrString(
      input.cost.otherFixedPerUnit,
      "cost.otherFixedPerUnit",
    ),
  };

  // BR-OPEN-01 & DATABASE_SCHEMA.md §6.7: cogs must be > 0 when present (never 0).
  if (parsedAmounts.cogs !== null && parsedAmounts.cogs <= 0n) {
    details.push({
      field: "cost.cogs",
      issue: "cogs_must_be_positive_or_null",
    });
  }

  // Validate provenance (source) and estimate assumptions per canonical component.
  const normalizedSource: Partial<Record<CostComponentKey, CostSource>> = {};
  let hasEstimateSource = false;

  for (const key of CANONICAL_COST_COMPONENT_KEYS) {
    const amount = parsedAmounts[key];
    const componentSource = input.source[key];

    if (amount === null) {
      if (componentSource !== undefined) {
        details.push({
          field: `source.${key}`,
          issue: "source_provided_for_null_component",
        });
      }
      continue;
    }

    if (componentSource === undefined) {
      details.push({
        field: `source.${key}`,
        issue:
          amount === 0n ? "explicit_zero_requires_source" : "non_null_component_requires_source",
      });
      continue;
    }

    normalizedSource[key] = componentSource;

    if (componentSource === "ESTIMATE") {
      hasEstimateSource = true;
      if (!hasNonEmptyAssumptionNote(input.assumptions[key])) {
        details.push({
          field: `assumptions.${key}`,
          issue: "estimate_requires_assumption_basis",
        });
      }
    }
  }

  // BR-COST-005: prevent embedding proportional marketplace fee rates inside fixed unit costs.
  // Normalize separators (`_`, `-`, `.`) permitted by ASSUMPTION_KEY_PATTERN so snake_case/kebab-case
  // variants (e.g. `fee_rate`, `marketplace-fee-rate`, `includes_marketplace_fee`) cannot bypass checks.
  for (const [key, value] of Object.entries(input.assumptions)) {
    const normalizedKey = key.toLowerCase().replace(/[_.-]/g, "");
    if (FORBIDDEN_FEE_DOUBLE_COUNT_KEYS.has(normalizedKey)) {
      details.push({
        field: `assumptions.${key}`,
        issue: "marketplace_fee_rate_must_not_be_in_fixed_cost",
      });
    }
    if (FORBIDDEN_FEE_DOUBLE_COUNT_BOOL_KEYS.has(normalizedKey) && value === true) {
      details.push({
        field: `assumptions.${key}`,
        issue: "marketplace_fee_double_count_forbidden",
      });
    }
  }

  if (details.length > 0) {
    throw new AppError({
      code: "COST_INVALID",
      message: "Konfigurasi biaya produk tidak valid. Periksa komponen biaya, sumber, dan asumsi.",
      details,
    });
  }

  const completeness: CostCompleteness =
    parsedAmounts.cogs === null ? "INCOMPLETE" : hasEstimateSource ? "ESTIMATED" : "COMPLETE";

  const unprovidedOptionalComponents: CostComponentKey[] = [];
  for (const key of OPTIONAL_COST_COMPONENT_KEYS) {
    if (parsedAmounts[key] === null) {
      unprovidedOptionalComponents.push(key);
    }
  }

  let totalFixedUnitCost: IdrAmount | null = null;
  if (parsedAmounts.cogs !== null) {
    totalFixedUnitCost = computeFixedUnitCostFromComponents(parsedAmounts);
  }

  return Object.freeze({
    cogs: parsedAmounts.cogs,
    packaging: parsedAmounts.packaging,
    sellerDiscount: parsedAmounts.sellerDiscount,
    adsPerUnit: parsedAmounts.adsPerUnit,
    returnsPerUnit: parsedAmounts.returnsPerUnit,
    otherFixedPerUnit: parsedAmounts.otherFixedPerUnit,
    completeness,
    isEstimated: completeness === "ESTIMATED",
    totalFixedUnitCost,
    unprovidedOptionalComponents: Object.freeze(unprovidedOptionalComponents),
    source: Object.freeze(normalizedSource),
    assumptions: normalizeAssumptions(input.assumptions),
    currencyCode: input.cost.currencyCode,
  });
}

/**
 * Computes authoritative total fixed unit cost `C` ({IDR}) from a validated or persisted
 * ProductCost record. Returns `null` when `cogs` is missing or completeness is `INCOMPLETE`
 * so missing costs are NEVER silently treated as zero.
 */
export function computeFixedUnitCost(
  record: Pick<
    ProductCostRecord,
    | "cogs"
    | "packaging"
    | "sellerDiscount"
    | "adsPerUnit"
    | "returnsPerUnit"
    | "otherFixedPerUnit"
    | "completeness"
  >,
): IdrAmount | null {
  if (record.completeness === "INCOMPLETE" || record.cogs === null) {
    return null;
  }
  if (record.cogs <= 0n) {
    throw new AppError({
      code: "COST_INVALID",
      message: "COGS produk harus lebih besar dari nol untuk biaya lengkap atau perkiraan.",
      details: [{ field: "cost.cogs", issue: "cogs_must_be_positive" }],
    });
  }
  return computeFixedUnitCostFromComponents(record);
}

function computeFixedUnitCostFromComponents(
  components: Readonly<Record<CostComponentKey, IdrAmount | null>>,
): IdrAmount {
  let total: IdrAmount = 0n;
  for (const key of CANONICAL_COST_COMPONENT_KEYS) {
    const value = components[key];
    if (value !== null) {
      if (value < 0n) {
        throw new AppError({
          code: "COST_INVALID",
          message: `Komponen biaya ${key} tidak boleh bernilai negatif.`,
          details: [{ field: `cost.${key}`, issue: "must_be_non_negative" }],
        });
      }
      total = addIdr(total, value);
    }
  }
  if (total <= 0n) {
    throw new AppError({
      code: "COST_INVALID",
      message: "Total biaya per unit harus lebih besar dari nol.",
      details: [{ field: "cost.cogs", issue: "total_cost_must_be_positive" }],
    });
  }
  return total;
}

function stableJsonStringify(record: Readonly<Record<string, unknown>>): string {
  const keys = Object.keys(record).sort();
  const ordered: Record<string, unknown> = {};
  for (const key of keys) {
    ordered[key] = record[key];
  }
  return JSON.stringify(ordered);
}

/**
 * Checks canonical material equality between an existing persisted ProductCostRecord
 * and a newly evaluated ProductCost input. Used to avoid creating redundant cost versions
 * on identical no-op PATCH requests (BUSINESS_RULES.md §5.5).
 */
export function isMateriallyEqualProductCost(
  existing: ProductCostRecord,
  candidate: EvaluatedProductCost,
): boolean {
  return (
    existing.cogs === candidate.cogs &&
    existing.packaging === candidate.packaging &&
    existing.sellerDiscount === candidate.sellerDiscount &&
    existing.adsPerUnit === candidate.adsPerUnit &&
    existing.returnsPerUnit === candidate.returnsPerUnit &&
    existing.otherFixedPerUnit === candidate.otherFixedPerUnit &&
    existing.completeness === candidate.completeness &&
    existing.currencyCode === candidate.currencyCode &&
    stableJsonStringify(existing.source) === stableJsonStringify(candidate.source) &&
    stableJsonStringify(existing.assumptions) === stableJsonStringify(candidate.assumptions)
  );
}
