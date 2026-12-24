import { existsSync, statSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * Zero-dependency Node 24 ESM resolve hook so `@carilaba/worker` can run directly
 * against workspace TypeScript packages (`@carilaba/domain`, `@carilaba/db`, `@carilaba/integrations`)
 * whose relative imports omit `.ts` extensions (`ADR-015`).
 */
export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context);
  } catch (error) {
    const isRelative =
      specifier.startsWith("./") || specifier.startsWith("../") || specifier.startsWith("/");
    if (!isRelative || !context.parentURL || !context.parentURL.startsWith("file:")) {
      throw error;
    }

    const parentPath = fileURLToPath(context.parentURL);
    const resolvedBaseUrl = new URL(specifier, pathToFileURL(parentPath));
    const basePath = fileURLToPath(resolvedBaseUrl);

    const candidates = [`${basePath}.ts`, `${basePath}.mts`, `${basePath}/index.ts`];
    for (const candidate of candidates) {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        return {
          url: pathToFileURL(candidate).href,
          shortCircuit: true,
        };
      }
    }

    throw error;
  }
}
