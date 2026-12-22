import { createServer, type Server } from "node:http";

import type { WorkerExecutionPersistencePort } from "@carilaba/domain";

import type { PriceExecutionQueuePort } from "../queues/price-execution-queue.ts";

export type WorkerLifecycleState = "STARTING" | "READY" | "STOPPING" | "STOPPED";

export interface WorkerHealthSnapshot {
  readonly state: WorkerLifecycleState;
  readonly startedAt: string;
  readonly lastPublisherTickAt: string | null;
  readonly lastSweeperTickAt: string | null;
  readonly lastReconcilerTickAt: string | null;
  readonly databaseOk: boolean;
  readonly redisOk: boolean;
  readonly healthy: boolean;
}

export class WorkerHealthMonitor {
  private readonly repo: Pick<WorkerExecutionPersistencePort, "pingDatabase">;
  private readonly queue: Pick<PriceExecutionQueuePort, "pingRedis">;
  private readonly startedAt: Date;

  private state: WorkerLifecycleState = "STARTING";
  private lastPublisherTickAt: Date | null = null;
  private lastSweeperTickAt: Date | null = null;
  private lastReconcilerTickAt: Date | null = null;
  private httpServer: Server | null = null;

  constructor(options: {
    readonly repo: Pick<WorkerExecutionPersistencePort, "pingDatabase">;
    readonly queue: Pick<PriceExecutionQueuePort, "pingRedis">;
    readonly now?: () => Date;
  }) {
    this.repo = options.repo;
    this.queue = options.queue;
    this.startedAt = (options.now ?? (() => new Date()))();
  }

  public setState(state: WorkerLifecycleState): void {
    this.state = state;
  }

  public recordPublisherTick(timestamp: Date): void {
    this.lastPublisherTickAt = timestamp;
  }

  public recordSweeperTick(timestamp: Date): void {
    this.lastSweeperTickAt = timestamp;
  }

  public recordReconcilerTick(timestamp: Date): void {
    this.lastReconcilerTickAt = timestamp;
  }

  public async checkHealth(): Promise<WorkerHealthSnapshot> {
    const [databaseOk, redisOk] = await Promise.all([
      this.repo.pingDatabase(),
      this.queue.pingRedis(),
    ]);

    return {
      state: this.state,
      startedAt: this.startedAt.toISOString(),
      lastPublisherTickAt: this.lastPublisherTickAt ? this.lastPublisherTickAt.toISOString() : null,
      lastSweeperTickAt: this.lastSweeperTickAt ? this.lastSweeperTickAt.toISOString() : null,
      lastReconcilerTickAt: this.lastReconcilerTickAt
        ? this.lastReconcilerTickAt.toISOString()
        : null,
      databaseOk,
      redisOk,
      healthy: this.state === "READY" && databaseOk && redisOk,
    };
  }

  public async startHttpServer(host: string, port: number): Promise<void> {
    if (this.httpServer) {
      return;
    }

    const server = createServer((req, res) => {
      if (req.method === "GET" && (req.url === "/health" || req.url === "/")) {
        void this.checkHealth()
          .then((snapshot) => {
            res.writeHead(snapshot.healthy ? 200 : 503, {
              "content-type": "application/json; charset=utf-8",
              "cache-control": "no-store",
            });
            res.end(JSON.stringify(snapshot));
          })
          .catch(() => {
            res.writeHead(503, { "content-type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ healthy: false }));
          });
        return;
      }

      res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "NOT_FOUND" }));
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        resolve();
      });
    });

    this.httpServer = server;
  }

  public async stopHttpServer(): Promise<void> {
    const server = this.httpServer;
    this.httpServer = null;
    if (!server) {
      return;
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }
}
