import { AppError } from "@carilaba/domain";
import { assertRealMarketplaceWriteDisabled } from "@carilaba/integrations";

import { parseAllowedOrigins } from "../security/origin-csrf";

const PLACEHOLDER_SECRET = "replace-with-32-byte-random-hex";
const DEV_FALLBACK_SECRET = "carilaba-local-dev-only-session-secret-not-for-production";
const DEV_FALLBACK_ORIGIN = "http://localhost:3000";

export interface AuthRuntimeConfig {
  readonly sessionSecret: string;
  readonly allowedOrigins: readonly string[];
  readonly secureCookie: boolean;
  readonly trustProxy: boolean;
  readonly trustedProxyHops: number;
  readonly trustVercelEdgeHeader: boolean;
}

function isLocalhostOrigin(origin: string): boolean {
  try {
    const hostname = new URL(origin).hostname.toLowerCase();
    return (
      hostname === "localhost" ||
      hostname === "127.0.0.1" ||
      hostname === "::1" ||
      hostname === "[::1]" ||
      hostname === "0.0.0.0" ||
      hostname.endsWith(".localhost")
    );
  } catch {
    return false;
  }
}

function parseTrustedProxyHops(raw: string | undefined): number {
  if (!raw || raw.trim().length === 0) {
    return 1;
  }
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 5) {
    throw new AppError({
      code: "INTERNAL_ERROR",
      message: "Konfigurasi proxy keamanan tidak valid.",
    });
  }
  return parsed;
}

/**
 * Resolves auth runtime configuration with strict fail-closed semantics outside local development/test.
 *
 * Local fallbacks (DEV_FALLBACK_SECRET & http://localhost:3000) are ONLY permitted when
 * NODE_ENV is explicitly "development" or "test". All deployed environments (production,
 * staging, preview, or unset/unknown NODE_ENV) fail closed on missing/invalid SESSION_SECRET
 * or APP_ORIGIN (SECURITY_PRIVACY.md §16 SEC-DEPLOY-02, ADR-001, ADR-002).
 */
export function resolveAuthRuntimeConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): AuthRuntimeConfig {
  assertRealMarketplaceWriteDisabled(env);

  const nodeEnv = env.NODE_ENV?.trim();
  const isLocalDevOrTest = nodeEnv === "development" || nodeEnv === "test";

  const rawSecret = env.SESSION_SECRET?.trim();
  let sessionSecret: string;
  if (rawSecret && rawSecret.length >= 32 && rawSecret !== PLACEHOLDER_SECRET) {
    sessionSecret = rawSecret;
  } else if (isLocalDevOrTest) {
    sessionSecret = DEV_FALLBACK_SECRET;
  } else {
    throw new AppError({
      code: "INTERNAL_ERROR",
      message: "Konfigurasi keamanan sesi belum valid.",
    });
  }

  const rawAppOrigin = env.APP_ORIGIN?.trim();
  let resolvedAppOrigin: string;
  if (rawAppOrigin && rawAppOrigin.length > 0) {
    let parsed: URL;
    try {
      parsed = new URL(rawAppOrigin);
    } catch {
      throw new AppError({
        code: "INTERNAL_ERROR",
        message: "Konfigurasi APP_ORIGIN tidak valid.",
      });
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new AppError({
        code: "INTERNAL_ERROR",
        message: "Konfigurasi APP_ORIGIN tidak valid.",
      });
    }

    if (!isLocalDevOrTest && (parsed.protocol !== "https:" || isLocalhostOrigin(parsed.origin))) {
      throw new AppError({
        code: "INTERNAL_ERROR",
        message: "APP_ORIGIN wajib menggunakan HTTPS non-localhost di luar development/test.",
      });
    }

    resolvedAppOrigin = parsed.origin;
  } else if (isLocalDevOrTest) {
    resolvedAppOrigin = DEV_FALLBACK_ORIGIN;
  } else {
    throw new AppError({
      code: "INTERNAL_ERROR",
      message: "Konfigurasi APP_ORIGIN wajib diatur di luar development/test.",
    });
  }

  const allowedOrigins = parseAllowedOrigins(resolvedAppOrigin, env.ALLOWED_ORIGINS);
  if (allowedOrigins.length === 0) {
    throw new AppError({
      code: "INTERNAL_ERROR",
      message: "Daftar Origin yang diizinkan tidak boleh kosong.",
    });
  }

  if (!isLocalDevOrTest) {
    for (const origin of allowedOrigins) {
      if (!origin.startsWith("https://") || isLocalhostOrigin(origin)) {
        throw new AppError({
          code: "INTERNAL_ERROR",
          message:
            "ALLOWED_ORIGINS wajib menggunakan HTTPS non-localhost di luar development/test.",
        });
      }
    }
  }

  const secureCookie = !isLocalDevOrTest || resolvedAppOrigin.startsWith("https://");
  const trustProxy = env.TRUST_PROXY === "true";
  const trustedProxyHops = parseTrustedProxyHops(env.TRUSTED_PROXY_HOPS);
  const trustVercelEdgeHeader = env.VERCEL === "1" || env.TRUST_VERCEL_EDGE_HEADER === "true";

  return {
    sessionSecret,
    allowedOrigins,
    secureCookie,
    trustProxy,
    trustedProxyHops,
    trustVercelEdgeHeader,
  };
}
