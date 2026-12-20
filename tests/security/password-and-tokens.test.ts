import { randomBytes, scryptSync } from "node:crypto";

import { describe, expect, it } from "vitest";

import { serializeSecurityLog } from "@/lib/security/logger";
import {
  DEFAULT_SCRYPT_N,
  DEFAULT_SCRYPT_P,
  DEFAULT_SCRYPT_R,
  DUMMY_SCRYPT_HASH,
  hashPassword,
  verifyPassword,
} from "@/lib/security/password";
import {
  deriveCsrfToken,
  generateOpaqueToken,
  hashToken,
  timingSafeEqualStrings,
} from "@/lib/security/tokens";

describe("CORE-01 cryptographic primitives and log redaction", () => {
  it("hashes and verifies passwords with OWASP salted crypto.scrypt (N=16384, r=8, p=5) and remains backwards-compatible with p=1 hashes", async () => {
    const password = "StrongDemoPassword!2026";
    const hash1 = await hashPassword(password);
    const hash2 = await hashPassword(password);

    expect(DEFAULT_SCRYPT_N).toBe(16384);
    expect(DEFAULT_SCRYPT_R).toBe(8);
    expect(DEFAULT_SCRYPT_P).toBe(5);
    expect(hash1).toMatch(/^scrypt\$16384\$8\$5\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
    expect(DUMMY_SCRYPT_HASH).toMatch(/^scrypt\$16384\$8\$5\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
    expect(hash1).not.toBe(hash2);
    expect(hash1).not.toContain(password);

    expect(await verifyPassword(password, hash1)).toBe(true);
    expect(await verifyPassword(password, hash2)).toBe(true);
    expect(await verifyPassword("WrongPassword!2026", hash1)).toBe(false);
    expect(await verifyPassword(password, DUMMY_SCRYPT_HASH)).toBe(false);

    // Backwards compatibility: existing scrypt$16384$8$1 accounts must still verify cleanly.
    const legacySalt = randomBytes(16);
    const legacyDerived = scryptSync(password, legacySalt, 64, { N: 16384, r: 8, p: 1 });
    const legacyHash = `scrypt$16384$8$1$${legacySalt.toString("hex")}$${legacyDerived.toString("hex")}`;
    expect(await verifyPassword(password, legacyHash)).toBe(true);
    expect(await verifyPassword("WrongPassword!2026", legacyHash)).toBe(false);
  });

  it("rejects malformed scrypt hashes, odd-length hex, and out-of-bounds parameters without throwing", async () => {
    const validSalt32 = "00112233445566778899aabbccddeeff";
    const validHash128 = "a".repeat(128);

    const invalidStoredHashes = [
      "malformed-hash",
      `scrypt$1024$8$5$${validSalt32}$${validHash128}`, // N below minimum 16384
      `scrypt$12000$8$5$${validSalt32}$${validHash128}`, // N not power of two
      `scrypt$262144$8$5$${validSalt32}$${validHash128}`, // N above max 131072 (DoS guard)
      `scrypt$16384$0$5$${validSalt32}$${validHash128}`, // r below min
      `scrypt$16384$17$5$${validSalt32}$${validHash128}`, // r above max
      `scrypt$16384$8$0$${validSalt32}$${validHash128}`, // p below min
      `scrypt$16384$8$17$${validSalt32}$${validHash128}`, // p above max
      `scrypt$0x4000$8$5$${validSalt32}$${validHash128}`, // non-canonical numeric literal
      `scrypt$16384$8$5$${validSalt32}a$${validHash128}`, // odd-length salt hex
      `scrypt$16384$8$5$${validSalt32}$${validHash128}a`, // odd-length hash hex
      `scrypt$16384$8$5$0011223344556677$${validHash128}`, // salt < 16 bytes
      `scrypt$16384$8$5$${"aa".repeat(33)}$${validHash128}`, // salt > 32 bytes
      `scrypt$16384$8$5$${validSalt32}$${"bb".repeat(16)}`, // hash < 32 bytes
      `scrypt$16384$8$5$${validSalt32}$${"bb".repeat(65)}`, // hash > 64 bytes
    ];

    for (const candidate of invalidStoredHashes) {
      expect(await verifyPassword("AnyPass!2026", candidate)).toBe(false);
    }
  });

  it("generates unique opaque tokens, deterministic SHA-256 hashes, and session-bound CSRF tokens", () => {
    const tokenA = generateOpaqueToken();
    const tokenB = generateOpaqueToken();
    expect(tokenA).not.toBe(tokenB);
    expect(tokenA.length).toBeGreaterThanOrEqual(40);

    const hashA = hashToken(tokenA);
    expect(hashA).toMatch(/^[0-9a-f]{64}$/);
    expect(hashA).not.toContain(tokenA);
    expect(timingSafeEqualStrings(hashA, hashToken(tokenA))).toBe(true);
    expect(timingSafeEqualStrings(hashA, hashToken(tokenB))).toBe(false);

    const csrfA1 = deriveCsrfToken(hashA, "test-secret-with-at-least-32-characters");
    const csrfA2 = deriveCsrfToken(hashA, "test-secret-with-at-least-32-characters");
    const csrfB = deriveCsrfToken(hashToken(tokenB), "test-secret-with-at-least-32-characters");
    expect(csrfA1).toBe(csrfA2);
    expect(csrfA1).not.toBe(csrfB);
  });

  it("redacts passwords, tokens, cookies, emails, secrets, Bearer headers, and connection URIs from structured security logs", () => {
    const serialized = serializeSecurityLog({
      event: "auth_debug_check",
      requestId: "req-12345678",
      metadata: {
        password: "SuperSecretPassword",
        sessionToken: "raw-session-token-value",
        csrfToken: "raw-csrf-value",
        cookie: "carilaba_session=raw-cookie",
        authorization: "Bearer secret-token",
        userEmail: "owner-a@demo.carilaba.local",
        upstreamNote:
          "Failed with Bearer leaked-bearer-123 on postgresql://postgres:secretpass@localhost:5432/carilaba and scrypt$16384$8$5$00112233$aabbccdd",
        safeField: "visible-value",
      },
    });

    expect(serialized).not.toContain("SuperSecretPassword");
    expect(serialized).not.toContain("raw-session-token-value");
    expect(serialized).not.toContain("raw-csrf-value");
    expect(serialized).not.toContain("raw-cookie");
    expect(serialized).not.toContain("secret-token");
    expect(serialized).not.toContain("owner-a@demo.carilaba.local");
    expect(serialized).not.toContain("leaked-bearer-123");
    expect(serialized).not.toContain("secretpass");
    expect(serialized).not.toContain("00112233");
    expect(serialized).toContain("visible-value");
    expect(serialized).toContain("[REDACTED]");
    expect(serialized).toContain("Bearer [REDACTED]");
    expect(serialized).toContain("postgresql://[REDACTED]");
    expect(serialized).toContain("[REDACTED_HASH]");
  });
});
