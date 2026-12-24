import { Prisma } from "@prisma/client";
import { AppError, type WorkspaceResetState } from "@carilaba/domain";

import type { PrismaClientOrTransaction } from "../unit-of-work";

interface RawWorkspaceFenceRow {
  readonly id: string;
  readonly reset_state: string;
  readonly reset_epoch: bigint | string;
}

export interface LiveWorkspaceFenceSnapshot {
  readonly resetState: WorkspaceResetState;
  readonly resetEpoch: bigint;
}

/**
 * Canonical workspace mutation fence (`ADR-014`, CORE-14).
 *
 * Acquires `FOR SHARE` on `workspaces` FIRST inside any business mutation transaction,
 * blocking concurrent `DemoReset` (`FOR UPDATE`) without serializing normal workspace writes.
 * Rejects `RESETTING` (`409 RESET_BUSY`), `RESET_FAILED` (`503 RESET_FAILED`), and stale
 * `expectedResetEpoch` (`409 RESET_EPOCH_MISMATCH`) fail-closed.
 */
export async function lockAndVerifyActiveWorkspaceForMutation(
  client: PrismaClientOrTransaction,
  workspaceId: string,
  expectedResetEpoch?: bigint,
): Promise<LiveWorkspaceFenceSnapshot> {
  const rows = await client.$queryRaw<RawWorkspaceFenceRow[]>(Prisma.sql`
    SELECT id, reset_state::text AS reset_state, reset_epoch
    FROM workspaces
    WHERE id = ${workspaceId}::uuid
    FOR SHARE
  `);

  const ws = rows[0];
  if (!ws) {
    throw new AppError({
      code: "NOT_FOUND",
      message: "Workspace tidak ditemukan.",
    });
  }

  if (ws.reset_state === "RESET_FAILED") {
    throw new AppError({
      code: "RESET_FAILED",
      message:
        "Workspace berada dalam status RESET_FAILED. Selesaikan pemulihan reset terlebih dahulu.",
    });
  }

  if (ws.reset_state !== "ACTIVE") {
    throw new AppError({
      code: "RESET_BUSY",
      message: "Workspace sedang dalam proses reset. Mutasi bisnis sementara diblokir.",
    });
  }

  const liveEpoch = BigInt(ws.reset_epoch);
  if (expectedResetEpoch !== undefined && liveEpoch !== expectedResetEpoch) {
    throw new AppError({
      code: "RESET_EPOCH_MISMATCH",
      message: "Sesi data workspace telah diperbarui oleh reset. Muat ulang data terbaru.",
    });
  }

  return {
    resetState: "ACTIVE",
    resetEpoch: liveEpoch,
  };
}
