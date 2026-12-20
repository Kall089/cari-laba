export const SIMULATOR_SCHEMA_VERSION = "20261220_01_simulator_v1";

/**
 * Versioned, idempotent DDL owned exclusively by apps/simulator (DG-4.1).
 * Applied strictly to the dedicated simulator PostgreSQL database (`carilaba_simulator` / `carilaba_simulator_test`).
 * Zero foreign keys or references to CariLaba's application database (`carilaba`).
 */
export const SIMULATOR_DDL_V1 = `
CREATE TABLE IF NOT EXISTS sim_schema_migrations (
  version TEXT PRIMARY KEY CHECK (length(version) BETWEEN 1 AND 128),
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sim_workspace_states (
  workspace_id UUID NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('sim-a', 'sim-b')),
  reset_epoch BIGINT NOT NULL DEFAULT 0 CHECK (reset_epoch >= 0),
  fault_mode TEXT NOT NULL DEFAULT 'NORMAL' CHECK (
    fault_mode IN ('NORMAL', 'FAIL_BEFORE_WRITE', 'FAIL_ONCE', 'TIMEOUT_AFTER_WRITE', 'RATE_LIMITED')
  ),
  fail_listing_id TEXT NULL CHECK (fail_listing_id IS NULL OR length(fail_listing_id) BETWEEN 1 AND 255),
  fail_once_consumed BOOLEAN NOT NULL DEFAULT FALSE,
  fixture_version TEXT NOT NULL DEFAULT 'v1' CHECK (length(fixture_version) BETWEEN 1 AND 32),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, provider)
);

CREATE TABLE IF NOT EXISTS sim_listings (
  workspace_id UUID NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('sim-a', 'sim-b')),
  external_listing_id TEXT NOT NULL CHECK (length(external_listing_id) BETWEEN 1 AND 255),
  external_variant_id TEXT NULL CHECK (external_variant_id IS NULL OR length(external_variant_id) BETWEEN 1 AND 255),
  variant_label TEXT NULL CHECK (variant_label IS NULL OR length(variant_label) <= 180),
  sku TEXT NULL CHECK (sku IS NULL OR length(sku) <= 160),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
  category TEXT NOT NULL CHECK (length(category) BETWEEN 1 AND 120),
  price BIGINT NULL CHECK (price IS NULL OR price > 0),
  currency_code CHAR(3) NOT NULL DEFAULT 'IDR' CHECK (currency_code = 'IDR'),
  stock TEXT NULL CHECK (stock IS NULL OR length(stock) <= 40),
  min_price BIGINT NOT NULL CHECK (min_price > 0),
  max_price BIGINT NOT NULL CHECK (max_price >= min_price),
  price_step BIGINT NOT NULL CHECK (price_step > 0),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'INACTIVE')),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, provider)
    REFERENCES sim_workspace_states (workspace_id, provider)
    ON DELETE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_sim_listings_workspace_provider_external
  ON sim_listings (workspace_id, provider, external_listing_id, external_variant_id)
  NULLS NOT DISTINCT;

CREATE INDEX IF NOT EXISTS idx_sim_listings_workspace_provider_order
  ON sim_listings (workspace_id, provider, external_listing_id ASC, COALESCE(external_variant_id, '') ASC);

CREATE TABLE IF NOT EXISTS sim_idempotency_keys (
  workspace_id UUID NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('sim-a', 'sim-b')),
  operation_type TEXT NOT NULL CHECK (operation_type IN ('PRICE_UPDATE', 'SET_FAULT_MODE', 'RESET')),
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 160),
  payload_hash TEXT NOT NULL CHECK (length(payload_hash) = 64),
  reset_epoch BIGINT NOT NULL CHECK (reset_epoch >= 0),
  status_code INTEGER NOT NULL CHECK (status_code BETWEEN 200 AND 599),
  response_body JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, provider, operation_type, idempotency_key),
  FOREIGN KEY (workspace_id, provider)
    REFERENCES sim_workspace_states (workspace_id, provider)
    ON DELETE RESTRICT
);

CREATE INDEX IF NOT EXISTS idx_sim_idempotency_workspace_provider_created
  ON sim_idempotency_keys (workspace_id, provider, created_at DESC);
`;
