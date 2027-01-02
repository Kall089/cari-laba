import { createServer, type Server } from "node:http";

import type {
  OperationalMetricsSnapshotDto,
  WorkerExecutionPersistencePort,
} from "@carilaba/domain";

import type { PriceExecutionQueuePort } from "../queues/price-execution-queue.ts";

export type WorkerLifecycleState = "STARTING" | "READY" | "STOPPING" | "STOPPED";

export interface WorkerLivenessSnapshot {
  readonly status: "ok" | "error";
  readonly service: "carilaba-worker";
  readonly state: WorkerLifecycleState;
  readonly startedAt: string;
  readonly timestamp: string;
}

export interface WorkerHealthSnapshot {
  readonly state: WorkerLifecycleState;
  readonly startedAt: string;
  readonly lastPublisherTickAt: string | null;
  readonly lastSweeperTickAt: string | null;
  readonly lastReconcilerTickAt: string | null;
  readonly databaseOk: boolean;
  readonly redisOk: boolean;
  readonly loopsHealthy: boolean;
  readonly healthy: boolean;
  readonly metrics?: OperationalMetricsSnapshotDto;
}

const SECURITY_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
} as const;

export class WorkerHealthMonitor {
  private readonly repo: Pick<
    WorkerExecutionPersistencePort,
    "pingDatabase" | "getOperationalMetricsSnapshot"
  >;
  private readonly queue: Pick<PriceExecutionQueuePort, "pingRedis" | "getQueueCounts">;
  private readonly now: () => Date;
  private readonly startedAt: Date;
  private readonly publisherStaleAfterMs: number;
  private readonly sweeperStaleAfterMs: number;
  private readonly reconcilerStaleAfterMs: number;
  private readonly trackLoopHeartbeats: boolean;

  private state: WorkerLifecycleState = "STARTING";
  private lastPublisherTickAt: Date | null = null;
  private lastSweeperTickAt: Date | null = null;
  private lastReconcilerTickAt: Date | null = null;
  private httpServer: Server | null = null;

  constructor(options: {
    readonly repo: Pick<
      WorkerExecutionPersistencePort,
      "pingDatabase" | "getOperationalMetricsSnapshot"
    >;
    readonly queue: Pick<PriceExecutionQueuePort, "pingRedis" | "getQueueCounts">;
    readonly now?: () => Date;
    readonly publisherStaleAfterMs?: number;
    readonly sweeperStaleAfterMs?: number;
    readonly reconcilerStaleAfterMs?: number;
    readonly trackLoopHeartbeats?: boolean;
  }) {
    this.repo = options.repo;
    this.queue = options.queue;
    this.now = options.now ?? (() => new Date());
    this.startedAt = this.now();
    this.publisherStaleAfterMs = options.publisherStaleAfterMs ?? 30_000;
    this.sweeperStaleAfterMs = options.sweeperStaleAfterMs ?? 180_000;
    this.reconcilerStaleAfterMs = options.reconcilerStaleAfterMs ?? 30_000;
    this.trackLoopHeartbeats = options.trackLoopHeartbeats ?? true;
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

  public checkLiveness(): WorkerLivenessSnapshot {
    const alive = this.state !== "STOPPED";
    return {
      status: alive ? "ok" : "error",
      service: "carilaba-worker",
      state: this.state,
      startedAt: this.startedAt.toISOString(),
      timestamp: this.now().toISOString(),
    };
  }

  private areLoopsFresh(currentTime: Date): boolean {
    if (!this.trackLoopHeartbeats) {
      return true;
    }
    const nowMs = currentTime.getTime();
    const publisherRef = this.lastPublisherTickAt ?? this.startedAt;
    if (nowMs - publisherRef.getTime() > this.publisherStaleAfterMs) {
      return false;
    }
    const sweeperRef = this.lastSweeperTickAt ?? this.startedAt;
    if (nowMs - sweeperRef.getTime() > this.sweeperStaleAfterMs) {
      return false;
    }
    const reconcilerRef = this.lastReconcilerTickAt ?? this.startedAt;
    if (nowMs - reconcilerRef.getTime() > this.reconcilerStaleAfterMs) {
      return false;
    }
    return true;
  }

  public async checkHealth(): Promise<WorkerHealthSnapshot> {
    const currentTime = this.now();
    const [databaseOk, redisOk] = await Promise.all([
      this.repo.pingDatabase().catch(() => false),
      this.queue.pingRedis().catch(() => false),
    ]);

    let metrics: OperationalMetricsSnapshotDto | undefined;
    if (databaseOk && this.repo.getOperationalMetricsSnapshot) {
      try {
        const dbMetrics = await this.repo.getOperationalMetricsSnapshot(currentTime);
        const queueCounts =
          redisOk && this.queue.getQueueCounts
            ? await this.queue.getQueueCounts().catch(() => null)
            : null;
        metrics = {
          ...dbMetrics,
          ...(queueCounts
            ? {
                queueWaitingCount: queueCounts.waiting,
                queueActiveCount: queueCounts.active,
                queueFailedCount: queueCounts.failed,
              }
            : {}),
        };
      } catch {
        metrics = undefined;
      }
    }

    const loopsHealthy = this.areLoopsFresh(currentTime);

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
      loopsHealthy,
      healthy: this.state === "READY" && databaseOk && redisOk && loopsHealthy,
      ...(metrics ? { metrics } : {}),
    };
  }

  public async startHttpServer(host: string, port: number): Promise<void> {
    if (this.httpServer) {
      return;
    }

    const server = createServer((req, res) => {
      const pathname = (req.url ?? "/").split("?")[0] ?? "/";

      if (req.method === "GET" && pathname === "/health/live") {
        const liveness = this.checkLiveness();
        res.writeHead(liveness.status === "ok" ? 200 : 503, SECURITY_HEADERS);
        res.end(JSON.stringify(liveness));
        return;
      }

      if (
        req.method === "GET" &&
        (pathname === "/health" || pathname === "/health/ready" || pathname === "/")
      ) {
        void this.checkHealth()
          .then((snapshot) => {
            res.writeHead(snapshot.healthy ? 200 : 503, SECURITY_HEADERS);
            res.end(JSON.stringify(snapshot));
          })
          .catch(() => {
            res.writeHead(503, SECURITY_HEADERS);
            res.end(JSON.stringify({ healthy: false }));
          });
        return;
      }

      res.writeHead(404, SECURITY_HEADERS);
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
