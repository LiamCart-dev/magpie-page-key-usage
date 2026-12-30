import http from "node:http";
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import {
  PLUGIN_ID,
  DEFAULT_PORT,
  applyOptionsPatch,
  migrateOptions,
  normalizeOptions,
  parseIncludeAnonymous,
  resolveCacheDir,
  resolveConfigDir,
} from "./config.mjs";
import { UsageIndex } from "./indexer.mjs";
import { aggregateUsage, parseRange } from "./aggregate.mjs";
import { createCatalogLoader } from "./catalog-rates.mjs";

const MAX_BODY_BYTES = 1024 * 1024;

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function sendText(res, status, body, contentType, extraHeaders = {}) {
  res.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end(body);
}

function tokensEqual(given, expected) {
  const left = Buffer.from(String(given));
  const right = Buffer.from(String(expected));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function requestToken(req, url) {
  const header = req.headers["x-magpie-plugin-token"];
  if (typeof header === "string" && header) return header;
  return url.searchParams.get("token") || "";
}

function applyCors(req, res, port) {
  const origin = req.headers.origin;
  if (!origin) return;
  const allowed =
    origin === "null" ||
    origin === `http://127.0.0.1:${port}` ||
    origin === `http://localhost:${port}` ||
    origin === `http://[::1]:${port}`;
  if (!allowed) return;
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "X-Magpie-Plugin-Token, Content-Type");
  res.setHeader("Vary", "Origin");
}

function allowedHost(host, port) {
  const value = String(host || "").toLowerCase();
  return (
    value === `127.0.0.1:${port}` ||
    value === `localhost:${port}` ||
    value === `[::1]:${port}`
  );
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new RangeError("request body is too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readStoredOptions(cacheDir) {
  try {
    return JSON.parse(await fsp.readFile(path.join(cacheDir, "options.json"), "utf8"));
  } catch {
    return null;
  }
}

async function writeStoredOptions(cacheDir, options) {
  await fsp.mkdir(cacheDir, { recursive: true });
  await fsp.writeFile(path.join(cacheDir, "options.json"), JSON.stringify(options, null, 2));
}

async function readCallerKeys(configDir) {
  const keys = new Map();
  try {
    const parsed = JSON.parse(await fsp.readFile(path.join(configDir, "caller-keys.json"), "utf8"));
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (!item || typeof item !== "object") continue;
        const id = typeof item.id === "string" ? item.id.trim() : "";
        const name = typeof item.name === "string" ? item.name.trim() : "";
        if (id) keys.set(id, name || id);
      }
    }
  } catch {
    return keys;
  }
  return keys;
}

function csvCell(value) {
  const text = String(value ?? "");
  return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function csvReport(result) {
  const header = [
    "key",
    "calls",
    "input",
    "output",
    "cache_read",
    "cache_write_5m",
    "cache_write_1h",
    "total_tokens",
    "hit_rate",
    "cost",
    "errors",
  ];
  const lines = [header.join(",")];
  for (const key of result.keys) {
    lines.push(
      [
        csvCell(key.keyName),
        key.calls,
        key.input,
        key.output,
        key.cacheRead,
        key.cacheWrite5m,
        key.cacheWrite1h,
        key.totalTokens,
        key.hitRate.toFixed(4),
        key.cost.toFixed(6),
        key.errors,
      ].join(","),
    );
  }
  return `﻿${lines.join("\r\n")}\r\n`;
}

function queryOverrides(current, url) {
  const patch = {};
  if (url.searchParams.has("currency")) patch.currency = url.searchParams.get("currency");
  if (url.searchParams.has("usdCny")) patch.usdCny = Number(url.searchParams.get("usdCny"));
  if (url.searchParams.has("includeAnonymous")) {
    patch.includeAnonymous = parseIncludeAnonymous(url.searchParams.get("includeAnonymous"));
  }
  return applyOptionsPatch(current, patch);
}

export async function startServer({ port = DEFAULT_PORT, options = {}, input, cacheDir: cacheDirOverride, catalog: catalogOverride } = {}) {
  const configDir = resolveConfigDir(input);
  const cacheDir = cacheDirOverride || resolveCacheDir();
  const catalog = catalogOverride || createCatalogLoader({ configDir });
  const stored = await readStoredOptions(cacheDir);
  const migration = migrateOptions(stored);
  if (stored && migration.migrated) {
    await writeStoredOptions(cacheDir, migration.options);
  }
  let currentOptions = normalizeOptions({ ...migration.options, ...(options || {}) });
  const bindPort = Number.isInteger(port) && port >= 0 && port <= 65535 ? port : currentOptions.port;

  const indexer = new UsageIndex({ configDir, cacheDir });
  const token = crypto.randomBytes(24).toString("base64url");

  const server = http.createServer((req, res) => {
    void handle(req, res).catch((error) => {
      const status = error instanceof RangeError ? 400 : 500;
      sendJson(res, status, { error: error?.message || "key usage service failed" });
    });
  });

  async function handle(req, res) {
    const boundPort = server.address().port;
    applyCors(req, res, boundPort);

    if (!allowedHost(req.headers.host, boundPort)) {
      sendJson(res, 403, { error: "invalid host" });
      return;
    }

    const url = new URL(req.url || "/", `http://${req.headers.host}`);

    if (req.method === "OPTIONS" && url.pathname.startsWith("/api/")) {
      res.writeHead(204, { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      res.end();
      return;
    }

    if (url.pathname === "/health") {
      sendJson(res, 200, { ok: true, plugin: PLUGIN_ID });
      return;
    }

    if (!url.pathname.startsWith("/api/")) {
      sendJson(res, 404, { error: "not found" });
      return;
    }

    if (!tokensEqual(requestToken(req, url), token)) {
      sendJson(res, 401, { error: "missing or invalid token" });
      return;
    }

    if (url.pathname === "/api/options") {
      if (req.method === "GET") {
        sendJson(res, 200, currentOptions);
        return;
      }
      if (req.method === "POST") {
        const body = await readBody(req);
        let parsed;
        try {
          parsed = JSON.parse(body);
        } catch {
          throw new RangeError("request body must be JSON");
        }
        currentOptions = applyOptionsPatch(currentOptions, parsed);
        await writeStoredOptions(cacheDir, currentOptions);
        sendJson(res, 200, currentOptions);
        return;
      }
      sendJson(res, 405, { error: "method not allowed" });
      return;
    }

    if (url.pathname === "/api/usage" || url.pathname === "/api/export.csv") {
      if (req.method !== "GET") {
        sendJson(res, 405, { error: "method not allowed" });
        return;
      }
      const range = parseRange({
        from: url.searchParams.get("from") || undefined,
        to: url.searchParams.get("to") || undefined,
        tz: url.searchParams.get("tz") || undefined,
      });
      const requestOptions = queryOverrides(currentOptions, url);
      const scan = await indexer.scan();
      const buckets = indexer.bucketsInRange(range.fromMs, range.toMs);
      const callerKeys = await readCallerKeys(configDir);
      const result = aggregateUsage({ buckets, range, options: requestOptions, callerKeys, catalog });

      if (url.pathname === "/api/export.csv") {
        sendText(res, 200, csvReport(result), "text/csv; charset=utf-8", {
          "Content-Disposition": 'attachment; filename="key-usage.csv"',
        });
        return;
      }

      sendJson(res, 200, {
        ok: true,
        plugin: PLUGIN_ID,
        ...result,
        source: {
          path: indexer.sourcePath,
          ...scan,
          meta: indexer.cacheMeta(),
        },
      });
      return;
    }

    sendJson(res, 404, { error: "not found" });
  }

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(bindPort, "127.0.0.1", resolve);
  });
  const boundPort = server.address().port;

  return {
    port: boundPort,
    token,
    server,
    get options() {
      return currentOptions;
    },
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
      }),
  };
}
