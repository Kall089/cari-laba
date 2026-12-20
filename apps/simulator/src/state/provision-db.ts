import { pathToFileURL } from "node:url";

import { Pool } from "pg";

import { SIMULATOR_DDL_V1, SIMULATOR_SCHEMA_VERSION } from "./schema.sql.ts";

/**
 * Idempotent schema initialization for the dedicated simulator PostgreSQL database (DG-4.1).
 * Never touches CariLaba's application database (`carilaba` / `carilaba_test`).
 */
export async function provisionSimulatorSchema(connectionString: string): Promise<void> {
  if (!/^postgres(?:ql)?:\/\//i.test(connectionString)) {
    throw new Error("SIMULATOR_DATABASE_URL must be a valid PostgreSQL connection URL.");
  }

  const pool = new Pool({ connectionString, max: 2 });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(SIMULATOR_DDL_V1);
    await client.query(
      `INSERT INTO sim_schema_migrations (version)
       VALUES ($1)
       ON CONFLICT (version) DO NOTHING`,
      [SIMULATOR_SCHEMA_VERSION],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

const isDirectExecution =
  typeof process.argv[1] === "string" && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectExecution) {
  const url = process.env.SIMULATOR_DATABASE_URL?.trim();
  if (!url) {
    console.error("SIMULATOR_DATABASE_URL is required to provision simulator schema.");
    process.exitCode = 1;
  } else {
    provisionSimulatorSchema(url)
      .then(() => {
        console.log(`Simulator schema provisioned cleanly (${SIMULATOR_SCHEMA_VERSION}).`);
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : "Unknown provisioning error";
        console.error(`Simulator schema provisioning failed: ${msg}`);
        process.exitCode = 1;
      });
  }
}
