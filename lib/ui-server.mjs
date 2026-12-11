import http from "node:http";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "./server.mjs";
import { DEFAULT_PORT, PLUGIN_ID } from "./config.mjs";

const UI_DIR = fileURLToPath(new URL("../ui/", import.meta.url));
const PAGE_DIR = fileURLToPath(new URL("../page/", import.meta.url));

const RETRY_ATTEMPTS = 16;
const RETRY_DELAY_MS = 100;
const TAKEOVER_DELAY_MS = 1000;
const PROBE_TIMEOUT_MS = 1200;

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

async function probeService(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const body = await res.json();
    if (!body || body.ok !== true || body.plugin !== PLUGIN_ID) return null;
    // The token stays with the copy that owns the port; a page is always
    // served by that copy, so the reusing host needs nothing from it.
    return { reused: true, plugin: body.plugin };
  } catch {
    return null;
  }
}

function portInUseError(port) {
  const error = new Error(`port ${port} is in use and not by ${PLUGIN_ID}`);
  error.code = "EADDRINUSE";
  error.port = port;
  return error;
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeIdleConnections?.();
  });
}

export async function startUiServer({
  port = DEFAULT_PORT,
  options = {},
  input,
  cacheDir,
  retryAttempts = RETRY_ATTEMPTS,
  retryDelayMs = RETRY_DELAY_MS,
  takeoverDelayMs = TAKEOVER_DELAY_MS,
} = {}) {
  const requestedPort = Number.isInteger(port) && port >= 0 && port <= 65535 ? port : DEFAULT_PORT;
  let backend = await startServer({ port: 0, options, input, cacheDir });
  let boundPort = requestedPort;
  let stopped = false;
  let takeoverTimer = null;
  let takeoverFront = null;
  let takeoverBackend = null;

  async function handle(req, res) {
    if (!allowedHost(req.headers.host, boundPort)) {
      sendJson(res, 403, { error: "invalid host" });
      return;
    }
    const url = new URL(req.url || "/", `http://${req.headers.host}`);
    if (url.pathname === "/health" || url.pathname.startsWith("/api/")) {
      if (!backend) {
        sendJson(res, 503, { error: "the local usage service is not answering yet" });
        return;
      }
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
    await serveStatic(req, res, entry, backend?.token || "", theme, lang);
  }

  function bindFront() {
    return new Promise((resolve, reject) => {
      const instance = http.createServer((req, res) => {
        void handle(req, res).catch((error) => {
          if (res.headersSent) {
            res.destroy();
            return;
          }
          sendJson(res, 500, { error: error?.message || "key usage ui failed" });
        });
      });
      const onError = (error) => {
        instance.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        instance.off("error", onError);
        resolve(instance);
      };
      instance.once("error", onError);
      instance.once("listening", onListening);
      instance.listen(requestedPort, "127.0.0.1");
    });
  }

  async function configureBackend(activeBackend, activePort) {
    await fetch(`http://127.0.0.1:${activeBackend.port}/api/options`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Magpie-Plugin-Token": activeBackend.token,
      },
      body: JSON.stringify({ port: activePort }),
    }).catch(() => {});
  }

  function reuse() {
    // The copy holding the port may be the host on its way out. Keep trying to
    // bind: while it lives the bind fails with EADDRINUSE, and once it lets go
    // this copy serves the page. The timer never keeps the process alive.
    const schedule = () => {
      if (stopped) return;
      takeoverTimer = setTimeout(async () => {
        takeoverTimer = null;
        if (stopped) return;
        let instance;
        try {
          instance = await bindFront();
        } catch (error) {
          if (error?.code === "EADDRINUSE") {
            schedule();
            return;
          }
          console.error(`[key-usage] could not take ${requestedPort} over: ${error?.message || error}`);
          return;
        }
        if (stopped) {
          await closeServer(instance);
          return;
        }
        let nextBackend;
        try {
          nextBackend = await startServer({ port: 0, options, input, cacheDir });
        } catch (error) {
          await closeServer(instance);
          console.error(`[key-usage] could not take ${requestedPort} over: ${error?.message || error}`);
          return;
        }
        if (stopped) {
          await nextBackend.close();
          await closeServer(instance);
          return;
        }
        takeoverFront = instance;
        takeoverBackend = nextBackend;
        boundPort = instance.address().port;
        backend = nextBackend;
        await configureBackend(nextBackend, boundPort);
      }, takeoverDelayMs);
      takeoverTimer.unref?.();
    };
    schedule();

    return {
      port: requestedPort,
      token: "",
      server: null,
      backend: null,
      reused: true,
      close: async () => {
        stopped = true;
        if (takeoverTimer) {
          clearTimeout(takeoverTimer);
          takeoverTimer = null;
        }
        const front = takeoverFront;
        const back = takeoverBackend;
        takeoverFront = null;
        takeoverBackend = null;
        backend = null;
        if (front) await closeServer(front);
        if (back) await back.close();
      },
    };
  }

  let server = null;
  if (requestedPort === 0) {
    server = await bindFront();
  } else {
    for (let attempt = 0; attempt < retryAttempts; attempt += 1) {
      try {
        server = await bindFront();
        break;
      } catch (error) {
        if (error?.code !== "EADDRINUSE") {
          await backend.close();
          throw error;
        }
        const running = await probeService(requestedPort);
        if (running) {
          await backend.close();
          backend = null;
          return reuse();
        }
        if (retryDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
        }
      }
    }
    if (!server) {
      const running = await probeService(requestedPort);
      await backend.close();
      backend = null;
      if (running) return reuse();
      throw portInUseError(requestedPort);
    }
  }
  boundPort = server.address().port;

  await configureBackend(backend, boundPort);

  return {
    port: boundPort,
    token: backend.token,
    server,
    backend,
    reused: false,
    close: async () => {
      stopped = true;
      await closeServer(server);
      if (backend) await backend.close();
    },
  };
}
