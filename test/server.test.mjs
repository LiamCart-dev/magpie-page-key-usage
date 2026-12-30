import { test, afterAll, expect } from "bun:test";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { startServer } from "../lib/server.mjs";
import { createCatalogLoader } from "../lib/catalog-rates.mjs";
import { OPTIONS_VERSION } from "../lib/config.mjs";

const running = [];

async function startFixture({ records = [], callerKeys = null, options = {}, catalog } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "key-usage-server-"));
  const configDir = path.join(root, "config");
  const cacheDir = path.join(root, "cache");
  await fs.mkdir(configDir, { recursive: true });
  await fs.writeFile(
    path.join(configDir, "usage.jsonl"),
    records.map((item) => `${JSON.stringify(item)}\n`).join(""),
  );
  if (callerKeys) {
    await fs.writeFile(path.join(configDir, "caller-keys.json"), JSON.stringify(callerKeys));
  }
  const service = await startServer({
    port: 0,
    options,
    input: { directory: configDir },
    cacheDir,
    catalog,
  });
  running.push(service);
  return { service, configDir, cacheDir };
}

function request(service, pathname, { method = "GET", token, headers = {}, body, host } = {}) {
  return new Promise((resolve, reject) => {
    const requestHeaders = { ...headers };
    if (host) requestHeaders.Host = host;
    if (token) requestHeaders["X-Magpie-Plugin-Token"] = token;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: service.port,
        path: pathname,
        method,
        headers: requestHeaders,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function sampleRecord(overrides = {}) {
  return {
    t: "2025-02-01T00:10:00Z",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    in: 100,
    out: 20,
    cache_read: 900,
    cache_write: 1000,
    cache_write_1h: 400,
    status: 200,
    callerKeyId: "key-1",
    session: "session-1",
    ...overrides,
  };
}

afterAll(async () => {
  for (const service of running) await service.close();
});

test("service binds only to 127.0.0.1 and health reports the plugin", async () => {
  const { service } = await startFixture();
  expect(service.server.address().address).toBe("127.0.0.1");

  const response = await request(service, "/health");

  expect(response.status).toBe(200);
  expect(JSON.parse(response.text)).toEqual({ ok: true, plugin: "magpie-page-key-usage" });
  expect(response.headers["cache-control"]).toBe("no-store");
});

test("only loopback Host values are accepted", async () => {
  const { service } = await startFixture();

  const evil = await request(service, "/health", { host: "evil.example" });
  expect(evil.status).toBe(403);
  expect(JSON.parse(evil.text).error).toBe("invalid host");

  const localhost = await request(service, "/health", { host: `localhost:${service.port}` });
  expect(localhost.status).toBe(200);

  const ipv6 = await request(service, "/health", { host: `[::1]:${service.port}` });
  expect(ipv6.status).toBe(200);
});

test("api endpoints require the startup token from header or query", async () => {
  const { service } = await startFixture({ records: [sampleRecord()] });

  const missing = await request(service, "/api/usage");
  expect(missing.status).toBe(401);

  const wrong = await request(service, "/api/usage", { token: ["wrong", "token"].join("-") });
  expect(wrong.status).toBe(401);

  const viaHeader = await request(service, "/api/usage", { token: service.token });
  expect(viaHeader.status).toBe(200);
  expect(viaHeader.headers["cache-control"]).toBe("no-store");

  const viaQuery = await request(service, `/api/usage?token=${encodeURIComponent(service.token)}`);
  expect(viaQuery.status).toBe(200);
});

test("CORS preflight for a sandboxed page is answered without a token", async () => {
  const { service } = await startFixture();

  const preflight = await request(service, "/api/usage", {
    method: "OPTIONS",
    headers: { Origin: "null", "Access-Control-Request-Method": "GET" },
  });

  expect(preflight.status).toBe(204);
  expect(preflight.headers["access-control-allow-origin"]).toBe("null");
  expect(preflight.headers["cache-control"]).toBe("no-store");
});

test("an empty range returns zero KPIs and an empty key list", async () => {
  const { service } = await startFixture({ records: [sampleRecord()] });

  const response = await request(
    service,
    `/api/usage?from=2030-01-01&to=2030-01-02&token=${encodeURIComponent(service.token)}`,
  );

  expect(response.status).toBe(200);
  const body = JSON.parse(response.text);
  expect(body.keys).toEqual([]);
  expect(body.kpis.calls).toBe(0);
  expect(body.kpis.totalTokens).toBe(0);
  expect(body.kpis.cost).toBe(0);
  expect(body.kpis.hitRate).toBe(0);
});

test("usage JSON resolves key names and splits cache writes", async () => {
  const { service } = await startFixture({
    records: [
      sampleRecord({ callerKeyName: "" }),
      sampleRecord({ t: "2025-02-02T00:10:00Z", cache_unknown: true, in: 50, cache_write: 0, cache_write_1h: 0 }),
    ],
    callerKeys: [{ id: "key-1", name: "Alpha" }],
  });

  const response = await request(
    service,
    `/api/usage?from=2025-02-01&to=2025-02-03&tz=UTC&token=${encodeURIComponent(service.token)}`,
  );

  expect(response.status).toBe(200);
  const body = JSON.parse(response.text);
  expect(body.keys).toHaveLength(1);
  expect(body.keys[0].keyName).toBe("Alpha");
  expect(body.keys[0].cacheWrite5m).toBe(600);
  expect(body.keys[0].cacheWrite1h).toBe(400);
  expect(body.kpis.cacheUnknownCalls).toBe(1);
  expect(body.source.rebuilt).toBe(true);
  expect(body.source.meta.byteOffset).toBeGreaterThan(0);
});

test("invalid range, timezone and option parameters return 400 JSON", async () => {
  const { service } = await startFixture();
  const token = encodeURIComponent(service.token);

  for (const query of [
    "from=2025-03-02&to=2025-03-01",
    "from=2025-3-1&to=2025-03-02",
    "from=2025-03-01&to=2025-03-02&tz=Not/AZone",
    "from=2025-03-01&to=2025-03-02&currency=eur",
    "from=2025-03-01&to=2025-03-02&includeAnonymous=2",
    "from=2025-03-01&to=2025-03-02&usdCny=-1",
  ]) {
    const response = await request(service, `/api/usage?${query}&token=${token}`);
    expect(response.status).toBe(400);
    expect(typeof JSON.parse(response.text).error).toBe("string");
  }
});

test("CSV export carries a UTF-8 BOM and eleven columns", async () => {
  const { service } = await startFixture({
    records: [sampleRecord({ callerKeyName: "Alpha" })],
  });

  const response = await request(
    service,
    `/api/export.csv?from=2025-02-01&to=2025-02-02&tz=UTC&token=${encodeURIComponent(service.token)}`,
  );

  expect(response.status).toBe(200);
  expect(response.headers["content-type"]).toContain("text/csv");
  expect(response.headers["content-disposition"]).toContain("key-usage.csv");
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.text.startsWith("﻿")).toBe(true);

  const lines = response.text.replace(/^﻿/, "").trimEnd().split("\r\n");
  expect(lines[0].split(",")).toHaveLength(11);
  expect(lines).toHaveLength(2);
  expect(lines[1].startsWith("Alpha,")).toBe(true);
});

test("options can be read, validated and persisted through the API", async () => {
  const { service, cacheDir } = await startFixture();

  const defaults = await request(service, `/api/options?token=${encodeURIComponent(service.token)}`);
  expect(defaults.status).toBe(200);
  const defaultOptions = JSON.parse(defaults.text);
  expect(defaultOptions.currency).toBe("cny");
  expect(defaultOptions.usdCny).toBe(0);
  expect(defaultOptions.includeAnonymous).toBe(true);
  expect(defaultOptions.pricing.source).toBe("magpie-catalog");

  const updated = await request(service, `/api/options?token=${encodeURIComponent(service.token)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ currency: "usd", usdCny: 7.0, includeAnonymous: true, pricing: { zeroCostProviders: ["freechan"] } }),
  });
  expect(updated.status).toBe(200);
  const updatedOptions = JSON.parse(updated.text);
  expect(updatedOptions.currency).toBe("usd");
  expect(updatedOptions.usdCny).toBe(7.0);
  expect(updatedOptions.includeAnonymous).toBe(true);
  expect(updatedOptions.pricing.zeroCostProviders).toEqual(["freechan"]);

  const persisted = JSON.parse(await fs.readFile(path.join(cacheDir, "options.json"), "utf8"));
  expect(persisted.currency).toBe("usd");

  const invalid = await request(service, `/api/options?token=${encodeURIComponent(service.token)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ currency: "eur" }),
  });
  expect(invalid.status).toBe(400);
  expect(typeof JSON.parse(invalid.text).error).toBe("string");
});

test("usage reports effective FX when usdCny is 0 and accepts saving 0 to follow fxrate.json", async () => {
  const magpieRoot = await fs.mkdtemp(path.join(os.tmpdir(), "key-usage-server-magpie-"));
  await fs.writeFile(
    path.join(magpieRoot, "models.json"),
    JSON.stringify({ deepseek: { models: { "fx-model": { cost: { input: 1, output: 0, cache_read: 0, cache_write: 0 } } } } }),
  );
  await fs.writeFile(path.join(magpieRoot, "fxrate.json"), JSON.stringify({ rate: 6.688, at: "2026-12-22T09:51:23+08:00" }));
  const catalog = createCatalogLoader({
    magpieCacheDir: magpieRoot,
    opencodeCacheDir: path.join(magpieRoot, "opencode"),
  });
  const { service } = await startFixture({
    records: [sampleRecord({ provider: "deepseek", model: "fx-model", in: 1000000, out: 0, cache_read: 0, cache_write: 0, cache_write_1h: 0 })],
    catalog,
  });
  const token = encodeURIComponent(service.token);
  const usage = async (query = "") =>
    JSON.parse((await request(service, `/api/usage?from=2025-02-01&to=2025-02-02&tz=UTC${query}&token=${token}`)).text);

  const automatic = await usage();
  expect(automatic.options).toEqual({
    currency: "cny",
    usdCny: 0,
    effectiveUsdCny: 6.688,
    usdCnySource: "magpie-fxrate",
    includeAnonymous: true,
  });
  expect(automatic.kpis.cost).toBeCloseTo(6.688, 10);

  const saved = await request(service, `/api/options?token=${token}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ usdCny: 0 }),
  });
  expect(saved.status).toBe(200);
  expect(JSON.parse(saved.text).usdCny).toBe(0);
  const afterSave = await usage("&currency=cny&usdCny=0&includeAnonymous=1");
  expect(afterSave.options.usdCny).toBe(0);
  expect(afterSave.options.effectiveUsdCny).toBe(6.688);
  expect(afterSave.options.usdCnySource).toBe("magpie-fxrate");

  const negative = await request(service, `/api/options?token=${token}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ usdCny: -1 }),
  });
  expect(negative.status).toBe(400);

  const explicit = await usage("&currency=cny&usdCny=7.2");
  expect(explicit.options.effectiveUsdCny).toBe(7.2);
  expect(explicit.options.usdCnySource).toBe("option");
  expect(explicit.kpis.cost).toBeCloseTo(7.2, 10);
});


async function startWithStoredOptions(stored) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "key-usage-options-"));
  const configDir = path.join(root, "config");
  const cacheDir = path.join(root, "cache");
  await fs.mkdir(configDir, { recursive: true });
  await fs.mkdir(cacheDir, { recursive: true });
  await fs.writeFile(path.join(configDir, "usage.jsonl"), "");
  if (stored !== undefined) {
    await fs.writeFile(path.join(cacheDir, "options.json"), JSON.stringify(stored, null, 2));
  }
  const catalog = createCatalogLoader({
    magpieCacheDir: path.join(root, "magpie-cache"),
    configDir,
    opencodeCacheDir: path.join(root, "opencode"),
  });
  const service = await startServer({
    port: 0,
    options: {},
    input: { directory: configDir },
    cacheDir,
    catalog,
  });
  running.push(service);
  return { service, cacheDir };
}

test("legacy unversioned options migrate once and preserve custom pricing", async () => {
  const legacy = {
    port: 3496,
    currency: "cny",
    usdCny: 7.3,
    includeAnonymous: false,
    pricing: {
      source: "magpie-catalog",
      zeroCostProviders: ["freechan"],
      providerMultipliers: { relay: 2 },
      customRates: {
        "my-model": {
          inputPer1M: 1,
          outputPer1M: 2,
          cacheReadPer1M: 0.1,
          cacheWrite5mPer1M: 1,
          cacheWrite1hPer1M: 2,
        },
      },
    },
  };
  const { service, cacheDir } = await startWithStoredOptions(legacy);
  const response = await request(service, "/api/options", { token: service.token });
  expect(response.status).toBe(200);
  const migrated = JSON.parse(response.text);
  expect(migrated.version).toBe(OPTIONS_VERSION);
  expect(migrated.usdCny).toBe(0);
  expect(migrated.includeAnonymous).toBe(true);
  expect(migrated.pricing).toEqual(legacy.pricing);
  const stored = JSON.parse(await fs.readFile(path.join(cacheDir, "options.json"), "utf8"));
  expect(stored).toEqual(migrated);
});

test("versioned options stay explicit across restarts", async () => {
  const explicit = {
    version: OPTIONS_VERSION,
    port: 3496,
    currency: "usd",
    usdCny: 7.3,
    includeAnonymous: false,
    pricing: {
      source: "magpie-catalog",
      zeroCostProviders: [],
      providerMultipliers: {},
      customRates: {},
    },
  };
  const { service, cacheDir } = await startWithStoredOptions(explicit);
  const response = await request(service, "/api/options", { token: service.token });
  const options = JSON.parse(response.text);
  expect(options.version).toBe(OPTIONS_VERSION);
  expect(options.currency).toBe("usd");
  expect(options.usdCny).toBe(7.3);
  expect(options.includeAnonymous).toBe(false);
  expect(options.port).toBe(3496);
  const stored = JSON.parse(await fs.readFile(path.join(cacheDir, "options.json"), "utf8"));
  expect(stored).toEqual(explicit);
});
