import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";

const SCRYPT_PREFIX = "scrypt";
// OWASP Password Storage Cheat Sheet (16 MiB RAM profile: N=2^14, r=8, p=5).
// Fits within Node.js default 32 MiB maxmem and Vercel serverless memory constraints.
export const DEFAULT_SCRYPT_N = 16384;
export const DEFAULT_SCRYPT_R = 8;
export const DEFAULT_SCRYPT_P = 5;
const SCRYPT_KEYLEN = 64;
const SALT_BYTES = 16;

const MIN_SCRYPT_N = 16384;
const MAX_SCRYPT_N = 131072;
const MIN_SCRYPT_R = 1;
const MAX_SCRYPT_R = 16;
const MIN_SCRYPT_P = 1;
const MAX_SCRYPT_P = 16;
const MIN_SALT_BYTES = 16;
const MAX_SALT_BYTES = 32;
const MIN_HASH_BYTES = 32;
const MAX_HASH_BYTES = 64;
const MAX_ALLOWED_SCRYPT_MEM_BYTES = 64 * 1024 * 1024;
const MAX_NODE_SCRYPT_MAXMEM = 128 * 1024 * 1024;
const MIN_NODE_SCRYPT_MAXMEM = 32 * 1024 * 1024;
const HEX_PATTERN = /^[0-9a-f]+$/i;

function isPowerOfTwo(value: number): boolean {
  return value > 0 && (value & (value - 1)) === 0;
}

function parseStrictPositiveInt(raw: string): number | null {
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || String(parsed) !== raw) {
    return null;
  }
  return parsed;
}

function scryptAsync(
  password: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCallback(password, salt, keylen, options, (error, derivedKey) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(derivedKey);
    });
  });
}

/**
 * Hashes a password with Node.js crypto.scrypt (ADR-002, OWASP 16 MiB profile).
 * Format: scrypt$<N>$<r>$<p>$<saltHex>$<hashHex>
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const derived = await scryptAsync(password, salt, SCRYPT_KEYLEN, {
    N: DEFAULT_SCRYPT_N,
    r: DEFAULT_SCRYPT_R,
    p: DEFAULT_SCRYPT_P,
    maxmem: MIN_NODE_SCRYPT_MAXMEM,
  });

  return [
    SCRYPT_PREFIX,
    String(DEFAULT_SCRYPT_N),
    String(DEFAULT_SCRYPT_R),
    String(DEFAULT_SCRYPT_P),
    salt.toString("hex"),
    derived.toString("hex"),
  ].join("$");
}

/**
 * Verifies a plaintext password against a stored scrypt hash using constant-time comparison.
 * Enforces strict parameter/encoding bounds while remaining backwards-compatible with
 * existing scrypt$16384$8$1 hashes.
 */
export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  const parts = storedHash.split("$");
  if (parts.length !== 6) {
    return false;
  }

  const [prefix, nRaw, rRaw, pRaw, saltHex, hashHex] = parts;
  if (prefix !== SCRYPT_PREFIX) {
    return false;
  }

  const N = parseStrictPositiveInt(nRaw);
  const r = parseStrictPositiveInt(rRaw);
  const p = parseStrictPositiveInt(pRaw);
  if (
    N === null ||
    r === null ||
    p === null ||
    !isPowerOfTwo(N) ||
    N < MIN_SCRYPT_N ||
    N > MAX_SCRYPT_N ||
    r < MIN_SCRYPT_R ||
    r > MAX_SCRYPT_R ||
    p < MIN_SCRYPT_P ||
    p > MAX_SCRYPT_P
  ) {
    return false;
  }

  const estimatedMemBytes = 128 * N * r;
  if (estimatedMemBytes > MAX_ALLOWED_SCRYPT_MEM_BYTES) {
    return false;
  }

  if (
    saltHex.length % 2 !== 0 ||
    hashHex.length % 2 !== 0 ||
    !HEX_PATTERN.test(saltHex) ||
    !HEX_PATTERN.test(hashHex)
  ) {
    return false;
  }

  const salt = Buffer.from(saltHex, "hex");
  const expected = Buffer.from(hashHex, "hex");
  if (
    salt.length < MIN_SALT_BYTES ||
    salt.length > MAX_SALT_BYTES ||
    expected.length < MIN_HASH_BYTES ||
    expected.length > MAX_HASH_BYTES
  ) {
    return false;
  }

  const maxmem = Math.min(
    MAX_NODE_SCRYPT_MAXMEM,
    Math.max(MIN_NODE_SCRYPT_MAXMEM, estimatedMemBytes * 2),
  );

  try {
    const actual = await scryptAsync(password, salt, expected.length, { N, r, p, maxmem });
    if (actual.length !== expected.length) {
      return false;
    }
    return timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/**
 * Pre-computed dummy scrypt hash matching DEFAULT_SCRYPT_N/R/P (N=16384, r=8, p=5),
 * equalizing response timing on unknown emails to mitigate email enumeration (SECURITY_PRIVACY.md §4.1).
 */
export const DUMMY_SCRYPT_HASH =
  "scrypt$16384$8$5$00112233445566778899aabbccddeeff$0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
