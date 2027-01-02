import net from "node:net";
import tls from "node:tls";

export interface RedisProbeResult {
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly detail?: string;
}

function encodeRespArray(args: readonly string[]): string {
  let out = `*${args.length}\r\n`;
  for (const arg of args) {
    const byteLength = Buffer.byteLength(arg, "utf8");
    out += `$${byteLength}\r\n${arg}\r\n`;
  }
  return out;
}

/**
 * Zero-dependency Redis TCP/TLS `PING` readiness probe (`ADR-015`, `DG-CORE-15-A`).
 * Supports `redis://` (`node:net`) and `rediss://` (`node:tls`), optional `AUTH` credentials,
 * strict timeout bounding, and never leaks credentials or connection URIs in error details.
 */
export async function pingRedisTcp(
  redisUrl: string | undefined,
  timeoutMs = 2_000,
): Promise<RedisProbeResult> {
  const startMs = Date.now();
  const trimmed = redisUrl?.trim();
  if (!trimmed) {
    return { ok: false, latencyMs: 0, detail: "unconfigured" };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, latencyMs: 0, detail: "invalid_redis_url" };
  }

  if (parsed.protocol !== "redis:" && parsed.protocol !== "rediss:") {
    return { ok: false, latencyMs: 0, detail: "invalid_redis_protocol" };
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  const port = parsed.port ? Number.parseInt(parsed.port, 10) : 6379;
  if (!host || !Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    return { ok: false, latencyMs: 0, detail: "invalid_redis_endpoint" };
  }

  const useTls = parsed.protocol === "rediss:";
  let username = "";
  let password = "";
  try {
    username = parsed.username ? decodeURIComponent(parsed.username) : "";
    password = parsed.password ? decodeURIComponent(parsed.password) : "";
  } catch {
    return { ok: false, latencyMs: 0, detail: "invalid_redis_url" };
  }
  const hasAuth = password.length > 0;
  const boundedTimeoutMs = Math.max(250, Math.min(timeoutMs, 10_000));
  const MAX_RESP_BUFFER_BYTES = 4_096;

  return new Promise<RedisProbeResult>((resolve) => {
    let settled = false;
    let buffer = "";
    let expectedResponses = hasAuth ? 2 : 1;
    let receivedResponses = 0;

    const socket = useTls
      ? tls.connect({
          host,
          port,
          ...(net.isIP(host) === 0 ? { servername: host } : {}),
          rejectUnauthorized: true,
        })
      : net.connect({ host, port });

    const finish = (result: RedisProbeResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.on("error", () => {});
      socket.destroy();
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({
        ok: false,
        latencyMs: Math.max(0, Date.now() - startMs),
        detail: "timeout",
      });
    }, boundedTimeoutMs);
    timer.unref?.();

    const onConnect = (): void => {
      const commands: string[] = [];
      if (hasAuth) {
        commands.push(
          username
            ? encodeRespArray(["AUTH", username, password])
            : encodeRespArray(["AUTH", password]),
        );
      }
      commands.push(encodeRespArray(["PING"]));
      socket.write(commands.join(""));
    };

    socket.once(useTls ? "secureConnect" : "connect", onConnect);

    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      if (buffer.length > MAX_RESP_BUFFER_BYTES) {
        finish({
          ok: false,
          latencyMs: Math.max(0, Date.now() - startMs),
          detail: "unexpected_redis_reply",
        });
        return;
      }
      while (buffer.includes("\r\n")) {
        const idx = buffer.indexOf("\r\n");
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);

        if (line.startsWith("-")) {
          finish({
            ok: false,
            latencyMs: Math.max(0, Date.now() - startMs),
            detail: "redis_command_rejected",
          });
          return;
        }

        receivedResponses += 1;
        if (receivedResponses >= expectedResponses) {
          const isPong = line === "+PONG" || line === "PONG";
          if (isPong) {
            finish({ ok: true, latencyMs: Math.max(0, Date.now() - startMs) });
            return;
          }
          // Handle bulk string `$4\r\nPONG\r\n`
          if (line.startsWith("$")) {
            expectedResponses += 1;
            continue;
          }
          finish({
            ok: false,
            latencyMs: Math.max(0, Date.now() - startMs),
            detail: "unexpected_redis_reply",
          });
          return;
        }
      }
    });

    socket.once("error", () => {
      finish({
        ok: false,
        latencyMs: Math.max(0, Date.now() - startMs),
        detail: "unreachable",
      });
    });

    socket.once("close", () => {
      if (!settled) {
        finish({
          ok: false,
          latencyMs: Math.max(0, Date.now() - startMs),
          detail: "connection_closed",
        });
      }
    });
  });
}
