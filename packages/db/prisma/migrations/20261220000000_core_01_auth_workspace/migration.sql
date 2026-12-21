-- CORE-01 Minimal Auth, Session, Workspace & Persistent Login Rate Limit Migration
-- Aligned with ADR-002, ADR-006, and DATABASE_SCHEMA.md (§4, §5, §6.1-6.3)

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- Enums
CREATE TYPE "user_account_status" AS ENUM ('ACTIVE', 'DISABLED');
CREATE TYPE "workspace_reset_state" AS ENUM ('ACTIVE', 'RESETTING', 'RESET_FAILED');
CREATE TYPE "workspace_member_role" AS ENUM ('OWNER');

-- Table: users (global identity)
CREATE TABLE "users" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "email" VARCHAR(320) NOT NULL,
    "email_normalized" VARCHAR(320) NOT NULL,
    "password_hash" TEXT,
    "identity_provider" VARCHAR(80),
    "identity_subject" VARCHAR(255),
    "status" "user_account_status" NOT NULL DEFAULT 'ACTIVE',
    "email_verified_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "chk_users_auth_mechanism" CHECK (
        "password_hash" IS NOT NULL
        OR ("identity_provider" IS NOT NULL AND "identity_subject" IS NOT NULL)
    )
);

CREATE UNIQUE INDEX "users_email_normalized_key" ON "users"("email_normalized");
CREATE UNIQUE INDEX "uq_users_external_identity"
    ON "users"("identity_provider", "identity_subject")
    WHERE "identity_provider" IS NOT NULL AND "identity_subject" IS NOT NULL;

-- Table: workspaces (tenant boundary)
CREATE TABLE "workspaces" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "name" VARCHAR(160) NOT NULL,
    "is_demo" BOOLEAN NOT NULL DEFAULT false,
    "demo_session_id" UUID,
    "reset_epoch" BIGINT NOT NULL DEFAULT 0,
    "reset_state" "workspace_reset_state" NOT NULL DEFAULT 'ACTIVE',
    "reset_id" UUID,
    "reset_started_at" TIMESTAMPTZ(6),
    "reset_completed_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "workspaces_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "chk_workspaces_reset_epoch_non_negative" CHECK ("reset_epoch" >= 0),
    CONSTRAINT "chk_workspaces_resetting_metadata" CHECK (
        "reset_state" <> 'RESETTING'
        OR ("reset_id" IS NOT NULL AND "reset_started_at" IS NOT NULL)
    )
);

CREATE INDEX "idx_workspaces_demo_reset_state" ON "workspaces"("is_demo", "reset_state");
CREATE INDEX "idx_workspaces_demo_session_id" ON "workspaces"("demo_session_id");

-- Table: workspace_members (composite PK, tenant-scoped membership)
CREATE TABLE "workspace_members" (
    "workspace_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "role" "workspace_member_role" NOT NULL DEFAULT 'OWNER',
    "gemini_consent_at" TIMESTAMPTZ(6),
    "gemini_consent_revoked_at" TIMESTAMPTZ(6),
    "gemini_consent_policy_version" VARCHAR(40),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "workspace_members_pkey" PRIMARY KEY ("workspace_id", "user_id"),
    CONSTRAINT "chk_workspace_members_consent_order" CHECK (
        "gemini_consent_revoked_at" IS NULL
        OR "gemini_consent_at" IS NULL
        OR "gemini_consent_revoked_at" >= "gemini_consent_at"
    ),
    CONSTRAINT "workspace_members_workspace_id_fkey"
        FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id")
        ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "workspace_members_user_id_fkey"
        FOREIGN KEY ("user_id") REFERENCES "users"("id")
        ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "idx_workspace_members_user_id" ON "workspace_members"("user_id");

-- Table: sessions (server-side opaque sessions; only SHA-256 hashes stored)
CREATE TABLE "sessions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "token_hash" VARCHAR(128) NOT NULL,
    "csrf_token_hash" VARCHAR(128) NOT NULL,
    "idle_expires_at" TIMESTAMPTZ(6) NOT NULL,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "revoked_at" TIMESTAMPTZ(6),
    "last_seen_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "sessions_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "chk_sessions_idle_le_absolute" CHECK ("idle_expires_at" <= "expires_at"),
    CONSTRAINT "sessions_workspace_id_user_id_fkey"
        FOREIGN KEY ("workspace_id", "user_id")
        REFERENCES "workspace_members"("workspace_id", "user_id")
        ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "sessions_token_hash_key" ON "sessions"("token_hash");
CREATE UNIQUE INDEX "uq_sessions_workspace_id_id" ON "sessions"("workspace_id", "id");
CREATE INDEX "idx_sessions_workspace_user" ON "sessions"("workspace_id", "user_id");
CREATE INDEX "idx_sessions_expires_at" ON "sessions"("expires_at");

-- Table: login_rate_limits (persistent PostgreSQL brute-force protection; hashed key only)
CREATE TABLE "login_rate_limits" (
    "rate_key" VARCHAR(128) NOT NULL,
    "failed_count" INTEGER NOT NULL DEFAULT 0,
    "window_started_at" TIMESTAMPTZ(6) NOT NULL,
    "locked_until" TIMESTAMPTZ(6),
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "login_rate_limits_pkey" PRIMARY KEY ("rate_key"),
    CONSTRAINT "chk_login_rate_limits_failed_non_negative" CHECK ("failed_count" >= 0)
);

CREATE INDEX "idx_login_rate_limits_locked_until" ON "login_rate_limits"("locked_until");
