/**
 * Loads monorepo root `.env*` into the Next.js Node.js server runtime before Route Handlers
 * initialize singletons (`AgentRunManager`, `GeminiRestModelGateway`, Simulator client, Redis probe).
 *
 * Uses dynamic imports inside the `NEXT_RUNTIME === "nodejs"` guard so Next.js/Turbopack
 * does not trace Node.js modules into Edge Runtime bundles or trace the whole monorepo.
 * Existing environment variables injected by Vercel/Docker/shell are never overwritten.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs" || process.env.NODE_ENV === "test") {
    return;
  }

  const [{ existsSync }, path, { loadEnvConfig }] = await Promise.all([
    import("node:fs"),
    import("node:path"),
    import("@next/env"),
  ]);

  const cwd = process.cwd();
  const candidateRoot = path.resolve(cwd, "..", "..");
  const rootPkg = path.join(/* turbopackIgnore: true */ candidateRoot, "package.json");
  const webConfig = path.join(
    /* turbopackIgnore: true */ candidateRoot,
    "apps",
    "web",
    "next.config.ts",
  );
  const envDir =
    existsSync(/* turbopackIgnore: true */ rootPkg) &&
    existsSync(/* turbopackIgnore: true */ webConfig)
      ? candidateRoot
      : cwd;

  loadEnvConfig(envDir, process.env.NODE_ENV !== "production");
}
