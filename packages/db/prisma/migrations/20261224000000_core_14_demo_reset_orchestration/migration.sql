-- CreateEnum
CREATE TYPE "demo_reset_status" AS ENUM ('RESETTING', 'COMPLETED', 'RESET_FAILED');

-- CreateEnum
CREATE TYPE "demo_reset_provider_state" AS ENUM ('PENDING', 'ACKED', 'VERIFIED', 'SKIPPED', 'FAILED');

-- CreateTable
CREATE TABLE "demo_resets" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID NOT NULL,
    "reset_id" UUID NOT NULL,
    "requested_by" UUID,
    "correlation_id" UUID NOT NULL,
    "previous_epoch" BIGINT NOT NULL,
    "target_epoch" BIGINT NOT NULL,
    "status" "demo_reset_status" NOT NULL DEFAULT 'RESETTING',
    "application_state" VARCHAR(24) NOT NULL DEFAULT 'COMPLETED',
    "simulator_a_state" "demo_reset_provider_state" NOT NULL DEFAULT 'PENDING',
    "simulator_b_state" "demo_reset_provider_state" NOT NULL DEFAULT 'PENDING',
    "simulator_a_ack" JSONB,
    "simulator_b_ack" JSONB,
    "verification_summary" JSONB,
    "lease_token" UUID,
    "lease_until" TIMESTAMPTZ(6),
    "deadline_at" TIMESTAMPTZ(6) NOT NULL,
    "error_code" VARCHAR(80),
    "error_message_safe" TEXT,
    "started_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completed_at" TIMESTAMPTZ(6),
    "failed_at" TIMESTAMPTZ(6),
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "demo_resets_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "uq_demo_resets_workspace_id_id" ON "demo_resets"("workspace_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_demo_resets_workspace_reset_id" ON "demo_resets"("workspace_id", "reset_id");

-- CreateIndex
CREATE UNIQUE INDEX "uq_demo_resets_active_workspace"
    ON "demo_resets"("workspace_id")
    WHERE "status" = 'RESETTING';

-- CreateIndex
CREATE INDEX "idx_demo_resets_workspace_started" ON "demo_resets"("workspace_id", "started_at" DESC);

-- CreateIndex
CREATE INDEX "idx_demo_resets_status_deadline" ON "demo_resets"("status", "deadline_at");

-- CreateIndex
CREATE INDEX "idx_demo_resets_status_lease" ON "demo_resets"("status", "lease_until");

-- AddForeignKey
ALTER TABLE "demo_resets" ADD CONSTRAINT "demo_resets_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "demo_resets" ADD CONSTRAINT "demo_resets_requested_by_fkey" FOREIGN KEY ("requested_by") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- CheckConstraints on demo_resets
ALTER TABLE "demo_resets"
    ADD CONSTRAINT "chk_demo_resets_epoch_progression" CHECK ("previous_epoch" >= 0 AND "target_epoch" > "previous_epoch"),
    ADD CONSTRAINT "chk_demo_resets_lease_pair" CHECK (("lease_token" IS NULL) = ("lease_until" IS NULL)),
    ADD CONSTRAINT "chk_demo_resets_deadline_after_started" CHECK ("deadline_at" > "started_at"),
    ADD CONSTRAINT "chk_demo_resets_completed_timestamp" CHECK ("status" <> 'COMPLETED' OR "completed_at" IS NOT NULL),
    ADD CONSTRAINT "chk_demo_resets_failed_timestamp" CHECK ("status" <> 'RESET_FAILED' OR "failed_at" IS NOT NULL);

-- Extend outbox minimally to support shared BullMQ publisher without duplicating queues
ALTER TABLE "outbox" ALTER COLUMN "execution_id" DROP NOT NULL;

ALTER TABLE "outbox" ADD COLUMN "demo_reset_id" UUID;

CREATE INDEX "idx_outbox_workspace_demo_reset" ON "outbox"("workspace_id", "demo_reset_id");

ALTER TABLE "outbox"
    ADD CONSTRAINT "outbox_workspace_id_demo_reset_id_fkey"
    FOREIGN KEY ("workspace_id", "demo_reset_id")
    REFERENCES "demo_resets"("workspace_id", "id")
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "outbox"
    ADD CONSTRAINT "chk_outbox_single_target" CHECK (
        ("execution_id" IS NOT NULL AND "demo_reset_id" IS NULL)
        OR ("execution_id" IS NULL AND "demo_reset_id" IS NOT NULL)
    );
