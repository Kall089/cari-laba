import { z } from "zod";

import type { ActorContext, WorkspaceResetState, WorkspaceRole } from "./actor-context";
import { isGeminiConsentActive } from "./actor-context";

/**
 * Strict login request schema (API_CONTRACTS.md §4.4, ADR-002).
 * Unknown properties (including tampered workspaceId/userId/ownerId/role)
 * are rejected via .strict().
 */
export const loginRequestSchema = z
  .object({
    email: z
      .string({ error: "Email wajib diisi." })
      .trim()
      .min(3, "Format email tidak valid.")
      .max(320, "Format email tidak valid.")
      .email("Format email tidak valid."),
    password: z
      .string({ error: "Password wajib diisi." })
      .min(1, "Password wajib diisi.")
      .max(256, "Password melebihi panjang maksimum."),
  })
  .strict();

export type LoginRequest = z.infer<typeof loginRequestSchema>;

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export interface MeResponseDto {
  readonly user: {
    readonly id: string;
    readonly email: string;
  };
  readonly workspace: {
    readonly id: string;
    readonly name: string;
    readonly isDemo: boolean;
    readonly resetEpoch: number;
    readonly resetState: WorkspaceResetState;
  };
  readonly membership: {
    readonly role: WorkspaceRole;
    readonly geminiConsent: {
      readonly granted: boolean;
      readonly grantedAt: string | null;
      readonly revokedAt: string | null;
      readonly policyVersion: string | null;
    };
  };
  readonly csrf: {
    readonly token: string;
  };
}

export function toMeResponseDto(actor: ActorContext, csrfToken: string): MeResponseDto {
  return {
    user: {
      id: actor.userId,
      email: actor.userEmail,
    },
    workspace: {
      id: actor.workspaceId,
      name: actor.workspaceName,
      isDemo: actor.isDemoWorkspace,
      resetEpoch: Number(actor.resetEpoch),
      resetState: actor.resetState,
    },
    membership: {
      role: actor.role,
      geminiConsent: {
        granted: isGeminiConsentActive(actor),
        grantedAt: actor.geminiConsentAt ? actor.geminiConsentAt.toISOString() : null,
        revokedAt: actor.geminiConsentRevokedAt ? actor.geminiConsentRevokedAt.toISOString() : null,
        policyVersion: actor.geminiConsentPolicyVersion,
      },
    },
    csrf: {
      token: csrfToken,
    },
  };
}
