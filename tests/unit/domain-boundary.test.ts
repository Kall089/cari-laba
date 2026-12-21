import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const rootDir = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const domainSrcDir = resolve(rootDir, "packages/domain/src");
const agentSrcDir = resolve(rootDir, "packages/agent/src");

const FORBIDDEN_IMPORT_PATTERNS: readonly RegExp[] = [
  /from\s+["']@prisma\//,
  /from\s+["']prisma["']/,
  /from\s+["']next(?:\/|["'])/,
  /from\s+["']react(?:\/|["'])/,
  /from\s+["']ioredis["']/,
  /from\s+["']bullmq["']/,
  /from\s+["']@google\/genai["']/,
  /from\s+["']@carilaba\/(db|integrations|agent)["']/,
  /from\s+["']node:(fs|http|https|net|child_process)["']/,
];

const AGENT_FORBIDDEN_PATTERNS: readonly RegExp[] = [...FORBIDDEN_IMPORT_PATTERNS, /\bfetch\s*\(/];

function collectProductionSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry);
    const stats = statSync(fullPath);
    if (stats.isDirectory()) {
      files.push(...collectProductionSourceFiles(fullPath));
    } else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts")) {
      files.push(fullPath);
    }
  }
  return files;
}

describe("packages/domain & packages/agent purity & dependency boundaries (ADR-006 / ADR-009 / RT-NFR-08)", () => {
  it("contains zero framework, ORM, queue, network, or provider imports in production domain code", () => {
    const sourceFiles = collectProductionSourceFiles(domainSrcDir);
    expect(sourceFiles.length).toBeGreaterThanOrEqual(8);

    for (const filePath of sourceFiles) {
      const content = readFileSync(filePath, "utf8");
      for (const forbidden of FORBIDDEN_IMPORT_PATTERNS) {
        expect(
          forbidden.test(content),
          `Forbidden dependency match (${forbidden.source}) found in ${filePath}`,
        ).toBe(false);
      }
    }
  });

  it("contains zero ORM, Next.js, Redis, HTTP/fetch, integrations, or Gemini SDK imports in production @carilaba/agent code", () => {
    const sourceFiles = collectProductionSourceFiles(agentSrcDir);
    expect(sourceFiles.length).toBeGreaterThanOrEqual(7);

    for (const filePath of sourceFiles) {
      const content = readFileSync(filePath, "utf8");
      for (const forbidden of AGENT_FORBIDDEN_PATTERNS) {
        expect(
          forbidden.test(content),
          `Forbidden dependency/network match (${forbidden.source}) found in ${filePath}`,
        ).toBe(false);
      }
    }
  });
});
