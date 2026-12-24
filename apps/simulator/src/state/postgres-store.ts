import { randomUUID } from "node:crypto";

import { Pool, type PoolClient } from "pg";

import { evaluateWriteFault, validatePriceMutationPreconditions } from "../faults/fault-engine.ts";
import {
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
  type SimulatorFaultMode,
  type SimulatorListingRecord,
  type SimulatorListingStatus,
  type SimulatorWorkspaceStateRecord,
  type UpdatePriceInput,
  type UpdatePriceResponseBody,
  type UpdatePriceStoreResult,
  type WireProvider,
} from "../types.ts";
import { SIMULATOR_DDL_V1, SIMULATOR_SCHEMA_VERSION } from "./schema.sql.ts";
import type { GetPriceQuery, ListListingsQuery, SimulatorStateStore } from "./store.ts";

interface PgWorkspaceStateRow {
  workspace_id: string;
  provider: WireProvider;
  reset_epoch: string;
  fault_mode: SimulatorFaultMode;
  fail_listing_id: string | null;
  fail_once_consumed: boolean;
  fixture_version: string;
  updated_at: Date;
}

interface PgListingRow {
  external_listing_id: string;
  external_variant_id: string | null;
  variant_label: string | null;
  sku: string | null;
  title: string;
  category: string;
  price: string | null;
  currency_code: string;
  stock: string | null;
  min_price: string;
  max_price: string;
  price_step: string;
  status: SimulatorListingStatus;
  version: number;
  updated_at: Date;
}

interface PgIdempotencyRow {
  payload_hash: string;
  reset_epoch: string;
  response_body: unknown;
}

export interface PostgresSimulatorStoreOptions {
  readonly connectionString: string;
  readonly rateLimitRetryAfterSeconds?: number;
  readonly maxPoolConnections?: number;
  readonly now?: () => Date;
}

function mapStateRow(row: PgWorkspaceStateRow): SimulatorWorkspaceStateRecord {
  return {
    workspaceId: row.workspace_id,
    provider: row.provider,
    resetEpoch: Number(row.reset_epoch),
    faultMode: row.fault_mode,
    failListingId: row.fail_listing_id,
    failOnceConsumed: row.fail_once_consumed,
    fixtureVersion: row.fixture_version,
    updatedAt: row.updated_at.toISOString(),
  };
}

function mapListingRow(row: PgListingRow): SimulatorListingRecord {
  const currency = row.currency_code.trimEnd();
  if (currency !== "IDR") {
    throw new SimulatorHttpError({
      code: "INTERNAL_ERROR",
      message: "Data mata uang simulator tidak didukung.",
    });
  }

  return {
    externalListingId: row.external_listing_id,
    externalVariantId: row.external_variant_id,
    variantLabel: row.variant_label,
    sku: row.sku,
    title: row.title,
    category: row.category,
    price: row.price === null ? null : String(row.price),
    currency: "IDR",
    stock: row.stock,
    minPrice: String(row.min_price),
    maxPrice: String(row.max_price),
    priceStep: String(row.price_step),
    status: row.status,
    version: row.version,
    updatedAt: row.updated_at.toISOString(),
  };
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
    // Fall through
  }
  throw new SimulatorHttpError({
    code: "VALIDATION_ERROR",
    message: "Parameter cursor tidak valid.",
  });
}

/**
 * Isolated PostgreSQL persistence store for Marketplace Simulator A/B (DG-4.1).
 * - Connects exclusively to SIMULATOR_DATABASE_URL (`carilaba_simulator` / `carilaba_simulator_test`).
 * - Uses row-level locks (`SELECT ... FOR UPDATE`) inside explicit PostgreSQL transactions to prevent lost updates.
 * - Releases the DB transaction BEFORE any artificial TIMEOUT_AFTER_WRITE delay so locks are never held across sleeps.
 * - Zero dependency on `@carilaba/db` or Prisma.
 */
export class PostgresSimulatorStore implements SimulatorStateStore {
  private readonly pool: Pool;
  private readonly rateLimitRetryAfterSeconds: number;
  private readonly now: () => Date;
  private initialized = false;

  constructor(options: PostgresSimulatorStoreOptions) {
    this.pool = new Pool({
      connectionString: options.connectionString,
      max: options.maxPoolConnections ?? 10,
      idleTimeoutMillis: 15_000,
      connectionTimeoutMillis: 5_000,
    });
    this.rateLimitRetryAfterSeconds = options.rateLimitRetryAfterSeconds ?? 5;
    this.now = options.now ?? (() => new Date());
  }

  public async initialize(): Promise<void> {
    if (this.initialized) {
      return;
    }

    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(SIMULATOR_DDL_V1);
      await client.query(
        `INSERT INTO sim_schema_migrations (version)
         VALUES ($1)
         ON CONFLICT (version) DO NOTHING`,
        [SIMULATOR_SCHEMA_VERSION],
      );
      await client.query("COMMIT");
      this.initialized = true;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  public async close(): Promise<void> {
    await this.pool.end();
  }

  private async runInTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    if (!this.initialized) {
      await this.initialize();
    }

    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Ensures a workspace/provider state row and deterministic v1 fixtures exist,
   * then acquires a `FOR UPDATE` row lock on `sim_workspace_states` to serialize mutations.
   */
  private async ensureAndLockWorkspaceState(
    client: PoolClient,
    workspaceId: string,
    provider: WireProvider,
    forUpdate: boolean,
  ): Promise<SimulatorWorkspaceStateRecord> {
    const normalizedWorkspaceId = workspaceId.toLowerCase();
    const nowDate = this.now();

    const insertResult = await client.query(
      `INSERT INTO sim_workspace_states (
         workspace_id, provider, reset_epoch, fault_mode, fail_listing_id, fail_once_consumed, fixture_version, created_at, updated_at
       )
       VALUES ($1::uuid, $2, 0, 'NORMAL', NULL, FALSE, $3, $4, $4)
       ON CONFLICT (workspace_id, provider) DO NOTHING`,
      [normalizedWorkspaceId, provider, FIXTURE_VERSION, nowDate],
    );

    const lockClause = forUpdate ? "FOR UPDATE" : "";
    const stateRes = await client.query<PgWorkspaceStateRow>(
      `SELECT workspace_id, provider, reset_epoch, fault_mode, fail_listing_id, fail_once_consumed, fixture_version, updated_at
       FROM sim_workspace_states
       WHERE workspace_id = $1::uuid AND provider = $2
       ${lockClause}`,
      [normalizedWorkspaceId, provider],
    );

    const stateRow = stateRes.rows[0];
    if (!stateRow) {
      throw new SimulatorHttpError({
        code: "INTERNAL_ERROR",
        message: "Gagal menginisialisasi state workspace simulator.",
      });
    }

    if ((insertResult.rowCount ?? 0) > 0) {
      await this.seedFixturesV1(client, normalizedWorkspaceId, provider, nowDate);
    } else {
      // Defensive check if state row exists without seeded fixtures (e.g. concurrent init race)
      const countRes = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM sim_listings
         WHERE workspace_id = $1::uuid AND provider = $2`,
        [normalizedWorkspaceId, provider],
      );
      if (Number(countRes.rows[0]?.count ?? "0") === 0) {
        await this.seedFixturesV1(client, normalizedWorkspaceId, provider, nowDate);
      }
    }

    return mapStateRow(stateRow);
  }

  private async seedFixturesV1(
    client: PoolClient,
    workspaceId: string,
    provider: WireProvider,
    timestamp: Date,
  ): Promise<void> {
    for (const template of getFixtureTemplatesV1(provider)) {
      await client.query(
        `INSERT INTO sim_listings (
           workspace_id, provider, external_listing_id, external_variant_id,
           variant_label, sku, title, category, price, currency_code, stock,
           min_price, max_price, price_step, status, version, updated_at
         )
         VALUES (
           $1::uuid, $2, $3, $4,
           $5, $6, $7, $8, $9::bigint, 'IDR', $10,
           $11::bigint, $12::bigint, $13::bigint, $14, 1, $15
         )
         ON CONFLICT (workspace_id, provider, external_listing_id, external_variant_id) DO NOTHING`,
        [
          workspaceId,
          provider,
          template.externalListingId,
          template.externalVariantId,
          template.variantLabel,
          template.sku,
          template.title,
          template.category,
          template.price,
          template.stock,
          template.minPrice,
          template.maxPrice,
          template.priceStep,
          template.status,
          timestamp,
        ],
      );
    }
  }

  private async findListingOrThrow(
    client: PoolClient,
    workspaceId: string,
    provider: WireProvider,
    externalListingId: string,
    externalVariantId: string | null,
    forUpdate: boolean,
  ): Promise<SimulatorListingRecord> {
    const lockClause = forUpdate ? "FOR UPDATE" : "";
    const res = await client.query<PgListingRow>(
      `SELECT external_listing_id, external_variant_id, variant_label, sku, title, category,
              price, currency_code, stock, min_price, max_price, price_step, status, version, updated_at
       FROM sim_listings
       WHERE workspace_id = $1::uuid
         AND provider = $2
         AND external_listing_id = $3
         AND external_variant_id IS NOT DISTINCT FROM $4
       ${lockClause}`,
      [workspaceId.toLowerCase(), provider, externalListingId, externalVariantId],
    );

    const row = res.rows[0];
    if (row) {
      return mapListingRow(row);
    }

    if (externalVariantId === null) {
      const multiRes = await client.query<{ count: string }>(
        `SELECT COUNT(*)::text AS count
         FROM sim_listings
         WHERE workspace_id = $1::uuid
           AND provider = $2
           AND external_listing_id = $3`,
        [workspaceId.toLowerCase(), provider, externalListingId],
      );
      if (Number(multiRes.rows[0]?.count ?? "0") > 1) {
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

  public async listListings(query: ListListingsQuery): Promise<ListListingsResult> {
    return this.runInTransaction(async (client) => {
      const state = await this.ensureAndLockWorkspaceState(
        client,
        query.workspaceId,
        query.provider,
        false,
      );

      if (query.expectedResetEpoch !== null && query.expectedResetEpoch !== state.resetEpoch) {
        throw new SimulatorHttpError({
          code: "RESET_EPOCH_MISMATCH",
          message: "Reset epoch tidak sesuai dengan state simulator saat ini.",
          currentResetEpoch: state.resetEpoch,
          effectApplied: false,
        });
      }

      let rows: PgListingRow[];
      if (query.cursor) {
        const [cursorId, cursorVariant] = decodeCursor(query.cursor);
        const cursorCheck = await client.query<{ exists: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM sim_listings
             WHERE workspace_id = $1::uuid
               AND provider = $2
               AND external_listing_id = $3
               AND external_variant_id IS NOT DISTINCT FROM $4
           ) AS exists`,
          [state.workspaceId, state.provider, cursorId, cursorVariant],
        );

        if (!cursorCheck.rows[0]?.exists) {
          throw new SimulatorHttpError({
            code: "VALIDATION_ERROR",
            message: "Cursor tidak ditemukan pada scope workspace ini.",
          });
        }

        const res = await client.query<PgListingRow>(
          `SELECT external_listing_id, external_variant_id, variant_label, sku, title, category,
                  price, currency_code, stock, min_price, max_price, price_step, status, version, updated_at
           FROM sim_listings
           WHERE workspace_id = $1::uuid
             AND provider = $2
             AND (external_listing_id, COALESCE(external_variant_id, '')) > ($3, $4)
           ORDER BY external_listing_id ASC, COALESCE(external_variant_id, '') ASC
           LIMIT $5`,
          [state.workspaceId, state.provider, cursorId, cursorVariant ?? "", query.limit + 1],
        );
        rows = res.rows;
      } else {
        const res = await client.query<PgListingRow>(
          `SELECT external_listing_id, external_variant_id, variant_label, sku, title, category,
                  price, currency_code, stock, min_price, max_price, price_step, status, version, updated_at
           FROM sim_listings
           WHERE workspace_id = $1::uuid
             AND provider = $2
           ORDER BY external_listing_id ASC, COALESCE(external_variant_id, '') ASC
           LIMIT $3`,
          [state.workspaceId, state.provider, query.limit + 1],
        );
        rows = res.rows;
      }

      const hasMore = rows.length > query.limit;
      const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
      const items = pageRows.map(mapListingRow);
      const lastItem = items[items.length - 1];

      return {
        items,
        nextCursor:
          hasMore && lastItem
            ? encodeCursor(lastItem.externalListingId, lastItem.externalVariantId)
            : null,
        resetEpoch: state.resetEpoch,
        observedAt: this.now().toISOString(),
        providerRequestId: `sim-req-${randomUUID()}`,
      };
    });
  }

  public async getPrice(query: GetPriceQuery): Promise<GetPriceResult> {
    return this.runInTransaction(async (client) => {
      const state = await this.ensureAndLockWorkspaceState(
        client,
        query.workspaceId,
        query.provider,
        false,
      );

      if (query.expectedResetEpoch !== null && query.expectedResetEpoch !== state.resetEpoch) {
        throw new SimulatorHttpError({
          code: "RESET_EPOCH_MISMATCH",
          message: "Reset epoch tidak sesuai dengan state simulator saat ini.",
          currentResetEpoch: state.resetEpoch,
          effectApplied: false,
        });
      }

      const listing = await this.findListingOrThrow(
        client,
        state.workspaceId,
        state.provider,
        query.externalListingId,
        query.externalVariantId,
        false,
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
        resetEpoch: state.resetEpoch,
        observedAt: this.now().toISOString(),
        providerRequestId: `sim-req-${randomUUID()}`,
      };
    });
  }

  public async updatePrice(input: UpdatePriceInput): Promise<UpdatePriceStoreResult> {
    const providerRequestId = `sim-req-${randomUUID()}`;
    const payloadHash = computeCanonicalPayloadHash({
      externalListingId: input.externalListingId,
      externalVariantId: input.externalVariantId,
      expectedPrice: input.expectedPrice,
      targetPrice: input.targetPrice,
      currency: input.currency,
      resetEpoch: input.resetEpoch,
    });

    // Note: FAIL_ONCE consumes its one-shot flag atomically and MUST commit that state transition
    // even though the HTTP request returns a 503 error. Therefore we capture the rejected error
    // inside the committed transaction and throw AFTER commit.
    let failOnceErrorToThrow: SimulatorHttpError | null = null;

    const txResult = await this.runInTransaction(async (client) => {
      const state = await this.ensureAndLockWorkspaceState(
        client,
        input.workspaceId,
        input.provider,
        true,
      );

      if (input.resetEpoch !== state.resetEpoch) {
        throw new SimulatorHttpError({
          code: "RESET_EPOCH_MISMATCH",
          message: "Permintaan ditolak karena reset epoch sudah usang.",
          currentResetEpoch: state.resetEpoch,
          effectApplied: false,
          providerRequestId,
        });
      }

      const idemRes = await client.query<PgIdempotencyRow>(
        `SELECT payload_hash, reset_epoch, response_body
         FROM sim_idempotency_keys
         WHERE workspace_id = $1::uuid
           AND provider = $2
           AND operation_type = 'PRICE_UPDATE'
           AND idempotency_key = $3`,
        [state.workspaceId, state.provider, input.idempotencyKey],
      );

      const existingIdem = idemRes.rows[0];
      if (existingIdem) {
        if (existingIdem.payload_hash !== payloadHash) {
          throw new SimulatorHttpError({
            code: "IDEMPOTENCY_CONFLICT",
            message: "Idempotency-Key telah digunakan untuk payload yang berbeda.",
            effectApplied: false,
            providerRequestId,
          });
        }
        return {
          response: existingIdem.response_body as UpdatePriceResponseBody,
          replayed: true,
          simulateTimeoutAfterCommit: false,
        };
      }

      const listing = await this.findListingOrThrow(
        client,
        state.workspaceId,
        state.provider,
        input.externalListingId,
        input.externalVariantId,
        true,
      );

      const faultDecision = evaluateWriteFault({
        state,
        externalListingId: listing.externalListingId,
        providerRequestId,
        rateLimitRetryAfterSeconds: this.rateLimitRetryAfterSeconds,
      });

      if (faultDecision.action === "REJECT_BEFORE_WRITE") {
        if (faultDecision.consumeFailOnce) {
          await client.query(
            `UPDATE sim_workspace_states
             SET fault_mode = 'NORMAL',
                 fail_listing_id = NULL,
                 fail_once_consumed = TRUE,
                 updated_at = $3
             WHERE workspace_id = $1::uuid AND provider = $2`,
            [state.workspaceId, state.provider, this.now()],
          );
          failOnceErrorToThrow = faultDecision.error;
          return null;
        }
        throw faultDecision.error;
      }

      validatePriceMutationPreconditions({
        targetPrice: input.targetPrice,
        expectedPrice: input.expectedPrice,
        listing,
        providerRequestId,
      });

      const processedAtDate = this.now();
      const processedAt = processedAtDate.toISOString();

      await client.query(
        `UPDATE sim_listings
         SET price = $5::bigint,
             version = version + 1,
             updated_at = $6
         WHERE workspace_id = $1::uuid
           AND provider = $2
           AND external_listing_id = $3
           AND external_variant_id IS NOT DISTINCT FROM $4`,
        [
          state.workspaceId,
          state.provider,
          listing.externalListingId,
          listing.externalVariantId,
          input.targetPrice,
          processedAtDate,
        ],
      );

      const response: UpdatePriceResponseBody = {
        accepted: true,
        externalListingId: listing.externalListingId,
        externalVariantId: listing.externalVariantId,
        appliedPrice: input.targetPrice,
        currency: "IDR",
        resetEpoch: state.resetEpoch,
        providerRequestId,
        processedAt,
      };

      await client.query(
        `INSERT INTO sim_idempotency_keys (
           workspace_id, provider, operation_type, idempotency_key,
           payload_hash, reset_epoch, status_code, response_body, created_at
         )
         VALUES ($1::uuid, $2, 'PRICE_UPDATE', $3, $4, $5, 200, $6::jsonb, $7)`,
        [
          state.workspaceId,
          state.provider,
          input.idempotencyKey,
          payloadHash,
          state.resetEpoch,
          JSON.stringify(response),
          processedAtDate,
        ],
      );

      return {
        response,
        replayed: false,
        simulateTimeoutAfterCommit: faultDecision.simulateTimeoutAfterCommit,
      };
    });

    if (failOnceErrorToThrow !== null) {
      throw failOnceErrorToThrow;
    }

    if (txResult === null) {
      throw new SimulatorHttpError({
        code: "INTERNAL_ERROR",
        message: "Transaksi mutasi harga simulator tidak menghasilkan respons.",
        providerRequestId,
      });
    }

    return txResult;
  }

  public async setFaultMode(input: SetFaultModeInput): Promise<SetFaultModeResponseBody> {
    const providerRequestId = `sim-req-${randomUUID()}`;
    const normalizedTarget = input.mode === "NORMAL" ? null : input.targetExternalListingId;
    const payloadHash = computeCanonicalPayloadHash({
      mode: input.mode,
      targetExternalListingId: normalizedTarget,
      resetEpoch: input.resetEpoch,
    });

    return this.runInTransaction(async (client) => {
      const state = await this.ensureAndLockWorkspaceState(
        client,
        input.workspaceId,
        input.provider,
        true,
      );

      if (input.resetEpoch !== state.resetEpoch) {
        throw new SimulatorHttpError({
          code: "RESET_EPOCH_MISMATCH",
          message: "Reset epoch tidak sesuai untuk pengaturan fault mode.",
          currentResetEpoch: state.resetEpoch,
          effectApplied: false,
          providerRequestId,
        });
      }

      if (input.idempotencyKey) {
        const idemRes = await client.query<PgIdempotencyRow>(
          `SELECT payload_hash, reset_epoch, response_body
           FROM sim_idempotency_keys
           WHERE workspace_id = $1::uuid
             AND provider = $2
             AND operation_type = 'SET_FAULT_MODE'
             AND idempotency_key = $3`,
          [state.workspaceId, state.provider, input.idempotencyKey],
        );

        const existingIdem = idemRes.rows[0];
        if (existingIdem) {
          if (existingIdem.payload_hash !== payloadHash) {
            throw new SimulatorHttpError({
              code: "IDEMPOTENCY_CONFLICT",
              message: "Idempotency-Key telah digunakan untuk konfigurasi fault yang berbeda.",
              effectApplied: false,
              providerRequestId,
            });
          }
          return existingIdem.response_body as SetFaultModeResponseBody;
        }
      }

      if (normalizedTarget !== null) {
        const existsRes = await client.query<{ exists: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM sim_listings
             WHERE workspace_id = $1::uuid
               AND provider = $2
               AND external_listing_id = $3
           ) AS exists`,
          [state.workspaceId, state.provider, normalizedTarget],
        );
        if (!existsRes.rows[0]?.exists) {
          throw new SimulatorHttpError({
            code: "NOT_FOUND",
            message: "Target listing untuk fault mode tidak ditemukan pada provider ini.",
            effectApplied: false,
            providerRequestId,
          });
        }
      }

      const updatedAtDate = this.now();
      const updatedAt = updatedAtDate.toISOString();

      await client.query(
        `UPDATE sim_workspace_states
         SET fault_mode = $3,
             fail_listing_id = $4,
             fail_once_consumed = FALSE,
             updated_at = $5
         WHERE workspace_id = $1::uuid AND provider = $2`,
        [state.workspaceId, state.provider, input.mode, normalizedTarget, updatedAtDate],
      );

      const response: SetFaultModeResponseBody = {
        workspaceId: state.workspaceId,
        provider: state.provider,
        faultMode: input.mode,
        targetExternalListingId: normalizedTarget,
        resetEpoch: state.resetEpoch,
        providerRequestId,
        updatedAt,
      };

      if (input.idempotencyKey) {
        await client.query(
          `INSERT INTO sim_idempotency_keys (
             workspace_id, provider, operation_type, idempotency_key,
             payload_hash, reset_epoch, status_code, response_body, created_at
           )
           VALUES ($1::uuid, $2, 'SET_FAULT_MODE', $3, $4, $5, 200, $6::jsonb, $7)`,
          [
            state.workspaceId,
            state.provider,
            input.idempotencyKey,
            payloadHash,
            state.resetEpoch,
            JSON.stringify(response),
            updatedAtDate,
          ],
        );
      }

      return response;
    });
  }

  public async resetWorkspace(input: ResetWorkspaceInput): Promise<ResetWorkspaceResponseBody> {
    const providerRequestId = `sim-req-${randomUUID()}`;
    const payloadHash = computeCanonicalPayloadHash({
      resetId: input.resetId,
      expectedEpoch: input.expectedEpoch,
      newEpoch: input.newEpoch,
    });

    return this.runInTransaction(async (client) => {
      const state = await this.ensureAndLockWorkspaceState(
        client,
        input.workspaceId,
        input.provider,
        true,
      );

      const idemRes = await client.query<PgIdempotencyRow>(
        `SELECT payload_hash, reset_epoch, response_body
         FROM sim_idempotency_keys
         WHERE workspace_id = $1::uuid
           AND provider = $2
           AND operation_type = 'RESET'
           AND idempotency_key = $3`,
        [state.workspaceId, state.provider, input.idempotencyKey],
      );

      const existingIdem = idemRes.rows[0];
      if (existingIdem) {
        if (existingIdem.payload_hash !== payloadHash) {
          throw new SimulatorHttpError({
            code: "IDEMPOTENCY_CONFLICT",
            message: "Idempotency-Key reset telah digunakan untuk parameter reset berbeda.",
            effectApplied: false,
            providerRequestId,
          });
        }
        return existingIdem.response_body as ResetWorkspaceResponseBody;
      }

      if (input.newEpoch <= input.expectedEpoch) {
        throw new SimulatorHttpError({
          code: "VALIDATION_ERROR",
          message: "newEpoch harus lebih besar daripada expectedEpoch.",
          effectApplied: false,
          providerRequestId,
        });
      }

      if (input.expectedEpoch !== state.resetEpoch) {
        throw new SimulatorHttpError({
          code: "RESET_EPOCH_MISMATCH",
          message: "expectedEpoch tidak cocok dengan reset epoch simulator saat ini.",
          currentResetEpoch: state.resetEpoch,
          effectApplied: false,
          providerRequestId,
        });
      }

      const resetAtDate = this.now();
      const resetAt = resetAtDate.toISOString();

      await client.query(
        `DELETE FROM sim_listings
         WHERE workspace_id = $1::uuid AND provider = $2`,
        [state.workspaceId, state.provider],
      );

      await this.seedFixturesV1(client, state.workspaceId, state.provider, resetAtDate);

      await client.query(
        `DELETE FROM sim_idempotency_keys
         WHERE workspace_id = $1::uuid
           AND provider = $2
           AND operation_type <> 'RESET'`,
        [state.workspaceId, state.provider],
      );

      await client.query(
        `UPDATE sim_workspace_states
         SET reset_epoch = $3,
             fault_mode = 'NORMAL',
             fail_listing_id = NULL,
             fail_once_consumed = FALSE,
             fixture_version = $4,
             updated_at = $5
         WHERE workspace_id = $1::uuid AND provider = $2`,
        [state.workspaceId, state.provider, input.newEpoch, FIXTURE_VERSION, resetAtDate],
      );

      const restoredRes = await client.query<PgListingRow>(
        `SELECT external_listing_id, external_variant_id, variant_label, sku, title, category,
                price, currency_code, stock, min_price, max_price, price_step, status, version, updated_at
         FROM sim_listings
         WHERE workspace_id = $1::uuid AND provider = $2
         ORDER BY external_listing_id ASC, COALESCE(external_variant_id, '') ASC`,
        [state.workspaceId, state.provider],
      );

      const listingsArray = restoredRes.rows.map(mapListingRow).sort(compareListingsCanonical);
      const fixtureDigest = computeFixtureDigest({
        listings: listingsArray,
        faultMode: "NORMAL",
        resetEpoch: input.newEpoch,
      });

      const response: ResetWorkspaceResponseBody = {
        resetId: input.resetId,
        workspaceId: state.workspaceId,
        provider: state.provider,
        resetEpoch: input.newEpoch,
        faultMode: "NORMAL",
        listingCount: listingsArray.length,
        fixtureVersion: FIXTURE_VERSION,
        fixtureDigest,
        providerRequestId,
        resetAt,
      };

      await client.query(
        `INSERT INTO sim_idempotency_keys (
           workspace_id, provider, operation_type, idempotency_key,
           payload_hash, reset_epoch, status_code, response_body, created_at
         )
         VALUES ($1::uuid, $2, 'RESET', $3, $4, $5, 200, $6::jsonb, $7)`,
        [
          state.workspaceId,
          state.provider,
          input.idempotencyKey,
          payloadHash,
          input.newEpoch,
          JSON.stringify(response),
          resetAtDate,
        ],
      );

      return response;
    });
  }

  public async ping(): Promise<boolean> {
    try {
      await this.pool.query("SELECT 1");
      return true;
    } catch {
      return false;
    }
  }
}
