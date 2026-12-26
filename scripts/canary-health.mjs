#!/usr/bin/env node
/**
 * CORE-15 Zero-Dependency Operational Canary Health Probe (`ADR-015`, `DG-CORE-15-B`).
 *
 * Probes Web (`/api/health` + `/api/health/ready`), Simulator (`/health/ready`),
 * and Worker (`/health/ready` + `/health/live`) without calling paid Gemini APIs
 * or printing secrets/credentials.
 *
 * Usage:
 *   node scripts/canary-health.mjs [--web-url=http://127.0.0.1:3000] [--simulator-url=http://127.0.0.1:4010] [--worker-url=http://127.0.0.1:4020] [--timeout-ms=5000]
 */

function parseArgs(argv) {
  const opts = {
    webUrl: process.env.CANARY_WEB_URL?.trim() || "http://127.0.0.1:3000",
    simulatorUrl: process.env.CANARY_SIMULATOR_URL?.trim() || "http://127.0.0.1:4010",
    workerUrl: process.env.CANARY_WORKER_URL?.trim() || "http://127.0.0.1:4020",
    timeoutMs: Number.parseInt(process.env.CANARY_TIMEOUT_MS?.trim() || "5000", 10),
  };

  for (const arg of argv.slice(2)) {
    if (arg.startsWith("--web-url=")) {
      opts.webUrl = arg.slice("--web-url=".length).trim();
    } else if (arg.startsWith("--simulator-url=")) {
      opts.simulatorUrl = arg.slice("--simulator-url=".length).trim();
    } else if (arg.startsWith("--worker-url=")) {
      opts.workerUrl = arg.slice("--worker-url=".length).trim();
    } else if (arg.startsWith("--timeout-ms=")) {
      opts.timeoutMs = Number.parseInt(arg.slice("--timeout-ms=".length).trim(), 10);
    }
  }

  if (!Number.isSafeInteger(opts.timeoutMs) || opts.timeoutMs < 250 || opts.timeoutMs > 30_000) {
    opts.timeoutMs = 5_000;
  }

  return opts;
}

function sanitizeOrigin(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return `${u.protocol}//${u.host}`;
  } catch {
    return "[invalid-url]";
  }
}

async function probeEndpoint(name, baseUrl, path, timeoutMs) {
  const startedMs = Date.now();
  const safeBase = sanitizeOrigin(baseUrl);
  if (safeBase === "[invalid-url]") {
    return {
      name,
      target: `${safeBase}${path}`,
      ok: false,
      statusCode: null,
      latencyMs: 0,
      detail: "invalid_url",
    };
  }

  const targetUrl = new URL(path, `${safeBase}/`).toString();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(targetUrl, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    const latencyMs = Math.max(0, Date.now() - startedMs);
    let summaryStatus = null;
    try {
      const json = await response.json();
      if (json && typeof json === "object") {
        if (typeof json.status === "string") {
          summaryStatus = json.status;
        } else if (typeof json.healthy === "boolean") {
          summaryStatus = json.healthy ? "ok" : "degraded";
        }
      }
    } catch {
      summaryStatus = "non_json";
    }

    return {
      name,
      target: `${safeBase}${path}`,
      ok: response.ok && summaryStatus === "ok",
      statusCode: response.status,
      latencyMs,
      status: summaryStatus,
    };
  } catch (error) {
    const latencyMs = Math.max(0, Date.now() - startedMs);
    const isAbort = error instanceof Error && error.name === "AbortError";
    return {
      name,
      target: `${safeBase}${path}`,
      ok: false,
      statusCode: null,
      latencyMs,
      detail: isAbort ? "timeout" : "unreachable",
    };
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const opts = parseArgs(process.argv);
  const probes = await Promise.all([
    probeEndpoint("web_liveness", opts.webUrl, "/api/health", opts.timeoutMs),
    probeEndpoint("web_readiness", opts.webUrl, "/api/health/ready", opts.timeoutMs),
    probeEndpoint("simulator_readiness", opts.simulatorUrl, "/health/ready", opts.timeoutMs),
    probeEndpoint("worker_liveness", opts.workerUrl, "/health/live", opts.timeoutMs),
    probeEndpoint("worker_readiness", opts.workerUrl, "/health/ready", opts.timeoutMs),
  ]);

  const allHealthy = probes.every((p) => p.ok);
  const report = {
    ts: new Date().toISOString(),
    service: "carilaba-canary",
    overall: allHealthy ? "PASS" : "FAIL",
    checks: probes,
  };

  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exitCode = allHealthy ? 0 : 1;
}

main().catch(() => {
  process.stderr.write(
    `${JSON.stringify({ ts: new Date().toISOString(), service: "carilaba-canary", overall: "FAIL", detail: "unexpected_error" })}\n`,
  );
  process.exitCode = 1;
});
