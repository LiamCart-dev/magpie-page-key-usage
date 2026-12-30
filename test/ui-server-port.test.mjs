import { test, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { startUiServer } from "../lib/ui-server.mjs";
import { PLUGIN_ID } from "../lib/config.mjs";

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "key-usage-port-"));
  const configDir = path.join(root, "config");
  const cacheDir = path.join(root, "cache");
  await fs.mkdir(configDir, { recursive: true });
  return { configDir, cacheDir };
}

async function freePort() {
  const server = http.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  await closeHttpServer(server);
  return port;
}

async function startForeign(port, plugin) {
  const body = JSON.stringify({ ok: true, plugin });
  const server = http.createServer((req, res) => {
    res.writeHead(200, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
    });
    res.end(body);
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return server;
}

function closeHttpServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

async function readHealth(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(1000),
    });
    const body = await res.json().catch(() => null);
    return { status: res.status, body };
  } catch {
    return { status: 0, body: null };
  }
}

async function waitForPluginHealth(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const health = await readHealth(port);
    if (health.status === 200 && health.body?.plugin === PLUGIN_ID) return health.body;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`port ${port} did not answer /health as ${PLUGIN_ID} within ${timeoutMs}ms`);
}

function listeningPorts() {
  const result = spawnSync(
    "lsof",
    ["-nP", "-a", "-p", String(process.pid), "-iTCP", "-sTCP:LISTEN"],
    { encoding: "utf8" },
  );
  if (result.status !== 0) return null;
  const ports = new Set();
  for (const line of result.stdout.split("\n")) {
    const match = line.match(/TCP\s+(?:127\.0\.0\.1|\[::1\]|\*):(\d+)\s+\(LISTEN\)/);
    if (match) ports.add(Number(match[1]));
  }
  return ports;
}

function sortedPorts(ports) {
  return [...ports].sort((left, right) => left - right);
}

test("startUiServer retries binding when the port is released within 300ms", async () => {
  const { configDir, cacheDir } = await fixture();
  const port = await freePort();
  const foreign = await startForeign(port, "another-plugin");
  const released = new Promise((resolve) => {
    setTimeout(() => {
      foreign.closeAllConnections?.();
      foreign.close(() => resolve());
    }, 300);
  });
  let service = null;
  try {
    service = await startUiServer({ port, input: { directory: configDir }, cacheDir });
    expect(service.reused).toBe(false);
    expect(service.port).toBe(port);
    const health = await readHealth(port);
    expect(health.status).toBe(200);
    expect(health.body).toEqual({ ok: true, plugin: PLUGIN_ID });
  } finally {
    await released;
    if (service) await service.close();
  }
});

test("a second instance reuses the running service without an extra backend and takes the port over after it closes", async () => {
  const { configDir, cacheDir } = await fixture();
  const port = await freePort();
  const baseline = listeningPorts();
  const first = await startUiServer({ port, input: { directory: configDir }, cacheDir });
  let firstClosed = false;
  let second = null;
  try {
    second = await startUiServer({ port, input: { directory: configDir }, cacheDir });
    expect(second.reused).toBe(true);
    expect(second.port).toBe(port);
    expect(second.server).toBeNull();
    expect(second.backend).toBeNull();
    expect(second.token).toBe("");

    const whileReused = listeningPorts();
    if (baseline && whileReused) {
      const added = sortedPorts(whileReused).filter((value) => !baseline.has(value));
      expect(added).toEqual(sortedPorts(new Set([port, first.backend.port])));
    }

    const servedByFirst = await readHealth(port);
    expect(servedByFirst.status).toBe(200);
    expect(servedByFirst.body.plugin).toBe(PLUGIN_ID);

    await first.close();
    firstClosed = true;

    const takenOver = await waitForPluginHealth(port, 5000);
    expect(takenOver.plugin).toBe(PLUGIN_ID);
  } finally {
    if (second) await second.close();
    if (!firstClosed) await first.close();
  }
});

test("startUiServer rejects a port held by a foreign service and closes its temporary backend", async () => {
  const { configDir, cacheDir } = await fixture();
  const port = await freePort();
  const foreign = await startForeign(port, "another-plugin");
  const baseline = listeningPorts();
  let error = null;
  try {
    await startUiServer({
      port,
      input: { directory: configDir },
      cacheDir,
      retryAttempts: 2,
      retryDelayMs: 20,
    });
  } catch (caught) {
    error = caught;
  } finally {
    const servedByForeign = await readHealth(port);
    expect(servedByForeign.status).toBe(200);
    expect(servedByForeign.body.plugin).toBe("another-plugin");

    const afterRejection = listeningPorts();
    if (baseline && afterRejection) {
      expect(sortedPorts(afterRejection)).toEqual(sortedPorts(baseline));
    }
    await closeHttpServer(foreign);
  }
  expect(error).toBeInstanceOf(Error);
  expect(error.code).toBe("EADDRINUSE");
  expect(error.port).toBe(port);
  expect(error.message).toContain(String(port));
  expect(error.message).toContain("not by");
});

test("startup does not write runtime port or create options.json", async () => {
  const { configDir, cacheDir } = await fixture();
  const service = await startUiServer({ port: 0, input: { directory: configDir }, cacheDir });
  try {
    const response = await fetch(`http://127.0.0.1:${service.port}/api/options`, {
      headers: { "X-Magpie-Plugin-Token": service.token },
    });
    expect(response.status).toBe(200);
    const options = await response.json();
    expect(options.port).toBe(3496);
    await expect(fs.access(path.join(cacheDir, "options.json"))).rejects.toThrow();
  } finally {
    await service.close();
  }
});
