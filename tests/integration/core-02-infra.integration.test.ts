import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createPrismaClient } from "@carilaba/db";
import { describe, expect, it } from "vitest";

const rootDir = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const RUN_INFRA_TESTS = process.env.RUN_INFRA_INTEGRATION_TESTS === "true";
const REDIS_URL = process.env.REDIS_URL ?? "redis://127.0.0.1:6379";
const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL ?? "";

function sendRedisCommand(redisUrl: string, args: readonly string[]): Promise<string> {
  const parsed = new URL(redisUrl);
  const host = parsed.hostname || "127.0.0.1";
  const port = parsed.port ? Number(parsed.port) : 6379;

  const payload =
    `*${args.length}\r\n` +
    args.map((arg) => `$${Buffer.byteLength(arg, "utf8")}\r\n${arg}\r\n`).join("");

  return new Promise((resolvePromise, rejectPromise) => {
    const socket = createConnection({ host, port });
    let buffer = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.destroy();
        rejectPromise(new Error(`Redis command timed out: ${args[0] ?? "UNKNOWN"}`));
      }
    }, 3_000);

    const finish = (value: string) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        socket.end();
        resolvePromise(value);
      }
    };

    const fail = (error: Error) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        rejectPromise(error);
      }
    };

    socket.on("connect", () => {
      socket.write(payload);
    });

    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      if (buffer.endsWith("\r\n")) {
        finish(buffer);
      }
    });

    socket.on("error", (err) => {
      fail(err);
    });
  });
}

describe("CORE-02 Local Infrastructure Contract (Static Verification)", () => {
  it("configures PostgreSQL 16 and Redis 7 with AOF, noeviction, loopback binding, healthchecks, and named volumes", () => {
    const composePath = resolve(rootDir, "infra/docker/docker-compose.yml");
    const composeContent = readFileSync(composePath, "utf8");

    expect(composeContent).toContain("image: postgres:16-alpine");
    expect(composeContent).toContain("container_name: carilaba-postgres");
    expect(composeContent).toContain("127.0.0.1:${POSTGRES_PORT:-5432}:5432");
    expect(composeContent).toContain("carilaba_postgres_data:/var/lib/postgresql/data");
    expect(composeContent).toContain("./init:/docker-entrypoint-initdb.d:ro");
    expect(composeContent).toContain("pg_isready");

    expect(composeContent).toContain("image: redis:7-alpine");
    expect(composeContent).toContain("container_name: carilaba-redis");
    expect(composeContent).toContain("--appendonly");
    expect(composeContent).toContain("--maxmemory-policy");
    expect(composeContent).toContain("noeviction");
    expect(composeContent).toContain("127.0.0.1:${REDIS_PORT:-6379}:6379");
    expect(composeContent).toContain("carilaba_redis_data:/data");
    expect(composeContent).toContain("redis-cli");
    expect(composeContent).toContain("carilaba_local");
  });

  it("provides idempotent SQL initialization for isolated carilaba_test database", () => {
    const initSqlPath = resolve(rootDir, "infra/docker/init/01-create-test-db.sql");
    const sqlContent = readFileSync(initSqlPath, "utf8");

    expect(sqlContent).toContain("CREATE DATABASE carilaba_test");
    expect(sqlContent).toContain("WHERE NOT EXISTS");
    expect(sqlContent).not.toMatch(/DROP\s+DATABASE/i);
  });

  it("maintains clean .env.example placeholders with separated dev and test database URLs", () => {
    const envExamplePath = resolve(rootDir, ".env.example");
    const envContent = readFileSync(envExamplePath, "utf8");

    expect(envContent).toContain(
      'DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:5432/carilaba?schema=public"',
    );
    expect(envContent).toContain(
      'DIRECT_URL="postgresql://postgres:postgres@127.0.0.1:5432/carilaba?schema=public"',
    );
    expect(envContent).toContain(
      'TEST_DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:5432/carilaba_test?schema=public"',
    );
    expect(envContent).toContain('REDIS_URL="redis://127.0.0.1:6379"');
    expect(envContent).toContain('MODEL_ID="gemini-3.1-flash-lite"');
    expect(envContent).toContain('SIMULATOR_HOST="127.0.0.1"');
    expect(envContent).toContain('SIMULATOR_PORT="4010"');
    expect(envContent).toContain('SIMULATOR_A_BASE_URL="http://127.0.0.1:4010/internal/sim/sim-a"');
    expect(envContent).toContain('SIMULATOR_B_BASE_URL="http://127.0.0.1:4010/internal/sim/sim-b"');
    expect(envContent).toContain(
      'SIMULATOR_DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:5432/carilaba_simulator?schema=public"',
    );
    expect(envContent).toContain(
      'SIMULATOR_TEST_DATABASE_URL="postgresql://postgres:postgres@127.0.0.1:5432/carilaba_simulator_test?schema=public"',
    );
    expect(envContent).toContain('REAL_WRITE_ENABLED="false"');
    expect(envContent).not.toContain("OPEN-DEPLOYMENT");
  });
});

const describeLiveInfra = RUN_INFRA_TESTS ? describe : describe.skip;

describeLiveInfra("CORE-02 Live Docker Stack Verification (PostgreSQL 16 + Redis 7)", () => {
  it("verifies Redis 7 responds to PING with appendonly=yes, maxmemory-policy=noeviction, and read/write isolation", async () => {
    const pong = await sendRedisCommand(REDIS_URL, ["PING"]);
    expect(pong).toBe("+PONG\r\n");

    const appendOnly = await sendRedisCommand(REDIS_URL, ["CONFIG", "GET", "appendonly"]);
    expect(appendOnly).toContain("appendonly");
    expect(appendOnly).toContain("yes");

    const evictionPolicy = await sendRedisCommand(REDIS_URL, ["CONFIG", "GET", "maxmemory-policy"]);
    expect(evictionPolicy).toContain("maxmemory-policy");
    expect(evictionPolicy).toContain("noeviction");

    const smokeKey = `carilaba:infra:smoke:${randomUUID()}`;
    const setResult = await sendRedisCommand(REDIS_URL, ["SET", smokeKey, "ok", "EX", "30"]);
    expect(setResult).toBe("+OK\r\n");

    const getResult = await sendRedisCommand(REDIS_URL, ["GET", smokeKey]);
    expect(getResult).toContain("ok");

    const delResult = await sendRedisCommand(REDIS_URL, ["DEL", smokeKey]);
    expect(delResult).toBe(":1\r\n");
  });

  it("verifies isolated carilaba_test database is reachable on PostgreSQL 16", async () => {
    expect(TEST_DATABASE_URL).toContain("carilaba_test");
    const prisma = createPrismaClient(TEST_DATABASE_URL);
    try {
      const rows = await prisma.$queryRaw<Array<{ db_name: string; pg_version: string }>>`
        SELECT current_database() AS db_name, version() AS pg_version
      `;
      expect(rows[0]?.db_name).toBe("carilaba_test");
      expect(rows[0]?.pg_version).toContain("PostgreSQL 16");
    } finally {
      await prisma.$disconnect();
    }
  });
});
