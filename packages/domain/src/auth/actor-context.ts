import { AppError } from "../errors/app-error";

export type WorkspaceRole = "OWNER";

export type WorkspaceResetState = "ACTIVE" | "RESETTING" | "RESET_FAILED";

export type UserAccountStatus = "ACTIVE" | "DISABLED";

/**
 * Trusted server-side actor identity resolved strictly from the database-backed
 * session, user, workspace, and membership records (ADR-002 & SECURITY_PRIVACY.md §5.1).
 * Never constructed from client body/query/headers or model arguments.
 */
export interface ActorContext {
  readonly userId: string;
  readonly userEmail: string;
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly isDemoWorkspace: boolean;
  readonly resetEpoch: bigint;
  readonly resetState: WorkspaceResetState;
  readonly sessionId: string;
  readonly role: WorkspaceRole;
  readonly geminiConsentAt: Date | null;
  readonly geminiConsentRevokedAt: Date | null;
  readonly geminiConsentPolicyVersion: string | null;
}

/**
 * Enforces cross-tenant anti-enumeration (ADR-002): foreign-workspace resources
 * always produce 404 NOT_FOUND rather than confirming existence.
 */
export function assertWorkspaceOwnership(
  actor: ActorContext,
  resourceWorkspaceId: string | null | undefined,
): void {
  if (!resourceWorkspaceId || resourceWorkspaceId !== actor.workspaceId) {
    throw new AppError({
      code: "NOT_FOUND",
      message: "Resource tidak ditemukan.",
    });
  }
}

export function assertOwnerRole(actor: ActorContext): void {
  if (actor.role !== "OWNER") {
    throw new AppError({
      code: "FORBIDDEN",
      message: "Akses ditolak untuk peran saat ini.",
    });
  }
}

export function assertWorkspaceActiveForMutation(actor: ActorContext): void {
  if (actor.resetState === "RESETTING") {
    throw new AppError({
      code: "RESET_BUSY",
      message: "Workspace sedang dalam proses reset. Coba lagi setelah reset selesai.",
    });
  }

  if (actor.resetState === "RESET_FAILED") {
    throw new AppError({
      code: "RESET_FAILED",
      message: "Workspace diblokir karena reset sebelumnya belum selesai.",
    });
  }
}

export function isGeminiConsentActive(actor: ActorContext): boolean {
  if (!actor.geminiConsentAt) {
    return false;
  }

  if (
    actor.geminiConsentRevokedAt &&
    actor.geminiConsentRevokedAt.getTime() >= actor.geminiConsentAt.getTime()
  ) {
    return false;
  }

  return true;
}
