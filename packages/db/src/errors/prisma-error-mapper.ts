import { Prisma } from "@prisma/client";
import { AppError, isAppError } from "@carilaba/domain";

function extractConstraintTarget(meta: Record<string, unknown> | undefined): string {
  if (!meta) {
    return "";
  }
  const target = meta.target;
  if (Array.isArray(target)) {
    return target.map(String).join(",");
  }
  if (typeof target === "string") {
    return target;
  }
  const constraint = meta.constraint;
  if (typeof constraint === "string") {
    return constraint;
  }
  return "";
}

/**
 * Translates raw Prisma/PostgreSQL persistence failures into safe canonical domain AppErrors.
 * Never exposes SQL text, table names, constraint names, or credentials in public messages.
 */
export function mapPrismaErrorToAppError(error: unknown): AppError {
  if (isAppError(error)) {
    return error;
  }

  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    const modelName =
      typeof error.meta?.modelName === "string" ? error.meta.modelName.toLowerCase() : "";
    const target = extractConstraintTarget(error.meta).toLowerCase();
    const rawMessage = error.message.toLowerCase();

    if (error.code === "P2002") {
      if (
        modelName === "listingreservation" ||
        target.includes("listing_reservations") ||
        rawMessage.includes("uq_listing_reservations_active")
      ) {
        return new AppError({
          code: "LISTING_BUSY",
          message: "Listing sedang diproses atau direservasi oleh tindakan aktif lain.",
          cause: error,
        });
      }

      if (
        modelName === "demoreset" ||
        target.includes("demo_resets") ||
        rawMessage.includes("uq_demo_resets_active_workspace")
      ) {
        return new AppError({
          code: "RESET_BUSY",
          message: "Workspace sedang dalam proses reset lain yang aktif.",
          cause: error,
        });
      }

      if (
        modelName === "idempotencyrecord" ||
        target.includes("idempotency_records") ||
        rawMessage.includes("uq_idempotency_records")
      ) {
        return new AppError({
          code: "IDEMPOTENCY_CONFLICT",
          message: "Permintaan dengan kunci idempotensi tersebut sudah tercatat.",
          cause: error,
        });
      }

      return new AppError({
        code: "VERSION_CONFLICT",
        message: "Data sudah ada atau telah diperbarui oleh permintaan lain.",
        cause: error,
      });
    }

    if (error.code === "P2003" || error.code === "P2025") {
      return new AppError({
        code: "NOT_FOUND",
        message: "Data yang diminta tidak ditemukan pada workspace ini.",
        cause: error,
      });
    }

    if (error.code === "P2024" || error.code === "P2028") {
      return new AppError({
        code: "INTERNAL_ERROR",
        message: "Layanan data sedang sibuk. Silakan coba beberapa saat lagi.",
        cause: error,
      });
    }
  }

  if (
    error instanceof Prisma.PrismaClientValidationError ||
    error instanceof Prisma.PrismaClientUnknownRequestError ||
    error instanceof Prisma.PrismaClientRustPanicError ||
    error instanceof Prisma.PrismaClientInitializationError
  ) {
    return new AppError({
      code: "INTERNAL_ERROR",
      message: "Terjadi kesalahan akses layanan data.",
      cause: error,
    });
  }

  return new AppError({
    code: "INTERNAL_ERROR",
    message: "Terjadi kesalahan internal pada server.",
    cause: error,
  });
}
