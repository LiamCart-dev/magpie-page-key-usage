import http from "node:http";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "./server.mjs";
import { DEFAULT_PORT } from "./config.mjs";

const UI_DIR = fileURLToPath(new URL("../ui/", import.meta.url));
const PAGE_DIR = fileURLToPath(new URL("../page/", import.meta.url));

const STATIC = new Map([
  ["/", { file: path.join(UI_DIR, "index.html"), type: "text/html; charset=utf-8", inject: true }],
  ["/index.html", { file: path.join(UI_DIR, "index.html"), type: "text/html; charset=utf-8", inject: true }],
  ["/app.mjs", { file: path.join(UI_DIR, "app.mjs"), type: "text/javascript; charset=utf-8" }],
  ["/state.mjs", { file: path.join(UI_DIR, "state.mjs"), type: "text/javascript; charset=utf-8" }],
  ["/bridge.js", { file: path.join(UI_DIR, "bridge.js"), type: "text/javascript; charset=utf-8" }],
  ["/styles.css", { file: path.join(UI_DIR, "styles.css"), type: "text/css; charset=utf-8" }],
  ["/icon.svg", { file: path.join(PAGE_DIR, "icon.svg"), type: "image/svg+xml" }],
]);

const UI_POLICY =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'";

function allowedHost(host, port) {
  const value = String(host || "").toLowerCase();
  return (
    value === `127.0.0.1:${port}` ||
    value === `localhost:${port}` ||
    value === `[::1]:${port}`
  );
}

function escapeAttribute(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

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

function proxyToBackend(req, res, backend) {
  const headers = { ...req.headers, host: `127.0.0.1:${backend.port}` };
  const upstream = http.request(
    {
      hostname: "127.0.0.1",
      port: backend.port,
      path: req.url,
      method: req.method,
      headers,
    },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
      upstreamRes.pipe(res);
    },
  );
  upstream.on("error", () => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    sendJson(res, 502, { error: "the local usage service is not answering" });
  });
  req.pipe(upstream);
}

async function serveStatic(req, res, entry, token, theme, lang) {
  let body = await fsp.readFile(entry.file);
  if (entry.inject) {
    body = Buffer.from(
      body
        .toString("utf8")
        .replaceAll("__MAGPIE_KEY_USAGE_TOKEN__", escapeAttribute(token))
        .replaceAll("__MAGPIE_KEY_USAGE_THEME__", theme)
        .replaceAll("__MAGPIE_KEY_USAGE_LANG__", lang),
    );
  }
  const headers = {
    "Content-Type": entry.type,
    "Content-Length": body.length,
    "Cache-Control": entry.inject ? "no-store" : "no-cache",
    "X-Content-Type-Options": "nosniff",
    "Access-Control-Allow-Origin": "*",
    "Referrer-Policy": "no-referrer",
  };
  if (entry.inject) {
    headers["Content-Security-Policy"] = UI_POLICY;
  }
  res.writeHead(200, headers);
  res.end(req.method === "HEAD" ? undefined : body);
}

export async function startUiServer({ port = DEFAULT_PORT, options = {}, input, cacheDir } = {}) {
  const backend = await startServer({ port: 0, options, input, cacheDir });
  const requestedPort = Number.isInteger(port) && port >= 0 && port <= 65535 ? port : DEFAULT_PORT;

  const server = http.createServer((req, res) => {
    void handle(req, res).catch((error) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      sendJson(res, 500, { error: error?.message || "key usage ui failed" });
    });
  });

  async function handle(req, res) {
    const boundPort = server.address().port;
    if (!allowedHost(req.headers.host, boundPort)) {
      sendJson(res, 403, { error: "invalid host" });
      return;
    }
    const url = new URL(req.url || "/", `http://${req.headers.host}`);
    if (url.pathname === "/health" || url.pathname.startsWith("/api/")) {
      proxyToBackend(req, res, backend);
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      sendJson(res, 405, { error: "method not allowed" });
      return;
    }
    const entry = STATIC.get(url.pathname);
    if (!entry) {
      sendJson(res, 404, { error: "not found" });
      return;
    }
    const theme = url.searchParams.get("theme") === "dark" ? "dark" : "light";
    const lang = String(url.searchParams.get("lang") || "zh").toLowerCase().startsWith("zh") ? "zh" : "en";
    await serveStatic(req, res, entry, backend.token, theme, lang);
  }

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, "127.0.0.1", resolve);
  });
  const boundPort = server.address().port;

  await fetch(`http://127.0.0.1:${backend.port}/api/options`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Magpie-Plugin-Token": backend.token,
    },
    body: JSON.stringify({ port: boundPort }),
  }).catch(() => {});

  return {
    port: boundPort,
    token: backend.token,
    server,
    backend,
    close: async () => {
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
      });
      await backend.close();
    },
  };
}
