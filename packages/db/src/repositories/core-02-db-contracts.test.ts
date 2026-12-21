import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";

import { mapPrismaErrorToAppError } from "../errors/prisma-error-mapper";
import { seedDemoCatalogFixtures } from "../seeds/demo-catalog";

const packageRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");

describe("CORE-02 Prisma migration SQL contracts, error mapping & seed guard", () => {
  const core02MigrationSql = readFileSync(
    resolve(
      packageRoot,
      "prisma/migrations/20261220120000_core_02_mvp_business_foundation/migration.sql",
    ),
    "utf8",
  );

  it("enforces forward-only safety, ON DELETE RESTRICT, and MVP Inti phase boundaries", () => {
    // Forward-only safety: zero DROP statements, zero ON DELETE CASCADE, zero ALTER on CORE-01 tables
    expect(core02MigrationSql).not.toMatch(/\bDROP\s+(TABLE|INDEX|TYPE|COLUMN)\b/i);
    expect(core02MigrationSql).not.toMatch(/ON DELETE CASCADE/i);
    expect(core02MigrationSql).toContain("ON DELETE RESTRICT");
    for (const core01Table of [
      '"users"',
      '"workspaces"',
      '"workspace_members"',
      '"sessions"',
      '"login_rate_limits"',
    ]) {
      expect(core02MigrationSql).not.toMatch(new RegExp(`ALTER TABLE\\s+${core01Table}`, "i"));
    }

    // ADR-003 & MVP Inti boundary: no product_variants, no MVP Lanjutan/Visi tables
    expect(core02MigrationSql).not.toContain('CREATE TABLE "product_variants"');
    expect(core02MigrationSql).not.toContain('CREATE TABLE "outbox_events"');
    expect(core02MigrationSql).not.toContain('CREATE TABLE "orders"');
    expect(core02MigrationSql).not.toContain('CREATE TABLE "order_items"');
    expect(core02MigrationSql).not.toContain('CREATE TABLE "customers"');
    expect(core02MigrationSql).not.toContain('CREATE TABLE "inventory_items"');
  });

  it("encodes DG-2.1, DG-2.2, DG-2.3, DG-2.4, ADR-003, and ADR-004 constraints directly in SQL", () => {
    // DG-2.1: canonical 6 ProductCost columns + completeness (no legacy handling/shipping/other_cost)
    expect(core02MigrationSql).toContain('CREATE TABLE "product_costs"');
    expect(core02MigrationSql).toContain('"cogs" BIGINT');
    expect(core02MigrationSql).toContain('"packaging" BIGINT');
    expect(core02MigrationSql).toContain('"seller_discount" BIGINT');
    expect(core02MigrationSql).toContain('"ads_per_unit" BIGINT');
    expect(core02MigrationSql).toContain('"returns_per_unit" BIGINT');
    expect(core02MigrationSql).toContain('"other_fixed_per_unit" BIGINT');
    expect(core02MigrationSql).toContain('"completeness" "cost_completeness" NOT NULL');
    expect(core02MigrationSql).not.toContain('"handling"');
    expect(core02MigrationSql).not.toContain('"shipping"');
    expect(core02MigrationSql).not.toContain('"other_cost"');

    // DG-2.2: single outbox with UNIQUE (workspace_id, event_id) + generic rate_limits
    expect(core02MigrationSql).toContain('CREATE TABLE "outbox"');
    expect(core02MigrationSql).toContain(
      'CREATE UNIQUE INDEX "uq_outbox_workspace_event_id" ON "outbox"("workspace_id", "event_id")',
    );
    expect(core02MigrationSql).toContain('CREATE TABLE "rate_limits"');

    // DG-2.3: single authoritative listing_reservations with partial unique WHERE released_at IS NULL
    expect(core02MigrationSql).toContain('CREATE TABLE "listing_reservations"');
    expect(core02MigrationSql).toContain('CREATE UNIQUE INDEX "uq_listing_reservations_active"');
    expect(core02MigrationSql).toContain('WHERE "released_at" IS NULL');
    expect(core02MigrationSql).not.toContain('"active_reservation"');

    // DG-2.4: proposal_items UNIQUE (workspace_id, recommendation_id) + audit_logs actor FK RESTRICT
    expect(core02MigrationSql).toContain(
      'CREATE UNIQUE INDEX "uq_proposal_items_workspace_recommendation" ON "proposal_items"("workspace_id", "recommendation_id")',
    );
    expect(core02MigrationSql).toContain('CREATE TABLE "audit_logs"');
    expect(core02MigrationSql).toContain(
      'FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE RESTRICT',
    );

    // ADR-003 & ADR-004
    expect(core02MigrationSql).toContain(
      'CREATE UNIQUE INDEX "uq_marketplace_listings_external_no_variant"',
    );
    expect(core02MigrationSql).toContain('CREATE TABLE "execution_attempts"');
    expect(core02MigrationSql).toContain('CHECK ("attempt_number" BETWEEN 1 AND 3)');
  });

  it("maps Prisma persistence errors into safe domain AppErrors without leaking SQL or schema names", () => {
    const busyErr = new Prisma.PrismaClientKnownRequestError(
      "Unique constraint failed on uq_listing_reservations_active",
      {
        code: "P2002",
        clientVersion: "6.19.3",
        meta: { target: ["uq_listing_reservations_active"] },
      },
    );
    const mappedBusy = mapPrismaErrorToAppError(busyErr);
    expect(mappedBusy.code).toBe("LISTING_BUSY");
    expect(mappedBusy.statusCode).toBe(409);
    expect(JSON.stringify(mappedBusy.toPublicBody())).not.toContain("uq_listing_reservations");

    const idemErr = new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
      code: "P2002",
      clientVersion: "6.19.3",
      meta: { target: ["uq_idempotency_records_scope_key"] },
    });
    expect(mapPrismaErrorToAppError(idemErr).code).toBe("IDEMPOTENCY_CONFLICT");

    const fkErr = new Prisma.PrismaClientKnownRequestError("Foreign key constraint failed", {
      code: "P2003",
      clientVersion: "6.19.3",
    });
    const mappedFk = mapPrismaErrorToAppError(fkErr);
    expect(mappedFk.code).toBe("NOT_FOUND");
    expect(mappedFk.statusCode).toBe(404);
  });

  it("refuses to execute demo catalog seed outside development/test environments", async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    try {
      for (const disallowed of ["production", "staging", "preview", "", undefined]) {
        if (disallowed === undefined) {
          delete process.env.NODE_ENV;
        } else {
          process.env.NODE_ENV = disallowed;
        }
        await expect(seedDemoCatalogFixtures()).rejects.toThrow(
          /Refusing to execute demo catalog seed outside development\/test environments/,
        );
      }
    } finally {
      if (previousNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = previousNodeEnv;
      }
    }
  });
});
