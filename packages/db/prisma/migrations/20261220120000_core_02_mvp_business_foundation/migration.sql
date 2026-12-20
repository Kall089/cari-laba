-- CORE-02 MVP Inti Business & Governance Database Foundation Migration
-- Forward-only migration extending immutable CORE-01 (20261220000000_core_01_auth_workspace)
-- Aligned with DATABASE_SCHEMA.md, ADR-003, ADR-004, ADR-006, and approved DG-2.1..DG-2.4
-- Excludes MVP Lanjutan (sync_runs, orders, order_items) and Visi (inventory, customers, automations)

-- CreateEnum
CREATE TYPE "connection_status" AS ENUM ('CONNECTED', 'REAUTH_REQUIRED', 'DISCONNECTED', 'ERROR');

-- CreateEnum
CREATE TYPE "product_status" AS ENUM ('ACTIVE', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "listing_status" AS ENUM ('ACTIVE', 'INACTIVE', 'ARCHIVED', 'UNMAPPED');

-- CreateEnum
CREATE TYPE "data_freshness" AS ENUM ('FRESH', 'STALE', 'UNKNOWN', 'CONFLICT');

-- CreateEnum
CREATE TYPE "cost_completeness" AS ENUM ('COMPLETE', 'ESTIMATED', 'INCOMPLETE');

-- CreateEnum
CREATE TYPE "pricing_mode" AS ENUM ('TARGET_MARGIN', 'EXPLICIT_PRICE', 'RELATIVE_PRICE');

-- CreateEnum
CREATE TYPE "recommendation_status" AS ENUM ('READY', 'STALE', 'EXPIRED', 'REJECTED');

-- CreateEnum
CREATE TYPE "proposal_status" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'EXPIRED', 'SUPERSEDED');

-- CreateEnum
CREATE TYPE "approval_decision" AS ENUM ('APPROVED', 'REJECTED');

-- CreateEnum
CREATE TYPE "execution_status" AS ENUM ('QUEUED', 'EXECUTING', 'UNKNOWN', 'UNVERIFIED', 'VERIFIED', 'FAILED', 'STALE', 'EXPIRED');

-- CreateEnum
CREATE TYPE "execution_attempt_status" AS ENUM ('STARTED', 'PROVIDER_ACCEPTED', 'VERIFIED', 'FAILED', 'STALE', 'UNKNOWN', 'UNVERIFIED', 'EXPIRED');

-- CreateEnum
CREATE TYPE "execution_trigger_type" AS ENUM ('INITIAL', 'MANUAL_RETRY', 'RECOVERY');

-- CreateEnum
CREATE TYPE "listing_reservation_holder_type" AS ENUM ('PROPOSAL', 'EXECUTION');

-- CreateEnum
CREATE TYPE "listing_reservation_reason" AS ENUM ('PENDING_PROPOSAL', 'EXECUTION_ACTIVE', 'FAILED_RETRYABLE', 'UNKNOWN_RECONCILING', 'UNVERIFIED_QUARANTINE');

-- CreateEnum
CREATE TYPE "listing_reservation_release_reason" AS ENUM ('VERIFIED', 'REJECTED', 'EXPIRED', 'SUPERSEDED', 'NOT_SELECTED', 'STALE', 'ABANDONED', 'RETRY_EXHAUSTED', 'RECONCILED', 'RESET_DEMO');

-- CreateEnum
CREATE TYPE "agent_mode" AS ENUM ('FIXED', 'AGENT');

-- CreateEnum
CREATE TYPE "agent_run_status" AS ENUM ('QUEUED', 'RUNNING', 'WAITING_CLARIFICATION', 'COMPLETED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "outbox_status" AS ENUM ('PENDING', 'PUBLISHED', 'FAILED');

-- CreateEnum
CREATE TYPE "audit_actor_type" AS ENUM ('USER', 'SYSTEM', 'WORKER');

-- CreateEnum
CREATE TYPE "budget_entry_type" AS ENUM ('RESERVE', 'SETTLE', 'RELEASE', 'HOLD', 'ADJUSTMENT');

-- CreateEnum
CREATE TYPE "budget_period_status" AS ENUM ('OPEN', 'CLOSED', 'EXCEEDED');

-- CreateTable
CREATE TABLE "marketplace_connections" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID NOT NULL,
    "provider" VARCHAR(80) NOT NULL,
    "external_shop_id" VARCHAR(255),
    "display_name" VARCHAR(160) NOT NULL,
    "credential_ref" TEXT,
    "scopes" JSONB NOT NULL DEFAULT '[]',
    "fee_rate" DECIMAL(9,6),
    "currency_code" CHAR(3) NOT NULL DEFAULT 'IDR',
    "capabilities" JSONB NOT NULL DEFAULT '[]',
    "status" "connection_status" NOT NULL DEFAULT 'CONNECTED',
    "last_synced_at" TIMESTAMPTZ(6),
    "last_sync_error_code" VARCHAR(80),
    "last_sync_error_at" TIMESTAMPTZ(6),
    "is_simulator" BOOLEAN NOT NULL DEFAULT false,
    "simulator_fail_mode" VARCHAR(40),
    "simulator_fail_listing_id" VARCHAR(255),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "marketplace_connections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "products" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID NOT NULL,
    "name" VARCHAR(240) NOT NULL,
    "sku" VARCHAR(120),
    "category" VARCHAR(120),
    "unit" VARCHAR(40) NOT NULL DEFAULT 'pcs',
    "attributes" JSONB NOT NULL DEFAULT '{}',
    "version" INTEGER NOT NULL DEFAULT 1,
    "status" "product_status" NOT NULL DEFAULT 'ACTIVE',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "archived_at" TIMESTAMPTZ(6),

    CONSTRAINT "products_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "product_costs" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "cogs" BIGINT,
    "packaging" BIGINT,
    "seller_discount" BIGINT,
    "ads_per_unit" BIGINT,
    "returns_per_unit" BIGINT,
    "other_fixed_per_unit" BIGINT,
    "completeness" "cost_completeness" NOT NULL,
    "source" JSONB NOT NULL DEFAULT '{}',
    "assumptions" JSONB NOT NULL DEFAULT '{}',
    "currency_code" CHAR(3) NOT NULL DEFAULT 'IDR',
    "created_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "product_costs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "marketplace_listings" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID NOT NULL,
    "connection_id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "external_listing_id" VARCHAR(255) NOT NULL,
    "external_variant_id" VARCHAR(255),
    "variant_label" VARCHAR(180),
    "provider_sku" VARCHAR(160),
    "title" VARCHAR(300),
    "price" BIGINT,
    "currency_code" CHAR(3) NOT NULL DEFAULT 'IDR',
    "stock_snapshot" DECIMAL(18,3),
    "status" "listing_status" NOT NULL DEFAULT 'ACTIVE',
    "version" INTEGER NOT NULL DEFAULT 1,
    "synced_at" TIMESTAMPTZ(6),
    "observed_at" TIMESTAMPTZ(6),
    "freshness" "data_freshness" NOT NULL DEFAULT 'UNKNOWN',
    "requires_reconciliation" BOOLEAN NOT NULL DEFAULT false,
    "last_sync_error_code" VARCHAR(80),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "marketplace_listings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "listing_sales_stats" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID NOT NULL,
    "listing_id" UUID NOT NULL,
    "period_start" DATE NOT NULL,
    "period_end" DATE NOT NULL,
    "period_type" VARCHAR(20) NOT NULL DEFAULT 'MONTH',
    "units" DECIMAL(18,3) NOT NULL,
    "source" VARCHAR(60) NOT NULL,
    "source_reference" VARCHAR(255),
    "observed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "listing_sales_stats_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_runs" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID NOT NULL,
    "user_id" UUID,
    "mode" "agent_mode" NOT NULL,
    "user_message" TEXT,
    "model_id" VARCHAR(120),
    "prompt_version" VARCHAR(80),
    "sanitized_context" JSONB NOT NULL DEFAULT '{}',
    "tool_calls" JSONB NOT NULL DEFAULT '[]',
    "input_tokens" INTEGER,
    "output_tokens" INTEGER,
    "usage" JSONB NOT NULL DEFAULT '{}',
    "status" "agent_run_status" NOT NULL DEFAULT 'RUNNING',
    "fault_mode" VARCHAR(60),
    "error_code" VARCHAR(80),
    "started_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ended_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "agent_events" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "seq" INTEGER NOT NULL,
    "type" VARCHAR(60) NOT NULL,
    "payload" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "price_recommendations" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID NOT NULL,
    "listing_id" UUID NOT NULL,
    "product_id" UUID NOT NULL,
    "agent_run_id" UUID,
    "mode" "pricing_mode" NOT NULL,
    "target_margin_pct" DECIMAL(9,6),
    "explicit_price" BIGINT,
    "relative_price_pct" DECIMAL(9,6),
    "expected_price" BIGINT NOT NULL,
    "target_price" BIGINT NOT NULL,
    "fee_rate" DECIMAL(9,6) NOT NULL,
    "unit_cost" BIGINT NOT NULL,
    "current_contribution" BIGINT NOT NULL,
    "target_contribution" BIGINT NOT NULL,
    "current_margin" DECIMAL(9,6) NOT NULL,
    "target_margin" DECIMAL(9,6) NOT NULL,
    "monthly_units" DECIMAL(18,3),
    "monthly_delta" BIGINT,
    "cost_version" INTEGER NOT NULL,
    "snapshot_version" INTEGER NOT NULL,
    "cost_completeness" "cost_completeness" NOT NULL,
    "currency_code" CHAR(3) NOT NULL DEFAULT 'IDR',
    "assumptions" JSONB NOT NULL DEFAULT '{}',
    "risk_scenarios" JSONB NOT NULL DEFAULT '[]',
    "input_provenance" JSONB NOT NULL DEFAULT '{}',
    "status" "recommendation_status" NOT NULL DEFAULT 'READY',
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "price_recommendations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "proposals" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID NOT NULL,
    "proposal_group_id" UUID NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "status" "proposal_status" NOT NULL DEFAULT 'PENDING',
    "source" VARCHAR(24) NOT NULL,
    "created_by" UUID,
    "agent_run_id" UUID,
    "supersedes_id" UUID,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "reset_epoch" BIGINT NOT NULL,
    "summary" JSONB NOT NULL DEFAULT '{}',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "proposals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "proposal_items" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID NOT NULL,
    "proposal_id" UUID NOT NULL,
    "recommendation_id" UUID NOT NULL,
    "listing_id" UUID NOT NULL,
    "expected_price" BIGINT NOT NULL,
    "target_price" BIGINT NOT NULL,
    "cost_version" INTEGER NOT NULL,
    "snapshot_version" INTEGER NOT NULL,
    "effective_fee_rate" DECIMAL(9,6) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "proposal_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "approvals" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID NOT NULL,
    "proposal_id" UUID NOT NULL,
    "proposal_version" INTEGER NOT NULL,
    "actor_id" UUID NOT NULL,
    "decision" "approval_decision" NOT NULL,
    "selected_items_hash" VARCHAR(128) NOT NULL,
    "decided_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "idempotency_key" VARCHAR(128),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "approvals_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "approval_items" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID NOT NULL,
    "approval_id" UUID NOT NULL,
    "proposal_id" UUID NOT NULL,
    "proposal_item_id" UUID NOT NULL,
    "listing_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "approval_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "executions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID NOT NULL,
    "proposal_id" UUID NOT NULL,
    "proposal_item_id" UUID NOT NULL,
    "approval_id" UUID NOT NULL,
    "approval_item_id" UUID NOT NULL,
    "listing_id" UUID NOT NULL,
    "status" "execution_status" NOT NULL DEFAULT 'QUEUED',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "can_retry" BOOLEAN NOT NULL DEFAULT false,
    "execute_by" TIMESTAMPTZ(6) NOT NULL,
    "lease_token" UUID,
    "lease_until" TIMESTAMPTZ(6),
    "expected_price" BIGINT NOT NULL,
    "target_price" BIGINT NOT NULL,
    "read_back_price" BIGINT,
    "read_back_at" TIMESTAMPTZ(6),
    "provider_request_id" VARCHAR(255),
    "unknown_at" TIMESTAMPTZ(6),
    "verify_by" TIMESTAMPTZ(6),
    "retry_disabled_at" TIMESTAMPTZ(6),
    "reset_epoch" BIGINT NOT NULL,
    "last_error_code" VARCHAR(80),
    "last_error_metadata" JSONB,
    "started_at" TIMESTAMPTZ(6),
    "finished_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "executions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "execution_attempts" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID NOT NULL,
    "execution_id" UUID NOT NULL,
    "attempt_number" SMALLINT NOT NULL,
    "trigger_type" "execution_trigger_type" NOT NULL,
    "idempotency_key" VARCHAR(160) NOT NULL,
    "status" "execution_attempt_status" NOT NULL DEFAULT 'STARTED',
    "expected_price" BIGINT NOT NULL,
    "target_price" BIGINT NOT NULL,
    "observed_price_before" BIGINT,
    "observed_price_after" BIGINT,
    "provider_request_id" VARCHAR(255),
    "provider_http_status" INTEGER,
    "error_code" VARCHAR(80),
    "error_message_safe" TEXT,
    "read_back_at" TIMESTAMPTZ(6),
    "verification_evidence" JSONB,
    "started_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finished_at" TIMESTAMPTZ(6),

    CONSTRAINT "execution_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "listing_reservations" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID NOT NULL,
    "listing_id" UUID NOT NULL,
    "holder_type" "listing_reservation_holder_type" NOT NULL,
    "proposal_id" UUID,
    "proposal_item_id" UUID,
    "execution_id" UUID,
    "reason" "listing_reservation_reason" NOT NULL,
    "reset_epoch" BIGINT NOT NULL DEFAULT 0,
    "acquired_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "released_at" TIMESTAMPTZ(6),
    "release_reason" "listing_reservation_release_reason",

    CONSTRAINT "listing_reservations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "outbox" (
    "event_id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID NOT NULL,
    "execution_id" UUID NOT NULL,
    "type" VARCHAR(80) NOT NULL,
    "payload" JSONB NOT NULL DEFAULT '{}',
    "status" "outbox_status" NOT NULL DEFAULT 'PENDING',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "published_at" TIMESTAMPTZ(6),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "claimed_at" TIMESTAMPTZ(6),
    "claim_token" UUID,
    "last_error_code" VARCHAR(80),

    CONSTRAINT "outbox_pkey" PRIMARY KEY ("event_id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID NOT NULL,
    "actor_type" "audit_actor_type" NOT NULL,
    "actor_id" UUID,
    "event" VARCHAR(100) NOT NULL,
    "entity_type" VARCHAR(80),
    "entity_id" UUID,
    "proposal_id" UUID,
    "execution_id" UUID,
    "version" INTEGER,
    "payload_redacted" JSONB NOT NULL DEFAULT '{}',
    "correlation_id" UUID,
    "reset_epoch" BIGINT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rate_limits" (
    "key" VARCHAR(200) NOT NULL,
    "window_start" TIMESTAMPTZ(6) NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 0,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "rate_limits_pkey" PRIMARY KEY ("key","window_start")
);

-- CreateTable
CREATE TABLE "idempotency_records" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID,
    "actor_id" UUID,
    "operation" VARCHAR(100) NOT NULL,
    "idempotency_key" VARCHAR(160) NOT NULL,
    "request_hash" VARCHAR(128) NOT NULL,
    "status" VARCHAR(24) NOT NULL DEFAULT 'IN_PROGRESS',
    "resource_type" VARCHAR(80),
    "resource_id" UUID,
    "response_snapshot" JSONB,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "completed_at" TIMESTAMPTZ(6),

    CONSTRAINT "idempotency_records_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "gemini_budget_periods" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "billing_project" VARCHAR(120) NOT NULL,
    "billing_month" DATE NOT NULL,
    "budget_limit_microusd" BIGINT NOT NULL,
    "reserved_microusd" BIGINT NOT NULL DEFAULT 0,
    "actual_microusd" BIGINT NOT NULL DEFAULT 0,
    "status" "budget_period_status" NOT NULL DEFAULT 'OPEN',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "gemini_budget_periods_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "gemini_budget_ledger" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID,
    "agent_run_id" UUID,
    "period_id" UUID NOT NULL,
    "billing_project" VARCHAR(120) NOT NULL,
    "billing_month" DATE NOT NULL,
    "entry_type" "budget_entry_type" NOT NULL,
    "reserved_microusd" BIGINT NOT NULL DEFAULT 0,
    "actual_microusd" BIGINT NOT NULL DEFAULT 0,
    "model_id" VARCHAR(120),
    "input_tokens" INTEGER,
    "output_tokens" INTEGER,
    "usage_metadata" JSONB NOT NULL DEFAULT '{}',
    "idempotency_key" VARCHAR(160) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "gemini_budget_ledger_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "idx_marketplace_connections_workspace_status" ON "marketplace_connections"("workspace_id", "status");

-- CreateIndex
CREATE INDEX "idx_marketplace_connections_workspace_provider" ON "marketplace_connections"("workspace_id", "provider");

-- CreateIndex
CREATE INDEX "idx_marketplace_connections_workspace_synced" ON "marketplace_connections"("workspace_id", "last_synced_at");

-- CreateIndex
CREATE UNIQUE INDEX "uq_marketplace_connections_workspace_id_id" ON "marketplace_connections"("workspace_id", "id");

-- CreateIndex
CREATE INDEX "idx_products_workspace_status_name" ON "products"("workspace_id", "status", "name");

-- CreateIndex
CREATE INDEX "idx_products_workspace_category" ON "products"("workspace_id", "category");

-- CreateIndex
CREATE UNIQUE INDEX "uq_products_workspace_id_id" ON "products"("workspace_id", "id");

-- CreateIndex
CREATE INDEX "idx_product_costs_workspace_product_version_desc" ON "product_costs"("workspace_id", "product_id", "version" DESC);

-- CreateIndex
CREATE INDEX "idx_product_costs_workspace_completeness" ON "product_costs"("workspace_id", "completeness");

-- CreateIndex
CREATE INDEX "idx_product_costs_workspace_created_desc" ON "product_costs"("workspace_id", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "uq_product_costs_workspace_id_id" ON "product_costs"("workspace_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_product_costs_workspace_product_version" ON "product_costs"("workspace_id", "product_id", "version");

-- CreateIndex
CREATE INDEX "idx_marketplace_listings_workspace_product" ON "marketplace_listings"("workspace_id", "product_id");

-- CreateIndex
CREATE INDEX "idx_marketplace_listings_workspace_conn_status" ON "marketplace_listings"("workspace_id", "connection_id", "status");

-- CreateIndex
CREATE INDEX "idx_marketplace_listings_workspace_freshness" ON "marketplace_listings"("workspace_id", "freshness", "synced_at");

-- CreateIndex
CREATE INDEX "idx_marketplace_listings_workspace_ext_id" ON "marketplace_listings"("workspace_id", "external_listing_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_marketplace_listings_workspace_id_id" ON "marketplace_listings"("workspace_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_marketplace_listings_external_variant" ON "marketplace_listings"("workspace_id", "connection_id", "external_listing_id", "external_variant_id");

-- CreateIndex
CREATE INDEX "idx_listing_sales_stats_listing_period" ON "listing_sales_stats"("workspace_id", "listing_id", "period_start" DESC);

-- CreateIndex
CREATE INDEX "idx_listing_sales_stats_type_period" ON "listing_sales_stats"("workspace_id", "period_type", "period_start" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "uq_listing_sales_stats_workspace_id_id" ON "listing_sales_stats"("workspace_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_listing_sales_stats_period" ON "listing_sales_stats"("workspace_id", "listing_id", "period_start", "period_end", "period_type");

-- CreateIndex
CREATE INDEX "idx_agent_runs_workspace_created_desc" ON "agent_runs"("workspace_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "idx_agent_runs_workspace_status_started" ON "agent_runs"("workspace_id", "status", "started_at" DESC);

-- CreateIndex
CREATE INDEX "idx_agent_runs_workspace_user_created" ON "agent_runs"("workspace_id", "user_id", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "uq_agent_runs_workspace_id_id" ON "agent_runs"("workspace_id", "id");

-- CreateIndex
CREATE INDEX "idx_agent_events_workspace_created_desc" ON "agent_events"("workspace_id", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "uq_agent_events_workspace_id_id" ON "agent_events"("workspace_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_agent_events_workspace_run_seq" ON "agent_events"("workspace_id", "run_id", "seq");

-- CreateIndex
CREATE INDEX "idx_price_recommendations_listing_created" ON "price_recommendations"("workspace_id", "listing_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "idx_price_recommendations_status_created" ON "price_recommendations"("workspace_id", "status", "created_at" DESC);

-- CreateIndex
CREATE INDEX "idx_price_recommendations_agent_run" ON "price_recommendations"("workspace_id", "agent_run_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_price_recommendations_workspace_id_id" ON "price_recommendations"("workspace_id", "id");

-- CreateIndex
CREATE INDEX "idx_proposals_workspace_status_expires" ON "proposals"("workspace_id", "status", "expires_at");

-- CreateIndex
CREATE INDEX "idx_proposals_workspace_group_version_desc" ON "proposals"("workspace_id", "proposal_group_id", "version" DESC);

-- CreateIndex
CREATE INDEX "idx_proposals_workspace_created_desc" ON "proposals"("workspace_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "idx_proposals_workspace_agent_run" ON "proposals"("workspace_id", "agent_run_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_proposals_workspace_id_id" ON "proposals"("workspace_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_proposals_workspace_group_version" ON "proposals"("workspace_id", "proposal_group_id", "version");

-- CreateIndex
CREATE INDEX "idx_proposal_items_workspace_proposal" ON "proposal_items"("workspace_id", "proposal_id");

-- CreateIndex
CREATE INDEX "idx_proposal_items_workspace_listing" ON "proposal_items"("workspace_id", "listing_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_proposal_items_workspace_id_id" ON "proposal_items"("workspace_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_proposal_items_workspace_proposal_id" ON "proposal_items"("workspace_id", "proposal_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_proposal_items_workspace_proposal_id_listing" ON "proposal_items"("workspace_id", "proposal_id", "id", "listing_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_proposal_items_workspace_proposal_listing" ON "proposal_items"("workspace_id", "proposal_id", "listing_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_proposal_items_workspace_recommendation" ON "proposal_items"("workspace_id", "recommendation_id");

-- CreateIndex
CREATE INDEX "idx_approvals_workspace_actor_decided" ON "approvals"("workspace_id", "actor_id", "decided_at" DESC);

-- CreateIndex
CREATE INDEX "idx_approvals_workspace_decided" ON "approvals"("workspace_id", "decided_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "uq_approvals_workspace_id_id" ON "approvals"("workspace_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_approvals_workspace_proposal" ON "approvals"("workspace_id", "proposal_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_approvals_workspace_id_proposal" ON "approvals"("workspace_id", "id", "proposal_id");

-- CreateIndex
CREATE INDEX "idx_approval_items_workspace_approval" ON "approval_items"("workspace_id", "approval_id");

-- CreateIndex
CREATE INDEX "idx_approval_items_workspace_listing" ON "approval_items"("workspace_id", "listing_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_approval_items_workspace_id_id" ON "approval_items"("workspace_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_approval_items_workspace_approval_item" ON "approval_items"("workspace_id", "approval_id", "proposal_item_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_approval_items_exact_scope" ON "approval_items"("workspace_id", "id", "approval_id", "proposal_id", "proposal_item_id", "listing_id");

-- CreateIndex
CREATE INDEX "idx_executions_workspace_status_created" ON "executions"("workspace_id", "status", "created_at");

-- CreateIndex
CREATE INDEX "idx_executions_workspace_listing_status" ON "executions"("workspace_id", "listing_id", "status");

-- CreateIndex
CREATE INDEX "idx_executions_workspace_execute_by" ON "executions"("workspace_id", "execute_by");

-- CreateIndex
CREATE INDEX "idx_executions_workspace_lease_until" ON "executions"("workspace_id", "lease_until");

-- CreateIndex
CREATE INDEX "idx_executions_workspace_proposal" ON "executions"("workspace_id", "proposal_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_executions_workspace_id_id" ON "executions"("workspace_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_executions_workspace_proposal_listing" ON "executions"("workspace_id", "proposal_id", "listing_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_executions_workspace_proposal_item" ON "executions"("workspace_id", "proposal_item_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_executions_workspace_approval_item" ON "executions"("workspace_id", "approval_item_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_executions_exact_approval_item" ON "executions"("workspace_id", "approval_item_id", "approval_id", "proposal_id", "proposal_item_id", "listing_id");

-- CreateIndex
CREATE INDEX "idx_execution_attempts_exec_num_desc" ON "execution_attempts"("workspace_id", "execution_id", "attempt_number" DESC);

-- CreateIndex
CREATE INDEX "idx_execution_attempts_provider_req" ON "execution_attempts"("workspace_id", "provider_request_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_execution_attempts_workspace_id_id" ON "execution_attempts"("workspace_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_execution_attempts_workspace_exec_num" ON "execution_attempts"("workspace_id", "execution_id", "attempt_number");

-- CreateIndex
CREATE UNIQUE INDEX "uq_execution_attempts_workspace_idempotency" ON "execution_attempts"("workspace_id", "idempotency_key");

-- CreateIndex
CREATE INDEX "idx_listing_reservations_workspace_listing" ON "listing_reservations"("workspace_id", "listing_id", "acquired_at" DESC);

-- CreateIndex
CREATE INDEX "idx_listing_reservations_workspace_execution" ON "listing_reservations"("workspace_id", "execution_id");

-- CreateIndex
CREATE INDEX "idx_listing_reservations_workspace_proposal" ON "listing_reservations"("workspace_id", "proposal_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_listing_reservations_workspace_id_id" ON "listing_reservations"("workspace_id", "id");

-- CreateIndex
CREATE INDEX "idx_outbox_workspace_execution" ON "outbox"("workspace_id", "execution_id");

-- CreateIndex
CREATE INDEX "idx_outbox_status_next_attempt" ON "outbox"("status", "next_attempt_at");

-- CreateIndex
CREATE UNIQUE INDEX "uq_outbox_workspace_event_id" ON "outbox"("workspace_id", "event_id");

-- CreateIndex
CREATE INDEX "idx_audit_logs_workspace_created_desc" ON "audit_logs"("workspace_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "idx_audit_logs_workspace_event_created" ON "audit_logs"("workspace_id", "event", "created_at" DESC);

-- CreateIndex
CREATE INDEX "idx_audit_logs_workspace_entity_created" ON "audit_logs"("workspace_id", "entity_type", "entity_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "idx_audit_logs_workspace_proposal_created" ON "audit_logs"("workspace_id", "proposal_id", "created_at");

-- CreateIndex
CREATE INDEX "idx_audit_logs_workspace_execution_created" ON "audit_logs"("workspace_id", "execution_id", "created_at");

-- CreateIndex
CREATE INDEX "idx_audit_logs_correlation_id" ON "audit_logs"("correlation_id");

-- CreateIndex
CREATE INDEX "idx_rate_limits_expires_at" ON "rate_limits"("expires_at");

-- CreateIndex
CREATE INDEX "idx_idempotency_records_expires_at" ON "idempotency_records"("expires_at");

-- CreateIndex
CREATE INDEX "idx_idempotency_records_audit" ON "idempotency_records"("workspace_id", "actor_id", "operation", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "uq_idempotency_records_scope_key" ON "idempotency_records"("workspace_id", "operation", "idempotency_key");

-- CreateIndex
CREATE INDEX "idx_gemini_budget_periods_month_status" ON "gemini_budget_periods"("billing_month", "status");

-- CreateIndex
CREATE UNIQUE INDEX "uq_gemini_budget_periods_project_month" ON "gemini_budget_periods"("billing_project", "billing_month");

-- CreateIndex
CREATE UNIQUE INDEX "uq_gemini_budget_ledger_idempotency" ON "gemini_budget_ledger"("idempotency_key");

-- CreateIndex
CREATE INDEX "idx_gemini_budget_ledger_period_created" ON "gemini_budget_ledger"("period_id", "created_at");

-- CreateIndex
CREATE INDEX "idx_gemini_budget_ledger_workspace_created" ON "gemini_budget_ledger"("workspace_id", "created_at" DESC);

-- CreateIndex
CREATE INDEX "idx_gemini_budget_ledger_agent_run" ON "gemini_budget_ledger"("agent_run_id");

-- CreateIndex
CREATE INDEX "idx_gemini_budget_ledger_project_month" ON "gemini_budget_ledger"("billing_project", "billing_month");

-- AddForeignKey
ALTER TABLE "marketplace_connections" ADD CONSTRAINT "marketplace_connections_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "products" ADD CONSTRAINT "products_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_costs" ADD CONSTRAINT "product_costs_workspace_id_product_id_fkey" FOREIGN KEY ("workspace_id", "product_id") REFERENCES "products"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "product_costs" ADD CONSTRAINT "product_costs_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "marketplace_listings" ADD CONSTRAINT "marketplace_listings_workspace_id_connection_id_fkey" FOREIGN KEY ("workspace_id", "connection_id") REFERENCES "marketplace_connections"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "marketplace_listings" ADD CONSTRAINT "marketplace_listings_workspace_id_product_id_fkey" FOREIGN KEY ("workspace_id", "product_id") REFERENCES "products"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "listing_sales_stats" ADD CONSTRAINT "listing_sales_stats_workspace_id_listing_id_fkey" FOREIGN KEY ("workspace_id", "listing_id") REFERENCES "marketplace_listings"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_runs" ADD CONSTRAINT "agent_runs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "agent_events" ADD CONSTRAINT "agent_events_workspace_id_run_id_fkey" FOREIGN KEY ("workspace_id", "run_id") REFERENCES "agent_runs"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "price_recommendations" ADD CONSTRAINT "price_recommendations_workspace_id_listing_id_fkey" FOREIGN KEY ("workspace_id", "listing_id") REFERENCES "marketplace_listings"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "price_recommendations" ADD CONSTRAINT "price_recommendations_workspace_id_product_id_fkey" FOREIGN KEY ("workspace_id", "product_id") REFERENCES "products"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "price_recommendations" ADD CONSTRAINT "price_recommendations_workspace_id_product_id_cost_version_fkey" FOREIGN KEY ("workspace_id", "product_id", "cost_version") REFERENCES "product_costs"("workspace_id", "product_id", "version") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "price_recommendations" ADD CONSTRAINT "price_recommendations_workspace_id_agent_run_id_fkey" FOREIGN KEY ("workspace_id", "agent_run_id") REFERENCES "agent_runs"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "proposals" ADD CONSTRAINT "proposals_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "proposals" ADD CONSTRAINT "proposals_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "proposals" ADD CONSTRAINT "proposals_workspace_id_agent_run_id_fkey" FOREIGN KEY ("workspace_id", "agent_run_id") REFERENCES "agent_runs"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "proposals" ADD CONSTRAINT "proposals_workspace_id_supersedes_id_fkey" FOREIGN KEY ("workspace_id", "supersedes_id") REFERENCES "proposals"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "proposal_items" ADD CONSTRAINT "proposal_items_workspace_id_proposal_id_fkey" FOREIGN KEY ("workspace_id", "proposal_id") REFERENCES "proposals"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "proposal_items" ADD CONSTRAINT "proposal_items_workspace_id_recommendation_id_fkey" FOREIGN KEY ("workspace_id", "recommendation_id") REFERENCES "price_recommendations"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "proposal_items" ADD CONSTRAINT "proposal_items_workspace_id_listing_id_fkey" FOREIGN KEY ("workspace_id", "listing_id") REFERENCES "marketplace_listings"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_workspace_id_proposal_id_fkey" FOREIGN KEY ("workspace_id", "proposal_id") REFERENCES "proposals"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "approvals" ADD CONSTRAINT "approvals_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "approval_items" ADD CONSTRAINT "approval_items_workspace_id_approval_id_proposal_id_fkey" FOREIGN KEY ("workspace_id", "approval_id", "proposal_id") REFERENCES "approvals"("workspace_id", "id", "proposal_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "approval_items" ADD CONSTRAINT "approval_items_workspace_id_proposal_id_proposal_item_id_l_fkey" FOREIGN KEY ("workspace_id", "proposal_id", "proposal_item_id", "listing_id") REFERENCES "proposal_items"("workspace_id", "proposal_id", "id", "listing_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "approval_items" ADD CONSTRAINT "approval_items_workspace_id_listing_id_fkey" FOREIGN KEY ("workspace_id", "listing_id") REFERENCES "marketplace_listings"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "executions" ADD CONSTRAINT "executions_workspace_id_proposal_id_fkey" FOREIGN KEY ("workspace_id", "proposal_id") REFERENCES "proposals"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "executions" ADD CONSTRAINT "executions_workspace_id_proposal_item_id_fkey" FOREIGN KEY ("workspace_id", "proposal_item_id") REFERENCES "proposal_items"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "executions" ADD CONSTRAINT "executions_workspace_id_approval_id_fkey" FOREIGN KEY ("workspace_id", "approval_id") REFERENCES "approvals"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "executions" ADD CONSTRAINT "executions_workspace_id_approval_item_id_approval_id_propo_fkey" FOREIGN KEY ("workspace_id", "approval_item_id", "approval_id", "proposal_id", "proposal_item_id", "listing_id") REFERENCES "approval_items"("workspace_id", "id", "approval_id", "proposal_id", "proposal_item_id", "listing_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "executions" ADD CONSTRAINT "executions_workspace_id_listing_id_fkey" FOREIGN KEY ("workspace_id", "listing_id") REFERENCES "marketplace_listings"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "execution_attempts" ADD CONSTRAINT "execution_attempts_workspace_id_execution_id_fkey" FOREIGN KEY ("workspace_id", "execution_id") REFERENCES "executions"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "listing_reservations" ADD CONSTRAINT "listing_reservations_workspace_id_listing_id_fkey" FOREIGN KEY ("workspace_id", "listing_id") REFERENCES "marketplace_listings"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "listing_reservations" ADD CONSTRAINT "listing_reservations_workspace_id_proposal_id_fkey" FOREIGN KEY ("workspace_id", "proposal_id") REFERENCES "proposals"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "listing_reservations" ADD CONSTRAINT "listing_reservations_workspace_id_proposal_item_id_fkey" FOREIGN KEY ("workspace_id", "proposal_item_id") REFERENCES "proposal_items"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "listing_reservations" ADD CONSTRAINT "listing_reservations_workspace_id_execution_id_fkey" FOREIGN KEY ("workspace_id", "execution_id") REFERENCES "executions"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "outbox" ADD CONSTRAINT "outbox_workspace_id_execution_id_fkey" FOREIGN KEY ("workspace_id", "execution_id") REFERENCES "executions"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_workspace_id_proposal_id_fkey" FOREIGN KEY ("workspace_id", "proposal_id") REFERENCES "proposals"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_workspace_id_execution_id_fkey" FOREIGN KEY ("workspace_id", "execution_id") REFERENCES "executions"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "idempotency_records" ADD CONSTRAINT "idempotency_records_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "idempotency_records" ADD CONSTRAINT "idempotency_records_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gemini_budget_ledger" ADD CONSTRAINT "gemini_budget_ledger_period_id_fkey" FOREIGN KEY ("period_id") REFERENCES "gemini_budget_periods"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gemini_budget_ledger" ADD CONSTRAINT "gemini_budget_ledger_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "gemini_budget_ledger" ADD CONSTRAINT "gemini_budget_ledger_workspace_id_agent_run_id_fkey" FOREIGN KEY ("workspace_id", "agent_run_id") REFERENCES "agent_runs"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
-- ============================================================================
-- PostgreSQL CHECK Constraints & Partial Unique Indexes
-- Aligned with DATABASE_SCHEMA.md, ADR-003, ADR-004, ADR-006, and DG-2.1..DG-2.4
-- ============================================================================

-- 1. marketplace_connections
CREATE UNIQUE INDEX "uq_marketplace_connections_external_shop"
    ON "marketplace_connections"("workspace_id", "provider", "external_shop_id")
    WHERE "external_shop_id" IS NOT NULL;

ALTER TABLE "marketplace_connections"
    ADD CONSTRAINT "chk_marketplace_connections_fee_rate_non_negative"
        CHECK ("fee_rate" IS NULL OR "fee_rate" >= 0),
    ADD CONSTRAINT "chk_marketplace_connections_simulator_fault_guard"
        CHECK ("is_simulator" = true OR ("simulator_fail_mode" IS NULL AND "simulator_fail_listing_id" IS NULL));

-- 2. products (ADR-003: no product_variants table in MVP Inti)
CREATE UNIQUE INDEX "uq_products_workspace_sku"
    ON "products"("workspace_id", "sku")
    WHERE "sku" IS NOT NULL;

ALTER TABLE "products"
    ADD CONSTRAINT "chk_products_version_positive" CHECK ("version" >= 1);

-- 3. product_costs (DG-2.1 canonical 6 components + completeness; null != 0)
ALTER TABLE "product_costs"
    ADD CONSTRAINT "chk_product_costs_version_positive" CHECK ("version" >= 1),
    ADD CONSTRAINT "chk_product_costs_non_negative_components" CHECK (
        ("cogs" IS NULL OR "cogs" >= 0)
        AND ("packaging" IS NULL OR "packaging" >= 0)
        AND ("seller_discount" IS NULL OR "seller_discount" >= 0)
        AND ("ads_per_unit" IS NULL OR "ads_per_unit" >= 0)
        AND ("returns_per_unit" IS NULL OR "returns_per_unit" >= 0)
        AND ("other_fixed_per_unit" IS NULL OR "other_fixed_per_unit" >= 0)
    ),
    ADD CONSTRAINT "chk_product_costs_complete_requires_positive_cogs" CHECK (
        "completeness" = 'INCOMPLETE'
        OR ("cogs" IS NOT NULL AND "cogs" > 0)
    );

-- 4. marketplace_listings (ADR-003 partial unique for non-variant listings)
CREATE UNIQUE INDEX "uq_marketplace_listings_external_no_variant"
    ON "marketplace_listings"("workspace_id", "connection_id", "external_listing_id")
    WHERE "external_variant_id" IS NULL;

ALTER TABLE "marketplace_listings"
    ADD CONSTRAINT "chk_marketplace_listings_version_positive" CHECK ("version" >= 1),
    ADD CONSTRAINT "chk_marketplace_listings_price_positive" CHECK ("price" IS NULL OR "price" > 0),
    ADD CONSTRAINT "chk_marketplace_listings_stock_non_negative" CHECK ("stock_snapshot" IS NULL OR "stock_snapshot" >= 0);

-- 5. listing_sales_stats
ALTER TABLE "listing_sales_stats"
    ADD CONSTRAINT "chk_listing_sales_stats_period_order" CHECK ("period_end" >= "period_start"),
    ADD CONSTRAINT "chk_listing_sales_stats_units_non_negative" CHECK ("units" >= 0);

-- 6. agent_runs & agent_events
ALTER TABLE "agent_runs"
    ADD CONSTRAINT "chk_agent_runs_tokens_non_negative" CHECK (
        ("input_tokens" IS NULL OR "input_tokens" >= 0)
        AND ("output_tokens" IS NULL OR "output_tokens" >= 0)
    ),
    ADD CONSTRAINT "chk_agent_runs_time_order" CHECK ("ended_at" IS NULL OR "ended_at" >= "started_at");

ALTER TABLE "agent_events"
    ADD CONSTRAINT "chk_agent_events_seq_positive" CHECK ("seq" >= 1);

-- 7. price_recommendations
ALTER TABLE "price_recommendations"
    ADD CONSTRAINT "chk_price_recommendations_positive_prices_and_cost" CHECK (
        "expected_price" > 0
        AND "target_price" > 0
        AND "unit_cost" > 0
        AND "fee_rate" >= 0
        AND "cost_version" >= 1
        AND "snapshot_version" >= 1
    ),
    ADD CONSTRAINT "chk_price_recommendations_single_mode_input" CHECK (
        ("mode" = 'TARGET_MARGIN' AND "target_margin_pct" IS NOT NULL AND "explicit_price" IS NULL AND "relative_price_pct" IS NULL)
        OR ("mode" = 'EXPLICIT_PRICE' AND "explicit_price" IS NOT NULL AND "explicit_price" > 0 AND "target_margin_pct" IS NULL AND "relative_price_pct" IS NULL)
        OR ("mode" = 'RELATIVE_PRICE' AND "relative_price_pct" IS NOT NULL AND "target_margin_pct" IS NULL AND "explicit_price" IS NULL)
    );

-- 8. proposals
CREATE UNIQUE INDEX "uq_proposals_pending_per_group"
    ON "proposals"("workspace_id", "proposal_group_id")
    WHERE "status" = 'PENDING';

ALTER TABLE "proposals"
    ADD CONSTRAINT "chk_proposals_version_and_epoch" CHECK ("version" >= 1 AND "reset_epoch" >= 0),
    ADD CONSTRAINT "chk_proposals_expiry_after_created" CHECK ("expires_at" > "created_at"),
    ADD CONSTRAINT "chk_proposals_source_allowlist" CHECK ("source" IN ('AGENT', 'FORM', 'FIXED_FLOW'));

-- 9. proposal_items (DG-2.4 UNIQUE (workspace_id, recommendation_id) already in base SQL; no active_reservation per DG-2.3)
ALTER TABLE "proposal_items"
    ADD CONSTRAINT "chk_proposal_items_positive_fields" CHECK (
        "expected_price" > 0
        AND "target_price" > 0
        AND "cost_version" >= 1
        AND "snapshot_version" >= 1
        AND "effective_fee_rate" >= 0
    );

-- 10. approvals
ALTER TABLE "approvals"
    ADD CONSTRAINT "chk_approvals_proposal_version_positive" CHECK ("proposal_version" >= 1);

-- 11. executions (no competing active partial unique per DG-2.3)
ALTER TABLE "executions"
    ADD CONSTRAINT "chk_executions_attempts_range" CHECK ("attempts" BETWEEN 0 AND 3),
    ADD CONSTRAINT "chk_executions_positive_prices_and_epoch" CHECK (
        "expected_price" > 0
        AND "target_price" > 0
        AND "reset_epoch" >= 0
    ),
    ADD CONSTRAINT "chk_executions_lease_pair" CHECK (("lease_token" IS NULL) = ("lease_until" IS NULL)),
    ADD CONSTRAINT "chk_executions_verify_by_requires_unknown_at" CHECK ("verify_by" IS NULL OR "unknown_at" IS NOT NULL),
    ADD CONSTRAINT "chk_executions_verified_requires_read_back" CHECK (
        "status" <> 'VERIFIED'
        OR ("read_back_price" IS NOT NULL AND "read_back_at" IS NOT NULL)
    ),
    ADD CONSTRAINT "chk_executions_unknown_requires_deadlines" CHECK (
        "status" <> 'UNKNOWN'
        OR ("unknown_at" IS NOT NULL AND "verify_by" IS NOT NULL)
    );

-- 12. execution_attempts (ADR-004)
ALTER TABLE "execution_attempts"
    ADD CONSTRAINT "chk_execution_attempts_number_range" CHECK ("attempt_number" BETWEEN 1 AND 3),
    ADD CONSTRAINT "chk_execution_attempts_positive_prices" CHECK (
        "expected_price" > 0
        AND "target_price" > 0
        AND ("observed_price_before" IS NULL OR "observed_price_before" > 0)
        AND ("observed_price_after" IS NULL OR "observed_price_after" > 0)
    );

-- 13. listing_reservations (DG-2.3 SINGLE AUTHORITATIVE ACTIVE RESERVATION)
CREATE UNIQUE INDEX "uq_listing_reservations_active"
    ON "listing_reservations"("workspace_id", "listing_id")
    WHERE "released_at" IS NULL;

ALTER TABLE "listing_reservations"
    ADD CONSTRAINT "chk_listing_reservations_reset_epoch_non_negative" CHECK ("reset_epoch" >= 0),
    ADD CONSTRAINT "chk_listing_reservations_holder_consistency" CHECK (
        ("holder_type" = 'PROPOSAL' AND "proposal_id" IS NOT NULL AND "proposal_item_id" IS NOT NULL)
        OR ("holder_type" = 'EXECUTION' AND "execution_id" IS NOT NULL)
    ),
    ADD CONSTRAINT "chk_listing_reservations_release_pair" CHECK (
        ("released_at" IS NULL AND "release_reason" IS NULL)
        OR ("released_at" IS NOT NULL AND "release_reason" IS NOT NULL)
    );

-- 14. outbox (DG-2.2 single canonical table with UNIQUE (workspace_id, event_id))
CREATE INDEX "idx_outbox_pending_due"
    ON "outbox"("next_attempt_at", "created_at")
    WHERE "status" = 'PENDING';

ALTER TABLE "outbox"
    ADD CONSTRAINT "chk_outbox_attempts_non_negative" CHECK ("attempts" >= 0),
    ADD CONSTRAINT "chk_outbox_published_requires_timestamp" CHECK ("status" <> 'PUBLISHED' OR "published_at" IS NOT NULL),
    ADD CONSTRAINT "chk_outbox_claim_requires_timestamp" CHECK ("claim_token" IS NULL OR "claimed_at" IS NOT NULL);

-- 15. audit_logs (DG-2.4 actor_id nullable FK -> users(id) ON DELETE RESTRICT)
ALTER TABLE "audit_logs"
    ADD CONSTRAINT "chk_audit_logs_user_actor_requires_id" CHECK (
        "actor_type" <> 'USER' OR "actor_id" IS NOT NULL
    ),
    ADD CONSTRAINT "chk_audit_logs_reset_epoch_non_negative" CHECK ("reset_epoch" IS NULL OR "reset_epoch" >= 0);

-- 16. rate_limits (DG-2.2 generic rate limiter alongside login_rate_limits)
ALTER TABLE "rate_limits"
    ADD CONSTRAINT "chk_rate_limits_count_non_negative" CHECK ("count" >= 0),
    ADD CONSTRAINT "chk_rate_limits_window_order" CHECK ("expires_at" > "window_start");

-- 17. idempotency_records
CREATE UNIQUE INDEX "uq_idempotency_records_global_key"
    ON "idempotency_records"("operation", "idempotency_key")
    WHERE "workspace_id" IS NULL;

ALTER TABLE "idempotency_records"
    ADD CONSTRAINT "chk_idempotency_records_expiry_order" CHECK ("expires_at" > "created_at"),
    ADD CONSTRAINT "chk_idempotency_records_status_allowlist" CHECK ("status" IN ('IN_PROGRESS', 'COMPLETED', 'FAILED'));

-- 18. gemini_budget_periods & gemini_budget_ledger
ALTER TABLE "gemini_budget_periods"
    ADD CONSTRAINT "chk_gemini_budget_periods_non_negative" CHECK (
        "budget_limit_microusd" >= 0
        AND "reserved_microusd" >= 0
        AND "actual_microusd" >= 0
    ),
    ADD CONSTRAINT "chk_gemini_budget_periods_first_day" CHECK (EXTRACT(DAY FROM "billing_month") = 1);

ALTER TABLE "gemini_budget_ledger"
    ADD CONSTRAINT "chk_gemini_budget_ledger_non_negative" CHECK (
        "reserved_microusd" >= 0
        AND "actual_microusd" >= 0
        AND ("input_tokens" IS NULL OR "input_tokens" >= 0)
        AND ("output_tokens" IS NULL OR "output_tokens" >= 0)
    );
