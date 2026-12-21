import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { createSimulatorRequestHandler } from "./routes/handler.ts";
import type { SimulatorLogObserver } from "./routes/logger.ts";
import type { SimulatorStateStore } from "./state/store.ts";

export interface SimulatorServerOptions {
  readonly host: string;
  readonly port: number;
  readonly serviceToken: string;
  readonly store: SimulatorStateStore;
  readonly timeoutAfterWriteDelayMs?: number;
  readonly logObserver?: SimulatorLogObserver | null;
}

export interface RunningSimulatorServer {
  readonly server: Server;
  readonly host: string;
  readonly port: number;
  readonly baseUrl: string;
  readonly simABaseUrl: string;
  readonly simBBaseUrl: string;
  stop(): Promise<void>;
}

/**
 * Starts the standalone native node:http Marketplace Simulator server (DG-4.2).
 * Supports ephemeral port `0` for isolated parallel integration tests and graceful shutdown.
 */
export async function startSimulatorServer(
  options: SimulatorServerOptions,
): Promise<RunningSimulatorServer> {
  await options.store.initialize();

  const handler = createSimulatorRequestHandler({
    store: options.store,
    serviceToken: options.serviceToken,
    timeoutAfterWriteDelayMs: options.timeoutAfterWriteDelayMs ?? 12_000,
    logObserver: options.logObserver,
  });

  const server = createServer((req, res) => {
    void handler(req, res);
  });

  server.keepAliveTimeout = 5_000;
  server.headersTimeout = 10_000;

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(options.port, options.host);
  });

  const address = server.address() as AddressInfo;
  const boundPort = address.port;
  const baseUrl = `http://${options.host}:${boundPort}`;

  return {
    server,
    host: options.host,
    port: boundPort,
    baseUrl,
    simABaseUrl: `${baseUrl}/internal/sim/sim-a`,
    simBBaseUrl: `${baseUrl}/internal/sim/sim-b`,
    async stop(): Promise<void> {
      await new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((err) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        });
      });
    },
  };
}
