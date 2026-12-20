import { AppError } from "../errors/app-error";
import {
  DECIMAL_RATE_ONE_SCALED,
  DECIMAL_RATE_SCALE,
  type DecimalRate,
} from "../money/decimal-rate";

/**
 * Canonical connection fee-rate ownership contract ratified by `ADR-007` / `DG-CORE-05-FEE`
 * (Option A, ACCEPTED 2026-12-20):
 *
 * - `marketplace_connections.fee_rate` is the SINGLE authoritative proportional fee rate (`r`)
 *   for every listing belonging to that marketplace connection in MVP Inti.
 * - Listing-level overrides, `fee_schedules`, and tiered/fixed+percentage models are explicitly
 *   OUT OF SCOPE (DEFERRED).
 * - Missing (`null`) fee rates MUST NEVER be coerced to `0` and MUST fail closed (`422 COST_INCOMPLETE`).
 * - Out-of-interval fee rates (`< 0` or `>= 1`) MUST fail closed (`422 COST_INVALID`).
 */

export interface AuthoritativeConnectionFeeSource {
  readonly id: string;
  readonly workspaceId: string;
  readonly feeRate: DecimalRate | null;
}

/**
 * Resolves and validates the canonical connection-level effective fee rate (`r`)
 * for a marketplace connection scoped to `expectedWorkspaceId`.
 *
 * Does NOT accept or apply any listing-level override, and does NOT infer fee rates
 * from provider labels, product names, simulator identity, or text assumptions.
 */
export function resolveAuthoritativeConnectionFeeRate(
  connection: AuthoritativeConnectionFeeSource | null | undefined,
  expectedWorkspaceId: string,
): DecimalRate {
  if (!connection || connection.workspaceId !== expectedWorkspaceId) {
    throw new AppError({
      code: "NOT_FOUND",
      message: "Koneksi marketplace tidak ditemukan pada workspace ini.",
    });
  }

  if (connection.feeRate === null) {
    throw new AppError({
      code: "COST_INCOMPLETE",
      message:
        "Rasio biaya (fee rate) koneksi marketplace belum dikonfigurasi. Lengkapi fee rate toko sebelum menghitung profitabilitas atau menyetujui usulan.",
      details: [{ field: "connection.feeRate", issue: "connection_fee_rate_missing" }],
    });
  }

  return validateConnectionFeeRateValue(connection.feeRate, "connection.feeRate");
}

/**
 * Validates a candidate connection fee rate before persistence or financial computation.
 * Enforces `0 <= feeRate < 1` in exact NUMERIC(9,6) `DecimalRate` representation.
 */
export function validateConnectionFeeRateValue(
  feeRate: DecimalRate | null | undefined,
  fieldName = "feeRate",
): DecimalRate {
  if (
    !feeRate ||
    typeof feeRate.scaled !== "bigint" ||
    feeRate.scale !== DECIMAL_RATE_SCALE ||
    feeRate.scaled < 0n ||
    feeRate.scaled >= DECIMAL_RATE_ONE_SCALED
  ) {
    throw new AppError({
      code: "COST_INVALID",
      message: "Rasio biaya (fee rate) koneksi marketplace harus berada pada rentang [0, 1).",
      details: [{ field: fieldName, issue: "rate_out_of_unit_interval" }],
    });
  }

  return feeRate;
}
