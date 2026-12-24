import { loadSimulatorConfig } from "./config.ts";
import { emitSimulatorLog, scrubSimulatorSensitiveText } from "./routes/logger.ts";
import { startSimulatorServer } from "./server.ts";
import { PostgresSimulatorStore } from "./state/postgres-store.ts";

async function main(): Promise<void> {
  const config = loadSimulatorConfig(process.env);
  if (!config.databaseUrl) {
    throw new Error(
      "SIMULATOR_DATABASE_URL must be configured to start the standalone simulator runtime (DG-4.1).",
    );
  }

  const store = new PostgresSimulatorStore({
    connectionString: config.databaseUrl,
    rateLimitRetryAfterSeconds: config.rateLimitRetryAfterSeconds,
  });

  const running = await startSimulatorServer({
    host: config.host,
    port: config.port,
    serviceToken: config.serviceToken,
    store,
    timeoutAfterWriteDelayMs: config.timeoutAfterWriteDelayMs,
  });

  emitSimulatorLog({
    level: "info",
    event: "simulator_started",
    correlationId: "startup",
    metadata: {
      host: running.host,
      port: running.port,
      simABaseUrl: running.simABaseUrl,
      simBBaseUrl: running.simBBaseUrl,
    },
  });

  const shutdown = async (signal: string): Promise<void> => {
    emitSimulatorLog({
      level: "info",
      event: "simulator_stopping",
      correlationId: signal,
    });
    try {
      await running.stop();
      await store.close();
      process.exit(0);
    } catch {
      process.exit(1);
    }
  };

  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err: unknown) => {
  const rawMsg = err instanceof Error ? err.message : "Simulator startup failed";
  const safeMsg = scrubSimulatorSensitiveText(rawMsg);
  console.error(
    JSON.stringify({
      ts: new Date().toISOString(),
      service: "carilaba-simulator",
      level: "fatal",
      event: "simulator_startup_failed",
      message: safeMsg,
    }),
  );
  process.exit(1);
});
