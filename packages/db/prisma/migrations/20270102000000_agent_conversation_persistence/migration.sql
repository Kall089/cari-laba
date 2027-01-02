-- CreateTable: Persistent multi-turn Agent Conversations fenced by (workspace_id, user_id, reset_epoch)
CREATE TABLE "agent_conversations" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "workspace_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "reset_epoch" BIGINT NOT NULL DEFAULT 0,
    "title" VARCHAR(160) NOT NULL,
    "last_preview" VARCHAR(240),
    "last_mode" "agent_mode" NOT NULL DEFAULT 'AGENT',
    "turn_count" INTEGER NOT NULL DEFAULT 0,
    "compacted_summary" JSONB NOT NULL DEFAULT '{}',
    "last_activity_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "agent_conversations_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "chk_agent_conversations_turn_count_non_negative" CHECK ("turn_count" >= 0),
    CONSTRAINT "chk_agent_conversations_reset_epoch_non_negative" CHECK ("reset_epoch" >= 0)
);

-- AlterTable: Optional conversation_id grouping on agent_runs (backward compatible with historical rows)
ALTER TABLE "agent_runs"
    ADD COLUMN "conversation_id" UUID;

-- CreateIndex
CREATE UNIQUE INDEX "uq_agent_conversations_workspace_id_id"
    ON "agent_conversations"("workspace_id", "id");

CREATE INDEX "idx_agent_conversations_ws_user_epoch_activity"
    ON "agent_conversations"("workspace_id", "user_id", "reset_epoch", "last_activity_at" DESC);

CREATE INDEX "idx_agent_runs_workspace_conversation_created"
    ON "agent_runs"("workspace_id", "conversation_id", "created_at" ASC);

-- AddForeignKey
ALTER TABLE "agent_conversations"
    ADD CONSTRAINT "agent_conversations_workspace_id_fkey"
    FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "agent_conversations"
    ADD CONSTRAINT "agent_conversations_user_id_fkey"
    FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "agent_runs"
    ADD CONSTRAINT "agent_runs_workspace_id_conversation_id_fkey"
    FOREIGN KEY ("workspace_id", "conversation_id") REFERENCES "agent_conversations"("workspace_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
