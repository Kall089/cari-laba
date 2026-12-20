import { randomBytes, scryptSync } from "node:crypto";
import { pathToFileURL } from "node:url";

import { PrismaClient } from "@prisma/client";

function hashDemoPassword(password: string): string {
  const salt = randomBytes(16);
  // OWASP Password Storage Cheat Sheet (16 MiB profile: N=2^14, r=8, p=5).
  const derived = scryptSync(password, salt, 64, {
    N: 16384,
    r: 8,
    p: 5,
    maxmem: 32 * 1024 * 1024,
  });
  return `scrypt$16384$8$5$${salt.toString("hex")}$${derived.toString("hex")}`;
}

/**
 * Seeds two isolated synthetic demo workspaces (Workspace A & Workspace B) for local
 * CORE-01 authentication and cross-tenant isolation testing.
 * Contains zero real PII; demo credentials are strictly for local development/testing.
 */
export async function seedDemoAuthWorkspaces(): Promise<void> {
  const nodeEnv = process.env.NODE_ENV?.trim();
  if (nodeEnv !== "development" && nodeEnv !== "test") {
    throw new Error("Refusing to execute demo auth seed outside development/test environments.");
  }

  const prisma = new PrismaClient({
    log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
  });

  try {
    const demoPassword = process.env.DEMO_SEED_PASSWORD ?? "CariLabaDemo!2026";
    const fixtures = [
      {
        email: "owner-a@demo.carilaba.local",
        workspaceName: "Demo UMKM Alpha (Sintetis)",
      },
      {
        email: "owner-b@demo.carilaba.local",
        workspaceName: "Demo UMKM Beta (Sintetis)",
      },
    ];

    for (const fixture of fixtures) {
      const emailNormalized = fixture.email.toLowerCase();
      const existingUser = await prisma.user.findUnique({
        where: { emailNormalized },
      });

      if (existingUser) {
        continue;
      }

      await prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: {
            email: fixture.email,
            emailNormalized,
            passwordHash: hashDemoPassword(demoPassword),
            status: "ACTIVE",
          },
        });

        const workspace = await tx.workspace.create({
          data: {
            name: fixture.workspaceName,
            isDemo: true,
            resetEpoch: 0n,
            resetState: "ACTIVE",
          },
        });

        await tx.workspaceMember.create({
          data: {
            workspaceId: workspace.id,
            userId: user.id,
            role: "OWNER",
          },
        });
      });
    }
  } finally {
    await prisma.$disconnect();
  }
}

const invokedScriptPath = process.argv[1];
if (invokedScriptPath && import.meta.url === pathToFileURL(invokedScriptPath).href) {
  seedDemoAuthWorkspaces()
    .then(() => {
      console.info("Demo auth workspaces seeded successfully.");
    })
    .catch((error: unknown) => {
      const errorName = error instanceof Error ? error.name : "UnknownError";
      const safeMessage =
        error instanceof Error && error.message.startsWith("Refusing to execute demo auth seed")
          ? error.message
          : "Database seed failed (details redacted to avoid leaking connection credentials).";
      console.error(`Failed to seed demo auth workspaces [${errorName}]: ${safeMessage}`);
      process.exitCode = 1;
    });
}
