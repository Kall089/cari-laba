import { logWorkerEvent } from "./logger.ts";
import { createPriceExecutionWorkerRuntime } from "./runtime.ts";

async function main(): Promise<void> {
  const runtime = createPriceExecutionWorkerRuntime();

  let shuttingDown = false;
  const shutdown = (signal: string): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logWorkerEvent({
      event: "worker_shutdown_signal_received",
      metadata: { signal },
    });

    void runtime
      .stop()
      .then(() => {
        process.exit(0);
      })
      .catch((error: unknown) => {
        logWorkerEvent({
          level: "error",
          event: "worker_shutdown_failed",
          message: error instanceof Error ? error.message : String(error),
        });
        process.exit(1);
      });
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  await runtime.start();
}

main().catch((error: unknown) => {
  logWorkerEvent({
    level: "error",
    event: "worker_boot_failed",
    message: error instanceof Error ? error.message : String(error),
  });
  process.exit(1);
});
