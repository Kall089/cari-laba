import { z } from "zod";

import {
  auditActorTypeSchema,
  executionStatusSchema,
  type AuditActorType,
  type ExecutionStatus,
} from "../enums/domain-enums";
import { AppError } from "../errors/app-error";
import { positiveIdrStringSchema } from "../money/money-idr";

/**
 * CORE-12 Sanitized Multi-Epoch Activity & Audit Trail Contracts (`ADR-013`, `FR-CORE-018`).
 *
 * Strictly pure domain layer: zero Prisma, Next.js, BullMQ, ioredis, or HTTP imports.
 * Guarantees:
 * - Page limit bounded to 1..50 (default 50).
 * - Cursor bound to `workspaceId` + active filter fingerprint + `(createdAt, id)`.
 * - Zero raw `payload_redacted`, zero credentials/secrets, zero user emails exposed in DTO.
 */

export const DEFAULT_ACTIVITY_PAGE_LIMIT = 50;
export const MAX_ACTIVITY_PAGE_LIMIT = 50;

const nonNegativeEpochStringSchema = z
  .string()
  .trim()
  .regex(/^(0|[1-9][0-9]{0,18})$/, "resetEpoch harus berupa integer non-negatif.");

export const ACTIVITY_CATEGORIES = ["AGENT", "DECISION", "EXECUTION", "CATALOG", "SYSTEM"] as const;
export type ActivityCategory = (typeof ACTIVITY_CATEGORIES)[number];
export const activityCategorySchema = z.enum(ACTIVITY_CATEGORIES);

export const listActivityQuerySchema = z
  .object({
    cursor: z.string().trim().min(1).max(512).optional(),
    limit: z.coerce.number().int().min(1).max(MAX_ACTIVITY_PAGE_LIMIT).optional(),
    category: activityCategorySchema.optional(),
    entityType: z.string().trim().min(1).max(64).optional(),
    entityId: z.string().uuid().optional(),
    proposalId: z.string().uuid().optional(),
    executionId: z.string().uuid().optional(),
    agentRunId: z.string().uuid().optional(),
    resetEpoch: nonNegativeEpochStringSchema.optional(),
  })
  .strict();

export type ListActivityQueryInput = z.infer<typeof listActivityQuerySchema>;

export interface ActivityQueryFilters {
  readonly category?: ActivityCategory | null;
  readonly entityType: string | null;
  readonly entityId: string | null;
  readonly proposalId: string | null;
  readonly executionId: string | null;
  readonly agentRunId: string | null;
  readonly resetEpoch: bigint | null;
}

export const activityActorDtoSchema = z
  .object({
    actorType: auditActorTypeSchema,
    actorId: z.string().uuid().nullable(),
    label: z.string().min(1).max(80),
  })
  .strict();

export type ActivityActorDto = z.infer<typeof activityActorDtoSchema>;

export const activityEntityDtoSchema = z
  .object({
    entityType: z.string().min(1).max(64),
    entityId: z.string().min(1).max(128).nullable(),
  })
  .strict();

export type ActivityEntityDto = z.infer<typeof activityEntityDtoSchema>;

export const activityLinksDtoSchema = z
  .object({
    agentRunId: z.string().uuid().nullable(),
    proposalId: z.string().uuid().nullable(),
    proposalVersion: z.number().int().min(1).nullable(),
    approvalId: z.string().uuid().nullable(),
    executionId: z.string().uuid().nullable(),
    listingId: z.string().uuid().nullable(),
  })
  .strict();

export type ActivityLinksDto = z.infer<typeof activityLinksDtoSchema>;

export const activityEvidenceDtoSchema = z
  .object({
    expectedPrice: positiveIdrStringSchema.nullable(),
    targetPrice: positiveIdrStringSchema.nullable(),
    observedPrice: positiveIdrStringSchema.nullable(),
    readBackAt: z.string().datetime({ offset: true }).nullable(),
    providerRequestId: z.string().min(1).max(160).nullable(),
    executionStatus: executionStatusSchema.nullable(),
    attempts: z.number().int().min(0).nullable(),
    errorCode: z.string().min(1).max(80).nullable(),
  })
  .strict();

export type ActivityEvidenceDto = z.infer<typeof activityEvidenceDtoSchema>;

export const activityItemDtoSchema = z
  .object({
    id: z.string().uuid(),
    createdAt: z.string().datetime({ offset: true }),
    resetEpoch: z.number().int().min(0),
    correlationId: z.string().uuid().nullable(),
    eventType: z.string().min(1).max(80),
    summary: z.string().min(1).max(240),
    actor: activityActorDtoSchema,
    entity: activityEntityDtoSchema,
    links: activityLinksDtoSchema,
    evidence: activityEvidenceDtoSchema,
  })
  .strict();

export type ActivityItemDto = z.infer<typeof activityItemDtoSchema>;

export const listActivityResponseDtoSchema = z
  .object({
    items: z.array(activityItemDtoSchema),
    nextCursor: z.string().min(1).nullable(),
    asOf: z.string().datetime({ offset: true }),
  })
  .strict();

export type ListActivityResponseDto = z.infer<typeof listActivityResponseDtoSchema>;

// ============================================================================
// Pure Base64URL Opaque Keyset Pagination Cursor (Workspace + Filter Bound)
// ============================================================================

const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

function encodeAsciiBase64Url(input: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code > 127) {
      throw new AppError({
        code: "INTERNAL_ERROR",
        message: "Payload cursor aktivitas harus berupa karakter ASCII.",
      });
    }
    bytes.push(code);
  }

  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];

    out += BASE64URL_ALPHABET[b0 >> 2]!;
    out += BASE64URL_ALPHABET[((b0 & 0x03) << 4) | ((b1 ?? 0) >> 4)]!;
    if (b1 !== undefined) {
      out += BASE64URL_ALPHABET[((b1 & 0x0f) << 2) | ((b2 ?? 0) >> 6)]!;
    }
    if (b2 !== undefined) {
      out += BASE64URL_ALPHABET[b2 & 0x3f]!;
    }
  }
  return out;
}

function decodeAsciiBase64Url(encoded: string): string | null {
  if (!/^[A-Za-z0-9_-]+$/.test(encoded) || encoded.length % 4 === 1) {
    return null;
  }

  const lookup = new Map<string, number>();
  for (let i = 0; i < BASE64URL_ALPHABET.length; i += 1) {
    lookup.set(BASE64URL_ALPHABET[i]!, i);
  }

  const bytes: number[] = [];
  for (let i = 0; i < encoded.length; i += 4) {
    const c0 = lookup.get(encoded[i]!);
    const c1 = lookup.get(encoded[i + 1]!);
    const c2 = i + 2 < encoded.length ? lookup.get(encoded[i + 2]!) : undefined;
    const c3 = i + 3 < encoded.length ? lookup.get(encoded[i + 3]!) : undefined;

    if (c0 === undefined || c1 === undefined) {
      return null;
    }
    bytes.push((c0 << 2) | (c1 >> 4));
    if (c2 !== undefined) {
      bytes.push(((c1 & 0x0f) << 4) | (c2 >> 2));
      if (c3 !== undefined) {
        bytes.push(((c2 & 0x03) << 6) | c3);
      }
    }
  }

  let result = "";
  for (const byte of bytes) {
    result += String.fromCharCode(byte);
  }
  return result;
}

export function computeActivityFilterFingerprint(filters: ActivityQueryFilters): string {
  return [
    filters.entityType ?? "",
    filters.entityId ?? "",
    filters.proposalId ?? "",
    filters.executionId ?? "",
    filters.agentRunId ?? "",
    filters.resetEpoch !== null ? filters.resetEpoch.toString() : "",
    ...(filters.category ? [`cat:${filters.category}`] : []),
  ].join("|");
}

const activityCursorPayloadSchema = z
  .object({
    v: z.literal(1),
    w: z.string().uuid(),
    f: z.string().max(320),
    t: z.string().datetime({ offset: true }),
    i: z.string().uuid(),
  })
  .strict();

export interface ActivityCursorData {
  readonly workspaceId: string;
  readonly filterFingerprint: string;
  readonly createdAt: Date;
  readonly id: string;
}

export function encodeActivityCursor(data: ActivityCursorData): string {
  const payload = JSON.stringify({
    v: 1,
    w: data.workspaceId,
    f: data.filterFingerprint,
    t: data.createdAt.toISOString(),
    i: data.id,
  });
  return encodeAsciiBase64Url(payload);
}

export function decodeActivityCursor(
  rawCursor: string,
  expectedWorkspaceId: string,
  expectedFilterFingerprint: string,
): ActivityCursorData {
  const decoded = decodeAsciiBase64Url(rawCursor);
  if (!decoded) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Cursor paginasi aktivitas tidak valid.",
      details: [{ field: "cursor", issue: "invalid_cursor" }],
    });
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(decoded);
  } catch {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Cursor paginasi aktivitas tidak valid.",
      details: [{ field: "cursor", issue: "invalid_cursor_json" }],
    });
  }

  const parsed = activityCursorPayloadSchema.safeParse(parsedJson);
  if (
    !parsed.success ||
    parsed.data.w !== expectedWorkspaceId ||
    parsed.data.f !== expectedFilterFingerprint
  ) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Cursor paginasi aktivitas tidak cocok dengan workspace atau filter aktif.",
      details: [{ field: "cursor", issue: "cursor_scope_mismatch" }],
    });
  }

  const createdAt = new Date(parsed.data.t);
  if (Number.isNaN(createdAt.getTime())) {
    throw new AppError({
      code: "VALIDATION_ERROR",
      message: "Timestamp cursor aktivitas tidak valid.",
      details: [{ field: "cursor", issue: "invalid_cursor_timestamp" }],
    });
  }

  return {
    workspaceId: parsed.data.w,
    filterFingerprint: parsed.data.f,
    createdAt,
    id: parsed.data.i,
  };
}

// ============================================================================
// Deterministic Sanitized Actor Labels & Bahasa Indonesia Summaries
// ============================================================================

export function formatSanitizedActorLabel(actorType: AuditActorType): string {
  switch (actorType) {
    case "USER":
      return "Pemilik Usaha";
    case "WORKER":
      return "Worker Eksekusi";
    case "SYSTEM":
    default:
      return "Sistem";
  }
}

export interface ActivitySummaryFormatInput {
  readonly eventType: string;
  readonly entityType: string;
  readonly proposalVersion: number | null;
  readonly executionStatus: ExecutionStatus | null;
  readonly attempts: number | null;
  readonly errorCode: string | null;
}

const EVENT_SUMMARY_MAP: Readonly<Record<string, string>> = {
  AUTH_LOGIN_SUCCEEDED: "Pemilik usaha berhasil masuk ke sesi workspace.",
  AUTH_LOGOUT: "Sesi pemilik usaha diakhiri.",
  CATALOG_SYNCED: "Sinkronisasi katalog marketplace selesai dijalankan.",
  CONNECTION_CATALOG_SYNCED: "Sinkronisasi katalog marketplace selesai dijalankan.",
  CONNECTION_FAULT_MODE_UPDATED: "Mode simulasi gangguan koneksi diperbarui pada workspace demo.",
  PRODUCT_COST_UPDATED: "Konfigurasi biaya produk diperbarui ke versi baru.",
  PRICE_RECOMMENDATIONS_GENERATED: "Rekomendasi harga deterministik selesai dihitung.",
  GEMINI_CONSENT_GRANTED: "Persetujuan penggunaan AI Agent (Gemini) diaktifkan oleh pemilik.",
  GEMINI_CONSENT_REVOKED: "Persetujuan penggunaan AI Agent (Gemini) dicabut oleh pemilik.",
  AGENT_RUN_STARTED: "Sesi AI Agent dimulai.",
  AGENT_RUN_WAITING_CLARIFICATION: "AI Agent meminta klarifikasi sebelum melanjutkan.",
  AGENT_RUN_COMPLETED: "Sesi AI Agent selesai dijalankan.",
  AGENT_RUN_FAILED: "Sesi AI Agent berhenti karena kendala validasi atau layanan.",
  PROPOSAL_CREATED: "Usulan perubahan harga baru dibuat dan menunggu persetujuan pemilik.",
  PROPOSAL_REVISED: "Usulan perubahan harga direvisi ke versi baru (atomik).",
  PROPOSAL_REJECTED: "Usulan perubahan harga ditolak oleh pemilik usaha.",
  PROPOSAL_EXPIRED: "Usulan perubahan harga kedaluwarsa sebelum disetujui.",
  PROPOSAL_SUPERSEDED: "Usulan perubahan harga digantikan oleh versi baru.",
  PROPOSAL_APPROVED: "Usulan perubahan harga disetujui pemilik dan masuk antrean eksekusi.",
  EXECUTION_RETRY_QUEUED: "Percobaan ulang manual eksekusi harga dimasukkan ke antrean.",
  EXECUTION_RETRY_EXPIRED: "Masa percobaan ulang eksekusi habis melewati batas executeBy.",
  EXECUTION_ABANDONED: "Retry eksekusi harga dinonaktifkan oleh pemilik tanpa menulis ke toko.",
  EXECUTION_RETRY_ABANDONED:
    "Retry eksekusi harga dinonaktifkan oleh pemilik tanpa menulis ke toko.",
  EXECUTION_VERIFIED: "Perubahan harga terverifikasi melalui read-back harga aktual toko.",
  EXECUTION_RECONCILED_VERIFIED:
    "Eksekusi ambigu berhasil direkonsiliasi dan terbukti sesuai target melalui read-back.",
  EXECUTION_FAILED: "Eksekusi perubahan harga gagal secara terkonfirmasi sebelum efek terjadi.",
  EXECUTION_RECONCILED_FAILED:
    "Eksekusi ambigu direkonsiliasi sebagai gagal terkonfirmasi setelah efek berhenti.",
  EXECUTION_STALE: "Eksekusi dibatalkan karena harga aktual toko berubah sebelum penulisan.",
  EXECUTION_RECONCILED_STALE:
    "Eksekusi ambigu direkonsiliasi sebagai stale karena harga toko berubah.",
  EXECUTION_EXPIRED: "Eksekusi kedaluwarsa melewati batas executeBy tanpa penulisan ke toko.",
  EXECUTION_UNKNOWN:
    "Hasil penulisan harga ambigu; menunggu verifikasi read-back terbatas tanpa blind retry.",
  EXECUTION_LEASE_EXPIRED_UNKNOWN:
    "Lease worker habis sebelum konfirmasi hasil; menunggu rekonsiliasi read-back.",
  EXECUTION_UNVERIFIED_QUARANTINED:
    "Batas verifikasi read-back terlewati; listing dikarantina (UNVERIFIED) untuk rekonsiliasi manual.",
  DEMO_RESET_STARTED: "Reset data demo dimulai dan mutasi epoch lama dikunci.",
  DEMO_RESET_RESUMED: "Pemulihan reset data demo dilanjutkan menggunakan resetId yang sama.",
  DEMO_RESET_FAILED: "Reset data demo gagal atau melewati batas waktu; workspace tetap terkunci.",
  DEMO_RESET_COMPLETED: "Reset data demo selesai dan snapshot workspace disinkronkan.",
};

/**
 * Produces a deterministic, strictly sanitized Bahasa Indonesia summary string.
 * Never interpolates untrusted user payloads, secrets, tokens, or emails.
 */
export function formatSanitizedActivitySummary(input: ActivitySummaryFormatInput): string {
  const base = EVENT_SUMMARY_MAP[input.eventType];
  if (base) {
    if (input.proposalVersion !== null && input.eventType.startsWith("PROPOSAL_")) {
      return `${base} (v${input.proposalVersion})`;
    }
    if (input.attempts !== null && input.eventType.startsWith("EXECUTION_")) {
      return `${base} (attempt #${input.attempts})`;
    }
    return base;
  }

  const safeEvent = input.eventType.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 64) || "SYSTEM_EVENT";
  const safeEntity = input.entityType.replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 48) || "Entity";
  return `Aktivitas ${safeEvent} pada ${safeEntity}.`;
}

// ============================================================================
// Persistence Port (`ActivityReadPersistencePort`)
// ============================================================================

export interface ActivityReadRow {
  readonly id: string;
  readonly createdAt: Date;
  readonly resetEpoch: bigint;
  readonly correlationId: string | null;
  readonly eventType: string;
  readonly actorType: AuditActorType;
  readonly actorId: string | null;
  readonly entityType: string;
  readonly entityId: string | null;
  readonly links: {
    readonly agentRunId: string | null;
    readonly proposalId: string | null;
    readonly proposalVersion: number | null;
    readonly approvalId: string | null;
    readonly executionId: string | null;
    readonly listingId: string | null;
  };
  readonly evidence: {
    readonly expectedPrice: string | null;
    readonly targetPrice: string | null;
    readonly observedPrice: string | null;
    readonly readBackAt: Date | null;
    readonly providerRequestId: string | null;
    readonly executionStatus: ExecutionStatus | null;
    readonly attempts: number | null;
    readonly errorCode: string | null;
  };
}

export interface ActivityReadPersistencePort {
  listActivity(params: {
    readonly workspaceId: string;
    readonly filters: ActivityQueryFilters;
    readonly cursor: ActivityCursorData | null;
    readonly limit: number;
  }): Promise<{
    readonly rows: readonly ActivityReadRow[];
    readonly hasMore: boolean;
  }>;
}
