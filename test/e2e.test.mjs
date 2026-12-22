import { test, expect, beforeAll, afterAll } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startUiServer } from "../lib/ui-server.mjs";

const REPO = fileURLToPath(new URL("../", import.meta.url));
const PAGE_DIR = path.join(REPO, "page");
const TOKEN_PREFIX = ["e2e", "page", "token", "0123456789"].join("-");
const DAY_MS = 24 * 60 * 60 * 1000;

function pad2(value) {
  return String(value).padStart(2, "0");
}

function localDay(ms = Date.now()) {
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function addDays(ymd, days) {
  const [year, month, day] = ymd.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day) + days * DAY_MS);
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

function findChrome() {
  const candidates = [process.env.CHROME_PATH];
  candidates.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
  candidates.push("/usr/bin/google-chrome");
  candidates.push("/usr/bin/chromium");
  const cache = path.join(os.homedir(), "Library", "Caches", "ms-playwright");
  try {
    for (const entry of readdirSync(cache)) {
      if (entry.startsWith("chromium_headless_shell-")) {
        candidates.push(path.join(cache, entry, "chrome-headless-shell-mac-arm64", "chrome-headless-shell"));
        candidates.push(path.join(cache, entry, "chrome-headless-shell-mac-x64", "chrome-headless-shell"));
      }
    }
  } catch {
    // no playwright cache
  }
  return candidates.find((candidate) => candidate && existsSync(candidate)) || "";
}

const CHROME = findChrome();

function sampleRecords() {
  const today = localDay();
  const keys = [
    { id: "k1", name: "Alpha", provider: "anthropic", model: "claude-sonnet-4-5", status: 200, weight: 1 },
    { id: "k2", name: "Beta", provider: "freechan", model: "claude-sonnet-4-5", status: 200, weight: 1.4 },
    { id: "k3", name: '<img src=x onerror="window.__xss=1">', provider: "anthropic", model: "gpt-5", status: 200, weight: 0.7 },
    { id: "k4", name: "LongKeyNameOverTwentyFourCharactersXYZ", provider: "anthropic", model: "", status: 500, weight: 0.5 },
  ];
  const offsets = [0, -3, -6, -9];
  const records = [];
  for (const offset of offsets) {
    for (const key of keys) {
      if (offset === -3 && key.id !== "k1") continue;
      const calls = offset === 0 ? 2 : 1;
      const base = 6000 * key.weight;
      records.push({
        t: `${addDays(today, offset)}T12:0${Number(key.id.slice(1))}:00Z`,
        provider: key.provider,
        model: key.model,
        in: Math.round(base * calls),
        out: Math.round(base * 0.2 * calls),
        cache_read: Math.round(base * 1.6 * calls),
        cache_write: Math.round(base * 0.5 * calls),
        cache_write_1h: Math.round(base * 0.2 * calls),
        status: key.status,
        callerKeyId: key.id,
        callerKeyName: key.name,
        session: `s-${key.id}`,
        effort: "low",
      });
    }
  }
  return { today, keys, records };
}

function sampleRecord(overrides) {
  return {
    t: `${localDay()}T12:00:00Z`,
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    in: 0,
    out: 0,
    cache_read: 0,
    cache_write: 0,
    cache_write_1h: 0,
    status: 200,
    callerKeyId: "k1",
    callerKeyName: "Alpha",
    session: "s-k1",
    effort: "low",
    ...overrides,
  };
}

function mixedModelRecords() {
  const today = localDay();
  const keys = [
    { id: "k1", name: "Alpha" },
    { id: "k2", name: "Beta" },
  ];
  const records = [
    sampleRecord({
      t: `${today}T12:00:00Z`,
      callerKeyId: "k2",
      callerKeyName: "Beta",
      session: "s-k2",
      model: "claude-sonnet-4-5",
      in: 600,
      out: 200,
      cache_read: 400,
    }),
    sampleRecord({
      t: `${today}T12:01:00Z`,
      callerKeyId: "k2",
      callerKeyName: "Beta",
      session: "s-k2",
      model: "claude-sonnet-4-5",
      in: 600,
      out: 200,
      cache_read: 400,
    }),
    sampleRecord({
      t: `${today}T12:02:00Z`,
      provider: "freechan",
      model: "gpt-free",
      in: 300,
      out: 100,
      cache_read: 400,
    }),
    sampleRecord({ t: `${today}T12:03:00Z`, model: "broken-model", status: 500 }),
    sampleRecord({ t: `${today}T12:04:00Z`, model: "broken-model", status: 500 }),
    sampleRecord({ t: `${today}T12:05:00Z`, model: "broken-model", status: 500 }),
  ];
  return { today, keys, records };
}

function allZeroTokenRecords() {
  const today = localDay();
  const keys = [{ id: "k1", name: "Alpha" }];
  const records = [0, 1, 2].map((index) =>
    sampleRecord({
      t: `${today}T12:0${index}:00Z`,
      model: "broken-model",
      status: 500,
    }),
  );
  return { today, keys, records };
}

function issue22Records() {
  const today = localDay();
  const keys = [{ id: "k1", name: "Alpha" }];
  const records = [
    sampleRecord({
      t: `${today}T12:10:00Z`,
      callerKeyId: "",
      callerKeyName: "",
      session: "",
      in: 1000,
      out: 200,
      cache_read: 20000,
      cache_write: 500,
      cache_write_1h: 0,
    }),
    sampleRecord({
      t: `${today}T12:11:00Z`,
      callerKeyId: "k1",
      callerKeyName: "Alpha",
      session: "s-k1",
      in: 300,
      out: 100,
      cache_read: 400,
      cache_write: 0,
      cache_write_1h: 0,
    }),
  ];
  return { today, keys, records };
}

function auditInPage() {
  function parseColor(text) {
    if (!text) return null;
    const value = String(text).trim().toLowerCase();
    if (value === "transparent") return { r: 0, g: 0, b: 0, a: 0 };
    if (value.startsWith("#")) {
      let hex = value.slice(1);
      if (hex.length === 3) hex = hex.split("").map((part) => part + part).join("");
      if (hex.length === 6) {
        return {
          r: parseInt(hex.slice(0, 2), 16),
          g: parseInt(hex.slice(2, 4), 16),
          b: parseInt(hex.slice(4, 6), 16),
          a: 1,
        };
      }
    }
    let match = value.match(/^rgba?\(([^)]+)\)$/);
    if (match) {
      const parts = match[1].split(/[\s,/]+/).filter(Boolean).map(Number);
      if (parts.length >= 3 && parts.every((part) => Number.isFinite(part))) {
        return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
      }
    }
    match = value.match(/^color\(srgb\s+([^/)]+)(?:\s*\/\s*([^)]+))?\)$/);
    if (match) {
      const parts = match[1].trim().split(/\s+/).map(Number);
      const alpha = match[2] === undefined ? 1 : Number(match[2]);
      if (parts.length === 3 && parts.every((part) => Number.isFinite(part)) && Number.isFinite(alpha)) {
        return { r: parts[0] * 255, g: parts[1] * 255, b: parts[2] * 255, a: alpha };
      }
    }
    return null;
  }

  function over(bottom, top) {
    const alpha = top.a + bottom.a * (1 - top.a);
    if (alpha <= 0) return { r: 0, g: 0, b: 0, a: 0 };
    return {
      r: (top.r * top.a + bottom.r * bottom.a * (1 - top.a)) / alpha,
      g: (top.g * top.a + bottom.g * bottom.a * (1 - top.a)) / alpha,
      b: (top.b * top.a + bottom.b * bottom.a * (1 - top.a)) / alpha,
      a: alpha,
    };
  }

  function linear(channel) {
    const value = Math.max(0, Math.min(255, channel)) / 255;
    return value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
  }

  function luminance(color) {
    return 0.2126 * linear(color.r) + 0.7152 * linear(color.g) + 0.0722 * linear(color.b);
  }

  function contrastRatio(left, right) {
    const a = luminance(left);
    const b = luminance(right);
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  }

  function isVisible(element) {
    if (element.closest("[hidden]")) return false;
    if (typeof element.checkVisibility === "function") {
      return element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
    }
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
    return element.getClientRects().length > 0;
  }

  function describe(element) {
    let label = element.tagName.toLowerCase();
    if (element.id) label += "#" + element.id;
    if (element.classList.length) label += "." + Array.from(element.classList).join(".");
    const text = (element.textContent || "").replace(/\s+/g, " ").trim().slice(0, 36);
    return text ? label + " [" + text + "]" : label;
  }

  function backgroundAt(element) {
    const chain = [];
    for (let node = element; node && node.nodeType === 1; node = node.parentElement) chain.push(node);
    chain.reverse();
    let color = { r: 255, g: 255, b: 255, a: 1 };
    for (const node of chain) {
      const parsed = parseColor(getComputedStyle(node).backgroundColor);
      if (parsed && parsed.a > 0) color = over(color, parsed);
    }
    return color;
  }

  const violations = [];
  let checked = 0;
  for (const element of document.querySelectorAll("body *")) {
    if (!isVisible(element)) continue;
    if (element.disabled || element.closest("button:disabled, input:disabled, select:disabled, textarea:disabled")) continue;
    if (element.getAttribute("aria-hidden") === "true") continue;
    let hasText = false;
    for (const child of element.childNodes) {
      if (child.nodeType === 3 && child.nodeValue.trim()) {
        hasText = true;
        break;
      }
    }
    if (!hasText) continue;
    const style = getComputedStyle(element);
    const foreground = parseColor(style.color);
    if (!foreground) continue;
    const background = backgroundAt(element);
    const effective = over(background, foreground);
    const ratio = contrastRatio(effective, background);
    const size = parseFloat(style.fontSize) || 12;
    const weight = Number(style.fontWeight) || 400;
    const large = size >= 24 || (size >= 18.66 && weight >= 700);
    const required = large ? 3 : 4.5;
    checked += 1;
    if (ratio + 0.005 < required) {
      violations.push({
        element: describe(element),
        ratio: Number(ratio.toFixed(2)),
        required,
        foreground: style.color,
        background: "rgb(" + Math.round(background.r) + ", " + Math.round(background.g) + ", " + Math.round(background.b) + ")",
      });
    }
  }

  const viewportWidth = document.documentElement.clientWidth;
  const scrollWidth = Math.max(document.documentElement.scrollWidth, document.body ? document.body.scrollWidth : 0);
  const overflow = [];
  if (scrollWidth > viewportWidth) {
    overflow.push({ element: "document", left: 0, right: scrollWidth });
  }
  for (const element of document.querySelectorAll("body *")) {
    if (element.closest(".table-wrap")) continue;
    if (!isVisible(element)) continue;
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    if (rect.left < -0.5 || rect.right > viewportWidth + 0.5) {
      overflow.push({
        element: describe(element),
        left: Math.round(rect.left),
        right: Math.round(rect.right),
      });
    }
  }

  return {
    viewportWidth,
    scrollWidth,
    checked,
    overflow,
    violations,
    theme: document.documentElement.dataset.theme,
  };
}

async function auditPage(page) {
  return page.evaluate(`(${auditInPage.toString()})()`);
}

function pngDimensions(data) {
  expect(data.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
}

async function startFixture(custom = null) {
  const { today, keys, records } = custom || sampleRecords();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "key-usage-e2e-"));
  const configDir = path.join(root, "config");
  const cacheDir = path.join(root, "cache");
  const downloadDir = path.join(root, "downloads");
  await fs.mkdir(configDir, { recursive: true });
  await fs.mkdir(downloadDir, { recursive: true });
  await fs.writeFile(path.join(configDir, "usage.jsonl"), records.map((record) => `${JSON.stringify(record)}\n`).join(""));
  await fs.writeFile(path.join(configDir, "caller-keys.json"), JSON.stringify(keys.map(({ id, name }) => ({ id, name }))));
  const service = await startUiServer({ port: 0, input: { directory: configDir }, cacheDir });
  return { root, configDir, cacheDir, downloadDir, service, today, keys };
}

function bridgeScript(service, port, dark = false) {
  const serviceValue = service === "web" ? "_magpie/service/" : "";
  return `(() => {
  const theme = { dark: ${dark ? "true" : "false"}, lang: "zh", tokens: {}, wall: false };
  window.magpie = {
    theme,
    context: {},
    service: ${JSON.stringify(serviceValue)},
    visible: true,
    onTheme() {},
    onVisibility() {},
    options: {
      get: async () => ({ port: ${port} }),
      set: async (value) => { window.__savedOptions = value; return value; },
    },
    ready: Promise.resolve(theme),
  };
})();`;
}

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
};

function send(res, status, body, headers = {}) {
  res.writeHead(status, headers);
  res.end(body);
}

async function startFakeMagpie({ servicePort, mode, dark = false }) {
  const state = { failApi: false };
  const root = `/_magpie/plugin/${TOKEN_PREFIX}`;
  const serviceRoot = `${root}/_magpie/service`;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host}`);
    const hostPort = server.address().port;

    if (url.pathname === "/favicon.ico") {
      send(res, 204, "");
      return;
    }

    if (url.pathname === `${root}/_magpie/bridge.js`) {
      send(res, 200, bridgeScript(mode, servicePort, dark), {
        "Content-Type": "text/javascript; charset=utf-8",
        "Cache-Control": "no-cache",
      });
      return;
    }

    if (url.pathname === `${root}/index.html` || url.pathname === `${root}/boot.js` || url.pathname === `${root}/icon.svg`) {
      const name = url.pathname.slice(root.length + 1);
      const body = await fs.readFile(path.join(PAGE_DIR, name));
      const pageRoot = `http://127.0.0.1:${hostPort}${root}/`;
      const csp = [
        "sandbox allow-scripts",
        "default-src 'none'",
        `script-src ${pageRoot}`,
        `style-src ${pageRoot} 'unsafe-inline'`,
        `img-src ${pageRoot} data:`,
        "connect-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
      ].join("; ");
      send(res, 200, body, {
        "Content-Type": CONTENT_TYPES[path.extname(name)] || "application/octet-stream",
        "Content-Security-Policy": csp,
        "Cache-Control": "no-cache",
        "X-Content-Type-Options": "nosniff",
      });
      return;
    }

    if (mode === "web" && url.pathname.startsWith(`${serviceRoot}/`)) {
      const rest = url.pathname.slice(serviceRoot.length) || "/";
      if (state.failApi && rest.startsWith("/api/") && req.method !== "OPTIONS") {
        const body = JSON.stringify({ error: "simulated outage" });
        send(res, 502, body, {
          "Content-Type": "application/json; charset=utf-8",
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "no-store",
        });
        return;
      }
      const upstream = http.request(
        {
          hostname: "127.0.0.1",
          port: servicePort,
          path: `${rest}${url.search}`,
          method: req.method,
          headers: { ...req.headers, host: `127.0.0.1:${servicePort}` },
        },
        (upstreamRes) => {
          const headers = { ...upstreamRes.headers };
          delete headers["set-cookie"];
          const ownRoot = `http://127.0.0.1:${hostPort}${serviceRoot}/`;
          const policies = [].concat(upstreamRes.headers["content-security-policy"] || []);
          if (policies.length) {
            headers["content-security-policy"] = policies.map((policy) => policy.replaceAll("'self'", ownRoot));
          }
          const sandbox = "sandbox allow-scripts; frame-ancestors 'self'";
          headers["content-security-policy"] = [].concat(headers["content-security-policy"] || [], sandbox);
          headers["referrer-policy"] = "no-referrer";
          res.writeHead(upstreamRes.statusCode, headers);
          upstreamRes.pipe(res);
        },
      );
      upstream.on("error", () => {
        if (res.headersSent) res.destroy();
        else send(res, 502, JSON.stringify({ error: "upstream unavailable" }), { "Content-Type": "application/json" });
      });
      req.pipe(upstream);
      return;
    }

    send(res, 404, "not found");
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    state,
    port: server.address().port,
    pageUrl: `http://127.0.0.1:${server.address().port}${root}/index.html`,
    servicePath: `${serviceRoot}/`,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
      }),
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class CdpPage {
  constructor(browser, sessionId) {
    this.browser = browser;
    this.sessionId = sessionId;
  }

  send(method, params = {}) {
    return this.browser.send(method, params, this.sessionId);
  }

  async enable() {
    await this.send("Page.enable");
    await this.send("Runtime.enable");
    await this.send("Network.enable");
  }

  async viewport(width, height) {
    await this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  }

  async evaluate(expression) {
    const result = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    }
    return result.result.value;
  }

  async waitFor(expression, { timeout = 15000, interval = 80, label = expression } = {}) {
    const started = Date.now();
    let lastError = null;
    while (Date.now() - started < timeout) {
      try {
        const value = await this.evaluate(expression);
        if (value) return value;
      } catch (error) {
        lastError = error;
      }
      await sleep(interval);
    }
    throw new Error(`timed out waiting for ${label}${lastError ? ` (${lastError.message})` : ""}`);
  }

  async goto(url) {
    await this.send("Page.navigate", { url });
    await this.waitFor("document.readyState === 'complete'", { timeout: 20000, label: `load ${url}` });
  }

  async click(selector) {
    const clicked = await this.evaluate(
      `(() => { const element = document.querySelector(${JSON.stringify(selector)}); if (!element) return false; element.click(); return true; })()`,
    );
    if (!clicked) throw new Error(`no element for ${selector}`);
  }

  async screenshot(filePath) {
    const { data } = await this.send("Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
      captureBeyondViewport: false,
    });
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, Buffer.from(data, "base64"));
  }

  async close() {
    await this.browser.send("Target.closeTarget", { targetId: this.targetId });
  }
}

class CdpBrowser {
  constructor(child, socket) {
    this.child = child;
    this.socket = socket;
    this.nextId = 0;
    this.pending = new Map();
    this.listeners = new Set();
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const entry = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) entry.reject(new Error(message.error.message || JSON.stringify(message.error)));
        else entry.resolve(message.result);
        return;
      }
      if (message.method) {
        for (const listener of this.listeners) listener(message.method, message.params || {}, message.sessionId);
      }
    });
  }

  static async launch() {
    const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), "key-usage-chrome-"));
    const headlessShell = /headless-shell/.test(CHROME);
    const args = [
      ...(headlessShell ? ["--headless"] : ["--headless=new"]),
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--hide-scrollbars",
      "--window-size=1440,900",
      "about:blank",
    ];
    const child = spawn(CHROME, args, { stdio: ["ignore", "ignore", "pipe"] });
    const wsUrl = await new Promise((resolve, reject) => {
      let buffer = "";
      const timer = setTimeout(() => reject(new Error(`chrome did not expose DevTools: ${buffer}`)), 20000);
      child.stderr.on("data", (chunk) => {
        buffer += chunk.toString();
        const match = buffer.match(/DevTools listening on (ws:\/\/\S+)/);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`chrome exited with ${code}: ${buffer}`));
      });
    });
    const socket = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      socket.addEventListener("open", resolve, { once: true });
      socket.addEventListener("error", () => reject(new Error("DevTools socket failed")), { once: true });
    });
    const browser = new CdpBrowser(child, socket);
    browser.userDataDir = userDataDir;
    return browser;
  }

  send(method, params = {}, sessionId) {
    const id = ++this.nextId;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    this.socket.send(JSON.stringify(payload));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
  }

  onEvent(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async newPage() {
    const { targetId } = await this.send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true });
    const page = new CdpPage(this, sessionId);
    page.targetId = targetId;
    await page.enable();
    return page;
  }

  async setDownloads(downloadPath) {
    await this.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath, eventsEnabled: true });
  }

  async close() {
    try {
      await this.send("Browser.close");
    } catch {
      // the browser may already be gone
    }
    this.child.kill();
    await fs.rm(this.userDataDir, { recursive: true, force: true }).catch(() => {});
  }
}

let browser = null;

beforeAll(async () => {
  if (!CHROME) return;
  browser = await CdpBrowser.launch();
}, 60000);

afterAll(async () => {
  if (browser) await browser.close();
});

const e2eTest = CHROME ? test : test.skip;

e2eTest("1440x900 desktop flow: render, filter, rank, select, pricing and CSV", async () => {
  const fixture = await startFixture();
  const host = await startFakeMagpie({ servicePort: fixture.service.port, mode: "desktop" });
  const page = await browser.newPage();
  const failures = [];
  const off = browser.onEvent((method, params, sessionId) => {
    if (sessionId !== page.sessionId) return;
    if (method === "Network.responseReceived" && params.response.status >= 400) {
      failures.push(`${params.response.status} ${params.response.url}`);
    }
    if (method === "Network.loadingFailed") failures.push(`failed ${params.errorText}`);
    if (method === "Runtime.exceptionThrown") {
      failures.push(`exception ${params.exceptionDetails?.exception?.description || params.exceptionDetails?.text}`);
    }
  });
  try {
    await page.viewport(1440, 900);
    await page.goto(host.pageUrl);
    await page.waitFor("document.body?.dataset.state === 'ready'", { timeout: 20000, label: "desktop dashboard ready" });
    expect(await page.evaluate("location.hostname")).toBe("localhost");

    const snapshot = await page.evaluate(`(() => ({
      title: document.title,
      kpis: document.querySelectorAll("#kpi-grid .kpi").length,
      bars: document.querySelectorAll("#rank-bars .bar-row").length,
      modelBars: [...document.querySelectorAll("#model-rank-bars .bar-row .bar-name-text")].map((element) => element.textContent),
      modelHeaders: document.querySelectorAll("#model-detail-table thead th").length,
      modelRows: document.querySelectorAll("#model-detail-body tr").length,
      modelFoot: document.querySelector("#model-detail-foot")?.textContent || "",
      modelNames: [...document.querySelectorAll("#model-detail-body .key-name")].map((element) => element.textContent),
      modelMetrics: document.querySelectorAll("#model-rank-metrics button").length,
      sectionOrder: [...document.querySelectorAll(".section")].map((section) => section.dataset.slot),
      headers: document.querySelectorAll("#detail-table thead th").length,
      rows: document.querySelectorAll("#detail-body tr").length,
      foot: document.querySelector("#detail-foot")?.textContent || "",
      heatHeaders: document.querySelectorAll("#heat-table thead th").length,
      heatRows: document.querySelectorAll("#heat-table tbody tr").length,
      diagnostics: document.querySelectorAll(".diag-card").length,
      keyTexts: [...document.querySelectorAll("#detail-body .key-name")].map((element) => element.textContent),
      xss: window.__xss,
      injectedImages: document.querySelectorAll('img[src="x"]').length,
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }))()`);
    expect(snapshot.title).toBe("Key 用量分析");
    expect(snapshot.kpis).toBe(4);
    expect(snapshot.bars).toBe(4);
    expect(snapshot.sectionOrder).toEqual(["ranking", "table", "model-comparison", "heat", "diagnostics"]);
    expect(snapshot.modelMetrics).toBe(6);
    expect(snapshot.modelHeaders).toBe(13);
    expect(snapshot.modelRows).toBe(3);
    expect(snapshot.modelFoot).toContain("合计（3 个模型）");
    expect(snapshot.modelNames).toEqual(["claude-sonnet-4-5", "gpt-5", "(未知模型)"]);
    expect(snapshot.modelBars).toEqual(snapshot.modelNames);
    expect(snapshot.modelNames.every((name) => name.trim().length > 0)).toBe(true);
    expect(snapshot.headers).toBe(11);
    expect(snapshot.rows).toBe(4);
    expect(snapshot.foot).toContain("合计（4 个 Key）");
    expect(snapshot.heatHeaders).toBeGreaterThan(1);
    expect(snapshot.heatRows).toBe(4);
    expect(snapshot.diagnostics).toBe(6);
    expect(snapshot.keyTexts).toContain('<img src=x onerror="window.__xss=1">');
    expect(snapshot.xss).toBeUndefined();
    expect(snapshot.injectedImages).toBe(0);
    expect(snapshot.scrollWidth).toBeLessThanOrEqual(snapshot.innerWidth);

    const targetDay = addDays(fixture.today, -3);
    await page.evaluate(`(() => {
      const from = document.querySelector("#date-from");
      const to = document.querySelector("#date-to");
      from.value = ${JSON.stringify(targetDay)};
      to.value = ${JSON.stringify(targetDay)};
      to.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    await page.waitFor(`document.querySelector("#meta-line").textContent.includes(${JSON.stringify(targetDay)})`, {
      label: "custom range response",
    });
    const filtered = await page.evaluate(`(() => ({
      rows: document.querySelectorAll("#detail-body tr").length,
      names: [...document.querySelectorAll("#detail-body .key-name")].map((element) => element.textContent),
      presetActive: [...document.querySelectorAll("#range-presets button[aria-pressed='true']")].length,
      modelRows: document.querySelectorAll("#model-detail-body tr").length,
      modelNames: [...document.querySelectorAll("#model-detail-body .key-name")].map((element) => element.textContent),
      modelFoot: document.querySelector("#model-detail-foot")?.textContent || "",
    }))()`);
    expect(filtered.rows).toBe(1);
    expect(filtered.names).toEqual(["Alpha"]);
    expect(filtered.presetActive).toBe(0);
    expect(filtered.modelRows).toBe(1);
    expect(filtered.modelNames).toEqual(["claude-sonnet-4-5"]);
    expect(filtered.modelFoot).toContain("合计（1 个模型）");

    await page.click('#range-presets button[data-preset="all"]');
    await page.waitFor("document.querySelector('#active-chips').textContent.includes('4 个活跃 Key')", { label: "all preset restored" });
    expect(await page.evaluate("document.querySelectorAll('#model-detail-body tr').length")).toBe(3);

    for (const metric of ["totalTokens", "cost", "input", "output", "calls", "hitRate"]) {
      await page.click(`#rank-metrics button[data-metric="${metric}"]`);
      const pressed = await page.evaluate(`document.querySelector('#rank-metrics button[data-metric="${metric}"]').getAttribute('aria-pressed')`);
      expect(pressed).toBe("true");
      expect(await page.evaluate("document.querySelectorAll('#rank-bars .bar-row').length")).toBe(4);
    }

    for (const metric of ["cost", "totalTokens", "calls", "avgCostPerCall", "costShare", "hitRate"]) {
      await page.click(`#model-rank-metrics button[data-metric="${metric}"]`);
      const pressed = await page.evaluate(`document.querySelector('#model-rank-metrics button[data-metric="${metric}"]').getAttribute('aria-pressed')`);
      expect(pressed).toBe("true");
      expect(await page.evaluate("document.querySelectorAll('#model-rank-bars .bar-row').length")).toBe(3);
    }
    expect(await page.evaluate("document.querySelectorAll('#model-rank-metrics button[aria-pressed=\"true\"]').length")).toBe(1);
    await page.click('#model-rank-metrics button[data-metric="calls"]');
    expect(await page.evaluate("document.querySelector('#model-rank-bars .bar-row .bar-name-text').textContent")).toBe("claude-sonnet-4-5");
    await page.click('#model-rank-metrics button[data-metric="cost"]');

    await page.click('#model-detail-table thead th[data-column="cost"]');
    const costAsc = await page.evaluate(`(() => ({
      sort: document.querySelector('#model-detail-table thead th[data-column="cost"]').getAttribute("aria-sort"),
      first: document.querySelector("#model-detail-body .key-name")?.textContent,
    }))()`);
    expect(costAsc.sort).toBe("ascending");
    expect(costAsc.first).toBe("(未知模型)");
    await page.click('#model-detail-table thead th[data-column="cost"]');
    const costDesc = await page.evaluate(`(() => ({
      sort: document.querySelector('#model-detail-table thead th[data-column="cost"]').getAttribute("aria-sort"),
      first: document.querySelector("#model-detail-body .key-name")?.textContent,
    }))()`);
    expect(costDesc.sort).toBe("descending");
    expect(costDesc.first).toBe("claude-sonnet-4-5");
    await page.click('#model-detail-table thead th[data-column="model"]');
    expect(await page.evaluate(`document.querySelector('#model-detail-table thead th[data-column="model"]').getAttribute("aria-sort")`)).toBe("ascending");
    expect(await page.evaluate("document.querySelectorAll('#model-detail-body tr').length")).toBe(3);
    await page.click('#model-detail-table thead th[data-column="cost"]');

    await page.click('#rank-metrics button[data-metric="cost"]');
    const firstKeyName = await page.evaluate("document.querySelector('#rank-bars .bar-row .bar-name-text').textContent");
    await page.click("#rank-bars .bar-row");
    await page.waitFor("document.querySelector('.chip') !== null", { label: "selected key chip" });
    const selected = await page.evaluate(`(() => ({
      rows: document.querySelectorAll("#detail-body tr").length,
      heatRows: document.querySelectorAll("#heat-table tbody tr").length,
      diagnostics: document.querySelectorAll(".diag-card").length,
      title: document.querySelector(".diag-title")?.textContent,
      modelRows: document.querySelectorAll("#model-detail-body tr").length,
      modelSub: document.querySelector("#model-sub")?.textContent || "",
    }))()`);
    expect(selected.rows).toBe(1);
    expect(selected.heatRows).toBe(1);
    expect(selected.diagnostics).toBe(4);
    expect(selected.title).toBe(firstKeyName);
    expect(selected.modelRows).toBe(1);
    expect(selected.modelSub).toContain(`已按 Key「${firstKeyName}」过滤`);

    await page.click(".chip-remove");
    await page.waitFor("document.querySelector('.chip') === null", { label: "chip cleared" });
    expect(await page.evaluate("document.querySelectorAll('#detail-body tr').length")).toBe(4);
    expect(await page.evaluate("document.querySelectorAll('.diag-card').length")).toBe(6);
    expect(await page.evaluate("document.querySelectorAll('#model-detail-body tr').length")).toBe(3);

    await page.click("#btn-pricing");
    await page.waitFor("document.querySelector('#pricing-drawer').hidden === false && document.querySelector('#opt-fx').value !== ''", {
      label: "pricing drawer open",
    });
    await page.evaluate(`(() => {
      document.querySelector("#opt-fx").value = "7.5";
      document.querySelector("#opt-anon").value = "show";
      document.querySelector("#opt-zero").value = "freechan";
      document.querySelector("#opt-mult").value = JSON.stringify({ anthropic: 2 }, null, 2);
      document.querySelector("#opt-rates").value = "{}";
    })()`);
    await page.click("#btn-save-options");
    await page.waitFor("document.querySelector('#pricing-status').textContent === '已保存'", { label: "options saved" });

    const persisted = await fetch(`http://127.0.0.1:${fixture.service.port}/api/options`, {
      headers: { "X-Magpie-Plugin-Token": fixture.service.token },
    }).then((response) => response.json());
    expect(persisted.currency).toBe("cny");
    expect(persisted.usdCny).toBe(7.5);
    expect(persisted.includeAnonymous).toBe(true);
    expect(persisted.pricing.zeroCostProviders).toEqual(["freechan"]);
    expect(persisted.pricing.providerMultipliers).toEqual({ anthropic: 2 });

    await page.waitFor(`(() => {
      const row = [...document.querySelectorAll("#detail-body tr")].find((item) => item.textContent.includes("Beta"));
      return row && row.children[9].textContent.includes("0.00");
    })()`, { label: "zero-cost provider recalculated" });
    expect(await page.evaluate(`(() => {
      const row = [...document.querySelectorAll("#detail-body tr")].find((item) => item.textContent.includes("Alpha"));
      return row.children[9].textContent;
    })()`)).toMatch(/^¥\d/);
    const alphaCost = await page.evaluate(`(() => {
      const row = [...document.querySelectorAll("#detail-body tr")].find((item) => item.textContent.includes("Alpha"));
      return Number(row.children[9].textContent.replace(/[^0-9.]/g, ""));
    })()`);
    expect(alphaCost).toBeGreaterThan(3.5);

    await page.click('#currency-switch button[data-currency="usd"]');
    await page.waitFor(`(() => {
      const row = [...document.querySelectorAll("#detail-body tr")].find((item) => item.textContent.includes("Alpha"));
      return row && row.children[9].textContent.startsWith("$");
    })()`, { label: "USD currency switch" });
    expect(await page.evaluate("document.querySelectorAll('#currency-switch button[aria-pressed=\"true\"]')[0].dataset.currency")).toBe("usd");
    const modelCurrency = await page.evaluate(`(() => {
      const row = document.querySelector("#model-detail-body tr");
      return { cost: row.children[2].textContent, avg: row.children[4].textContent, share: row.children[3].textContent };
    })()`);
    expect(modelCurrency.cost.startsWith("$")).toBe(true);
    expect(modelCurrency.avg.startsWith("$")).toBe(true);
    expect(modelCurrency.avg).toMatch(/^\$\d+\.\d{4}$/);
    expect(modelCurrency.share).toMatch(/^\d+\.\d%$/);

    await browser.setDownloads(fixture.downloadDir);
    await page.click("#btn-csv");
    let csvPath = "";
    for (let attempt = 0; attempt < 60 && !csvPath; attempt += 1) {
      const files = await fs.readdir(fixture.downloadDir);
      const csv = files.find((name) => name.endsWith(".csv"));
      if (csv) csvPath = path.join(fixture.downloadDir, csv);
      if (!csvPath) await sleep(100);
    }
    expect(csvPath).not.toBe("");
    const csv = await fs.readFile(csvPath, "utf8");
    expect(csv.startsWith("﻿")).toBe(true);
    expect(csv.replace(/^﻿/, "").split("\r\n")[0].split(",")).toHaveLength(11);

    expect(failures).toEqual([]);
  } finally {
    off();
    await page.close();
    await host.close();
    await fixture.service.close();
    await fs.rm(fixture.root, { recursive: true, force: true }).catch(() => {});
  }
}, 120000);

e2eTest("issue-22: anonymous default, zero FX persistence, in+out KPI and light/dark audit screenshots", async () => {
  const magpieRoot = await fs.mkdtemp(path.join(os.tmpdir(), "key-usage-e2e-magpie-"));
  await fs.writeFile(
    path.join(magpieRoot, "fxrate.json"),
    JSON.stringify({ rate: 6.71205, at: "2026-12-22T09:51:23+08:00" }),
  );
  const previousMagpieCache = process.env.MAGPIE_CACHE_DIR;
  process.env.MAGPIE_CACHE_DIR = magpieRoot;
  let fixture;
  try {
    fixture = await startFixture(issue22Records());
  } finally {
    if (previousMagpieCache === undefined) delete process.env.MAGPIE_CACHE_DIR;
    else process.env.MAGPIE_CACHE_DIR = previousMagpieCache;
  }
  const host = await startFakeMagpie({ servicePort: fixture.service.port, mode: "desktop" });
  let darkHost = null;
  const page = await browser.newPage();
  const failures = [];
  const usageRequests = [];
  const off = browser.onEvent((method, params, sessionId) => {
    if (sessionId !== page.sessionId) return;
    if (method === "Network.requestWillBeSent" && params.request?.url?.includes("/api/usage")) {
      usageRequests.push(params.request.url);
    }
    if (method === "Network.responseReceived" && params.response.status >= 400) {
      failures.push(`${params.response.status} ${params.response.url}`);
    }
    if (method === "Network.loadingFailed") failures.push(`failed ${params.errorText}`);
    if (method === "Runtime.exceptionThrown") {
      failures.push(`exception ${params.exceptionDetails?.exception?.description || params.exceptionDetails?.text}`);
    }
  });
  try {
    await page.viewport(1440, 900);
    await page.goto(host.pageUrl);
    await page.waitFor("document.body?.dataset.state === 'ready'", { timeout: 20000, label: "issue-22 dashboard ready" });
    expect(await page.evaluate("document.documentElement.dataset.theme")).toBe("light");

    const initial = await page.evaluate(`(() => ({
      anonButtons: [...document.querySelectorAll("#anon-switch button")].map((button) => ({
        anon: button.dataset.anon,
        pressed: button.getAttribute("aria-pressed"),
        text: button.textContent,
      })),
      kpis: [...document.querySelectorAll("#kpi-grid .kpi")].map((card) => ({
        label: card.querySelector(".kpi-label")?.textContent || "",
        value: card.querySelector(".kpi-value")?.textContent || "",
        sub: card.querySelector(".kpi-sub")?.textContent || "",
      })),
      rows: [...document.querySelectorAll("#detail-body tr")].map((row) => ({
        name: row.querySelector(".key-name")?.textContent || "",
        calls: row.children[1]?.textContent || "",
        input: row.children[2]?.textContent || "",
        output: row.children[3]?.textContent || "",
        total: row.children[7]?.textContent || "",
        totalTip: row.children[7]?.dataset.tip || "",
      })),
      modelRows: [...document.querySelectorAll("#model-detail-body tr")].map((row) => ({
        name: row.querySelector(".key-name")?.textContent || "",
        total: row.children[5]?.textContent || "",
      })),
    }))()`);
    expect(initial.anonButtons).toEqual([
      { anon: "show", pressed: "true", text: "含无 Key" },
      { anon: "hide", pressed: "false", text: "仅带 Key" },
    ]);
    expect(initial.kpis[1].label).toBe("区间总 Token");
    expect(initial.kpis[1].value).toBe("1,600");
    expect(initial.kpis[1].sub).toBe("输入 1,300 · 输出 300 · 含缓存总计 2.25 万");
    expect(initial.rows).toEqual([
      {
        name: "(无 Key)",
        calls: "1",
        input: "1,000",
        output: "200",
        total: "1,200",
        totalTip: "总 Token 1,200（含缓存总计 21,700）",
      },
      {
        name: "Alpha",
        calls: "1",
        input: "300",
        output: "100",
        total: "400",
        totalTip: "总 Token 400（含缓存总计 800）",
      },
    ]);
    expect(initial.modelRows).toEqual([{ name: "claude-sonnet-4-5", total: "1,600" }]);

    await page.click("#btn-pricing");
    await page.waitFor(
      "document.querySelector('#pricing-drawer').hidden === false && document.querySelector('#opt-fx').value !== '' && document.querySelector('#opt-anon').value !== ''",
      { label: "pricing drawer loaded" },
    );
    const drawerInitial = await page.evaluate(`(() => ({
      fx: document.querySelector("#opt-fx").value,
      min: document.querySelector("#opt-fx").getAttribute("min"),
      anon: document.querySelector("#opt-anon").value,
      hint: document.querySelector("#opt-fx-hint").textContent,
    }))()`);
    expect(drawerInitial).toEqual({
      fx: "0",
      min: "0",
      anon: "show",
      hint: "当前生效汇率 6.71205（跟随 Magpie 实时汇率）",
    });

    await page.click('#anon-switch button[data-anon="hide"]');
    await page.waitFor(
      "document.body.dataset.state === 'ready' && ![...document.querySelectorAll('#detail-body .key-name')].some((element) => element.textContent === '(无 Key)') && document.querySelector('#opt-anon').value === 'hide'",
      { label: "hide anonymous requests" },
    );
    const hiddenAnonymous = await page.evaluate(`(() => ({
      anonButtons: [...document.querySelectorAll("#anon-switch button")].map((button) => button.getAttribute("aria-pressed")),
      drawerAnon: document.querySelector("#opt-anon").value,
      names: [...document.querySelectorAll("#detail-body .key-name")].map((element) => element.textContent),
      totalValue: document.querySelector("#kpi-grid .kpi:nth-child(2) .kpi-value")?.textContent || "",
      totalSub: document.querySelector("#kpi-grid .kpi:nth-child(2) .kpi-sub")?.textContent || "",
    }))()`);
    expect(hiddenAnonymous).toEqual({
      anonButtons: ["false", "true"],
      drawerAnon: "hide",
      names: ["Alpha"],
      totalValue: "400",
      totalSub: "输入 300 · 输出 100 · 含缓存总计 800",
    });

    await page.click('#anon-switch button[data-anon="show"]');
    await page.waitFor(
      "document.body.dataset.state === 'ready' && [...document.querySelectorAll('#detail-body .key-name')].some((element) => element.textContent === '(无 Key)') && document.querySelector('#opt-anon').value === 'show'",
      { label: "show anonymous requests again" },
    );
    expect(await page.evaluate("document.querySelector('#kpi-grid .kpi:nth-child(2) .kpi-value').textContent")).toBe("1,600");
    expect(await page.evaluate("document.querySelector('#kpi-grid .kpi:nth-child(2) .kpi-sub').textContent")).toBe(
      "输入 1,300 · 输出 300 · 含缓存总计 2.25 万",
    );

    await page.evaluate(`(() => {
      const drawerAnon = document.querySelector("#opt-anon");
      drawerAnon.value = "hide";
      drawerAnon.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    expect(
      await page.evaluate("[...document.querySelectorAll('#anon-switch button')].map((button) => button.getAttribute('aria-pressed'))"),
    ).toEqual(["false", "true"]);
    await page.click('#anon-switch button[data-anon="show"]');
    expect(await page.evaluate("document.querySelector('#opt-anon').value")).toBe("show");
    expect(
      await page.evaluate("[...document.querySelectorAll('#anon-switch button')].map((button) => button.getAttribute('aria-pressed'))"),
    ).toEqual(["true", "false"]);

    await page.evaluate(`(() => {
      const fx = document.querySelector("#opt-fx");
      fx.value = "7.5";
      fx.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await page.click("#btn-save-options");
    await page.waitFor(
      "document.querySelector('#pricing-status').textContent === '已保存' && document.querySelector('#opt-fx-hint').textContent.includes('7.5')",
      { label: "saved explicit fx 7.5" },
    );
    let persisted = await fetch(`http://127.0.0.1:${fixture.service.port}/api/options`, {
      headers: { "X-Magpie-Plugin-Token": fixture.service.token },
    }).then((response) => response.json());
    expect(persisted.usdCny).toBe(7.5);
    expect(persisted.includeAnonymous).toBe(true);

    await page.evaluate(`(() => {
      const fx = document.querySelector("#opt-fx");
      fx.value = "0";
      fx.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await page.click("#btn-save-options");
    await page.waitFor(
      "document.querySelector('#pricing-status').textContent === '已保存' && document.querySelector('#opt-fx-hint').textContent.includes('6.71205') && document.querySelector('#opt-fx-hint').textContent.includes('跟随 Magpie 实时汇率')",
      { label: "saved zero fx following fxrate.json" },
    );
    persisted = await fetch(`http://127.0.0.1:${fixture.service.port}/api/options`, {
      headers: { "X-Magpie-Plugin-Token": fixture.service.token },
    }).then((response) => response.json());
    expect(persisted.usdCny).toBe(0);
    expect(persisted.includeAnonymous).toBe(true);
    const storedOptions = JSON.parse(await fs.readFile(path.join(fixture.cacheDir, "options.json"), "utf8"));
    expect(storedOptions.usdCny).toBe(0);
    const apiUsage = await fetch(`http://127.0.0.1:${fixture.service.port}/api/usage`, {
      headers: { "X-Magpie-Plugin-Token": fixture.service.token },
    }).then((response) => response.json());
    expect(apiUsage.options).toEqual({
      currency: "cny",
      usdCny: 0,
      effectiveUsdCny: 6.71205,
      usdCnySource: "magpie-fxrate",
      includeAnonymous: true,
    });
    expect(apiUsage.kpis.totalTokens).toBe(1600);
    expect(apiUsage.kpis.totalTokensWithCache).toBe(22500);

    await page.click("#btn-pricing");
    expect(await page.evaluate("document.querySelector('#pricing-drawer').hidden")).toBe(true);
    const requestMark = usageRequests.length;

    await page.click('#range-presets button[data-preset="today"]');
    await page.waitFor(
      "document.body.dataset.state === 'ready' && document.querySelector('#range-presets button[data-preset=\"today\"]').getAttribute('aria-pressed') === 'true'",
      { label: "preset switch after zero fx" },
    );
    await page.evaluate("document.querySelector('#rank-bars .bar-row').click()");
    await page.waitFor("document.querySelector('.chip') !== null", { label: "key filter after zero fx" });
    await page.click(".chip-remove");
    await page.waitFor("document.querySelector('.chip') === null", { label: "cleared key filter after zero fx" });
    await page.click('#anon-switch button[data-anon="hide"]');
    await page.waitFor(
      "document.body.dataset.state === 'ready' && [...document.querySelectorAll('#detail-body .key-name')].map((element) => element.textContent).join(',') === 'Alpha'",
      { label: "anonymous filter after zero fx" },
    );
    await page.click('#anon-switch button[data-anon="show"]');
    await page.waitFor(
      "document.body.dataset.state === 'ready' && document.querySelectorAll('#detail-body tr').length === 2",
      { label: "anonymous restored after zero fx" },
    );
    await page.click('#currency-switch button[data-currency="usd"]');
    await page.waitFor(
      "document.body.dataset.state === 'ready' && document.querySelector('#currency-switch button[data-currency=\"usd\"]').getAttribute('aria-pressed') === 'true'",
      { label: "currency usd after zero fx" },
    );
    await page.click('#currency-switch button[data-currency="cny"]');
    await page.waitFor(
      "document.body.dataset.state === 'ready' && document.querySelector('#currency-switch button[data-currency=\"cny\"]').getAttribute('aria-pressed') === 'true'",
      { label: "currency cny after zero fx" },
    );

    const switchedRequests = usageRequests.slice(requestMark).map((raw) => new URL(raw));
    expect(switchedRequests.length).toBeGreaterThanOrEqual(5);
    expect(switchedRequests.every((url) => url.searchParams.get("usdCny") === "0")).toBe(true);
    expect(switchedRequests.some((url) => url.searchParams.get("usdCny") === "7.3")).toBe(false);
    expect(switchedRequests.some((url) => url.searchParams.get("includeAnonymous") === "0")).toBe(true);
    expect(switchedRequests.some((url) => url.searchParams.get("includeAnonymous") === "1")).toBe(true);
    expect(switchedRequests.some((url) => url.searchParams.get("currency") === "usd")).toBe(true);

    await page.click("#btn-pricing");
    await page.waitFor(
      "document.querySelector('#pricing-drawer').hidden === false && document.querySelector('#opt-fx').value === '0'",
      { label: "drawer fx stays zero after filters" },
    );
    expect(await page.evaluate("document.querySelector('#opt-fx-hint').textContent")).toBe(
      "当前生效汇率 6.71205（跟随 Magpie 实时汇率）",
    );
    await page.click("#btn-pricing");
    await page.click('#range-presets button[data-preset="all"]');
    await page.waitFor(
      "document.body.dataset.state === 'ready' && document.querySelector('#range-presets button[data-preset=\"all\"]').getAttribute('aria-pressed') === 'true' && document.querySelectorAll('#detail-body tr').length === 2",
      { label: "all logs restored for screenshots" },
    );

    const settle = "new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))";
    await page.evaluate(settle);
    const lightAudit = await auditPage(page);
    expect(lightAudit.theme).toBe("light");
    expect(lightAudit.checked).toBeGreaterThan(20);
    expect(lightAudit.scrollWidth).toBeLessThanOrEqual(lightAudit.viewportWidth);
    expect(lightAudit.overflow).toEqual([]);
    expect(lightAudit.violations).toEqual([]);

    const shotsDir = path.join(os.tmpdir(), "key-usage-e2e-screenshots");
    const lightPath = path.join(shotsDir, "issue-22-light-1440x900.png");
    await page.screenshot(lightPath);
    const lightImage = await fs.readFile(lightPath);
    expect(pngDimensions(lightImage)).toEqual({ width: 1440, height: 900 });

    darkHost = await startFakeMagpie({ servicePort: fixture.service.port, mode: "desktop", dark: true });
    await page.goto(darkHost.pageUrl);
    await page.waitFor("document.body?.dataset.state === 'ready'", { timeout: 20000, label: "dark dashboard ready" });
    expect(await page.evaluate("document.documentElement.dataset.theme")).toBe("dark");
    expect(await page.evaluate("document.querySelector('#kpi-grid .kpi:nth-child(2) .kpi-value').textContent")).toBe("1,600");
    expect(await page.evaluate("document.querySelector('#kpi-grid .kpi:nth-child(2) .kpi-sub').textContent")).toBe(
      "输入 1,300 · 输出 300 · 含缓存总计 2.25 万",
    );
    await page.evaluate(settle);
    const darkAudit = await auditPage(page);
    expect(darkAudit.theme).toBe("dark");
    expect(darkAudit.checked).toBeGreaterThan(20);
    expect(darkAudit.scrollWidth).toBeLessThanOrEqual(darkAudit.viewportWidth);
    expect(darkAudit.overflow).toEqual([]);
    expect(darkAudit.violations).toEqual([]);

    const darkPath = path.join(shotsDir, "issue-22-dark-1440x900.png");
    await page.screenshot(darkPath);
    const darkImage = await fs.readFile(darkPath);
    expect(pngDimensions(darkImage)).toEqual({ width: 1440, height: 900 });
    expect(lightImage.equals(darkImage)).toBe(false);
    expect(failures).toEqual([]);
  } finally {
    off();
    await page.close();
    if (darkHost) await darkHost.close();
    await host.close();
    await fixture.service.close();
    await fs.rm(fixture.root, { recursive: true, force: true }).catch(() => {});
    await fs.rm(magpieRoot, { recursive: true, force: true }).catch(() => {});
  }
}, 120000);

e2eTest("800x900 proxy flow: responsive layout, empty state and disconnect recovery", async () => {
  const fixture = await startFixture();
  const host = await startFakeMagpie({ servicePort: fixture.service.port, mode: "web" });
  const page = await browser.newPage();
  const responses = [];
  const failures = [];
  const off = browser.onEvent((method, params, sessionId) => {
    if (sessionId !== page.sessionId) return;
    if (method === "Network.responseReceived" && params.response.url.includes(host.servicePath)) {
      responses.push({ url: params.response.url, status: params.response.status });
    }
    if (method === "Runtime.exceptionThrown") {
      failures.push(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || "exception");
    }
  });
  try {
    await page.viewport(800, 900);
    await page.goto(host.pageUrl);
    await page.waitFor("document.body?.dataset.state === 'ready'", { timeout: 20000, label: "proxy dashboard ready" });
    expect(await page.evaluate("location.pathname.includes('/_magpie/service/')")).toBe(true);

    const layout = await page.evaluate(`(() => {
      const wrap = document.querySelector("#table-wrap");
      const heat = document.querySelector("#heat-wrap");
      const modelWrap = document.querySelector("#model-table-wrap");
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        tableOverflow: wrap.scrollWidth > wrap.clientWidth,
        heatOverflow: heat.scrollWidth >= heat.clientWidth,
        modelOverflow: modelWrap.scrollWidth > modelWrap.clientWidth,
        modelRows: document.querySelectorAll("#model-detail-body tr").length,
        sectionOrder: [...document.querySelectorAll(".section")].map((section) => section.dataset.slot),
        kpis: document.querySelectorAll("#kpi-grid .kpi").length,
        kpiColumns: getComputedStyle(document.querySelector("#kpi-grid")).gridTemplateColumns.split(" ").length,
      };
    })()`);
    expect(layout.scrollWidth).toBeLessThanOrEqual(layout.innerWidth);
    expect(layout.tableOverflow).toBe(true);
    expect(layout.heatOverflow).toBe(true);
    expect(layout.modelOverflow).toBe(true);
    expect(layout.modelRows).toBe(3);
    expect(layout.sectionOrder).toEqual(["ranking", "table", "model-comparison", "heat", "diagnostics"]);
    expect(layout.kpis).toBe(4);
    expect(layout.kpiColumns).toBe(2);

    const failed = responses.filter((entry) => entry.status === 404);
    expect(failed).toEqual([]);

    await page.evaluate(`(() => {
      const from = document.querySelector("#date-from");
      const to = document.querySelector("#date-to");
      from.value = "2030-01-01";
      to.value = "2030-01-02";
      to.dispatchEvent(new Event("change", { bubbles: true }));
    })()`);
    await page.waitFor("document.body.dataset.state === 'empty'", { label: "empty state" });
    const empty = await page.evaluate(`(() => ({
      title: document.querySelector("#state-panel h2")?.textContent,
      button: document.querySelector("#state-panel .btn")?.textContent,
      sectionsHidden: [...document.querySelectorAll(".section")].every((section) => section.hidden),
    }))()`);
    expect(empty.title).toBe("所选时间区间暂无 Key 用量记录");
    expect(empty.button).toBe("切回全部有效日志");
    expect(empty.sectionsHidden).toBe(true);

    await page.click("#state-panel .btn");
    await page.waitFor("document.body.dataset.state === 'ready'", { label: "empty state recovered" });

    host.state.failApi = true;
    await page.click('#range-presets button[data-preset="today"]');
    await page.waitFor("document.body.dataset.state === 'error'", { label: "error state" });
    const error = await page.evaluate(`(() => ({
      title: document.querySelector("#state-panel h2")?.textContent,
      detail: document.querySelector("#state-panel p")?.textContent,
      button: document.querySelector("#state-panel .btn")?.textContent,
    }))()`);
    expect(error.title).toBe("本地服务连接失败");
    expect(error.detail).toContain("HTTP 502");
    expect(error.button).toBe("重试连接");

    host.state.failApi = false;
    await page.click("#state-panel .btn");
    await page.waitFor("document.body.dataset.state === 'ready'", { label: "disconnect recovered" });
    expect(await page.evaluate("document.querySelectorAll('#detail-body tr').length")).toBe(4);
    expect(await page.evaluate("document.querySelectorAll('#model-detail-body tr').length")).toBe(3);
    expect(failures).toEqual([]);
  } finally {
    off();
    await page.close();
    await host.close();
    await fixture.service.close();
    await fs.rm(fixture.root, { recursive: true, force: true }).catch(() => {});
  }
}, 120000);

e2eTest("900x720 viewport: model comparison sits between detail table and heat with internal table scroll", async () => {
  const fixture = await startFixture();
  const host = await startFakeMagpie({ servicePort: fixture.service.port, mode: "desktop" });
  const page = await browser.newPage();
  const failures = [];
  const off = browser.onEvent((method, params, sessionId) => {
    if (sessionId !== page.sessionId) return;
    if (method === "Network.responseReceived" && params.response.status >= 400) {
      failures.push(`${params.response.status} ${params.response.url}`);
    }
    if (method === "Runtime.exceptionThrown") {
      failures.push(params.exceptionDetails?.exception?.description || params.exceptionDetails?.text || "exception");
    }
  });
  try {
    await page.viewport(900, 720);
    await page.goto(host.pageUrl);
    await page.waitFor("document.body?.dataset.state === 'ready'", { timeout: 20000, label: "900x720 dashboard ready" });

    const layout = await page.evaluate(`(() => {
      const wrap = document.querySelector("#model-table-wrap");
      const order = [...document.querySelectorAll(".section")].map((section) => section.dataset.slot);
      const tableIndex = order.indexOf("table");
      const modelIndex = order.indexOf("model-comparison");
      const heatIndex = order.indexOf("heat");
      return {
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        modelOverflow: wrap.scrollWidth > wrap.clientWidth,
        tableIndex,
        modelIndex,
        heatIndex,
        headers: document.querySelectorAll("#model-detail-table thead th").length,
        metrics: document.querySelectorAll("#model-rank-metrics button").length,
        bars: document.querySelectorAll("#model-rank-bars .bar-row").length,
        rows: document.querySelectorAll("#model-detail-body tr").length,
        foot: document.querySelector("#model-detail-foot")?.textContent || "",
        first: document.querySelector("#model-detail-body .key-name")?.textContent,
        emptyPlaceholders: document.querySelectorAll("#model-rank-bars .placeholder, #model-detail-body .placeholder").length,
      };
    })()`);
    expect(layout.scrollWidth).toBeLessThanOrEqual(layout.innerWidth);
    expect(layout.modelOverflow).toBe(true);
    expect(layout.modelIndex).toBe(layout.tableIndex + 1);
    expect(layout.modelIndex).toBe(layout.heatIndex - 1);
    expect(layout.headers).toBe(13);
    expect(layout.metrics).toBe(6);
    expect(layout.bars).toBe(3);
    expect(layout.rows).toBe(3);
    expect(layout.foot).toContain("合计（3 个模型）");
    expect(layout.first).toBe("claude-sonnet-4-5");
    expect(layout.emptyPlaceholders).toBe(0);

    await page.click('#model-rank-metrics button[data-metric="costShare"]');
    expect(await page.evaluate("document.querySelector('#model-rank-metrics button[data-metric=\"costShare\"]').getAttribute('aria-pressed')")).toBe("true");
    expect(await page.evaluate("document.querySelectorAll('#model-rank-bars .bar-row').length")).toBe(3);

    await page.click('#model-detail-table thead th[data-column="avgCostPerCall"]');
    expect(await page.evaluate(`document.querySelector('#model-detail-table thead th[data-column="avgCostPerCall"]').getAttribute("aria-sort")`)).toBe("descending");
    const avgCells = await page.evaluate(`[...document.querySelectorAll("#model-detail-body tr")].map((row) => row.children[4].textContent)`);
    expect(avgCells.every((text) => /^¥\d+\.\d{4}$/.test(text))).toBe(true);

    await page.click('#currency-switch button[data-currency="usd"]');
    await page.waitFor(`[...document.querySelectorAll("#model-detail-body tr")].every((row) => row.children[4].textContent.startsWith("$"))`, {
      label: "model avg cost in USD",
    });
    expect(await page.evaluate(`document.querySelector("#model-detail-body tr").children[2].textContent.startsWith("$")`)).toBe(true);
    expect(failures).toEqual([]);
  } finally {
    off();
    await page.close();
    await host.close();
    await fixture.service.close();
    await fs.rm(fixture.root, { recursive: true, force: true }).catch(() => {});
  }
}, 120000);

e2eTest("zero-token-model-filter: zero-token models are hidden while free token models stay", async () => {
  const fixture = await startFixture(mixedModelRecords());
  const host = await startFakeMagpie({ servicePort: fixture.service.port, mode: "desktop" });
  const page = await browser.newPage();
  const failures = [];
  const off = browser.onEvent((method, params, sessionId) => {
    if (sessionId !== page.sessionId) return;
    if (method === "Network.responseReceived" && params.response.status >= 400) {
      failures.push(`${params.response.status} ${params.response.url}`);
    }
    if (method === "Network.loadingFailed") failures.push(`failed ${params.errorText}`);
    if (method === "Runtime.exceptionThrown") {
      failures.push(`exception ${params.exceptionDetails?.exception?.description || params.exceptionDetails?.text}`);
    }
  });
  try {
    await page.viewport(1440, 900);
    await page.goto(host.pageUrl);
    await page.waitFor("document.body?.dataset.state === 'ready'", { timeout: 20000, label: "zero-token dashboard ready" });

    const usage = await fetch(`http://127.0.0.1:${fixture.service.port}/api/usage`, {
      headers: { "X-Magpie-Plugin-Token": fixture.service.token },
    }).then((response) => response.json());
    expect(usage.models).toHaveLength(3);
    const apiByModel = Object.fromEntries(usage.models.map((model) => [model.model, model]));
    expect(apiByModel["broken-model"]).toMatchObject({ calls: 3, errors: 3, totalTokens: 0, totalTokensWithCache: 0, cost: 0 });
    expect(apiByModel["gpt-free"].totalTokens).toBe(400);
    expect(apiByModel["gpt-free"].totalTokensWithCache).toBe(800);
    expect(apiByModel["gpt-free"].cost).toBe(0);
    expect(apiByModel["claude-sonnet-4-5"].totalTokens).toBe(1600);
    expect(apiByModel["claude-sonnet-4-5"].totalTokensWithCache).toBe(2400);
    expect(apiByModel["claude-sonnet-4-5"].cost).toBeGreaterThan(0);
    expect(usage.keyModels.k1.map((model) => model.model)).toEqual(["broken-model", "gpt-free"]);

    const snapshot = await page.evaluate(`(() => {
      const modelRows = [...document.querySelectorAll("#model-detail-body tr")];
      const freeRow = modelRows.find((row) => row.querySelector(".key-name")?.textContent === "gpt-free");
      const footCells = [...document.querySelectorAll("#model-detail-foot td")].map((cell) => cell.textContent);
      const detailRows = [...document.querySelectorAll("#detail-body tr")].map((row) => ({
        name: row.querySelector(".key-name")?.textContent,
        calls: row.children[1]?.textContent,
        errors: row.children[10]?.textContent,
      }));
      return {
        modelBars: [...document.querySelectorAll("#model-rank-bars .bar-row .bar-name-text")].map((element) => element.textContent),
        modelNames: modelRows.map((row) => row.querySelector(".key-name")?.textContent),
        modelHeaders: document.querySelectorAll("#model-detail-table thead th").length,
        modelFoot: document.querySelector("#model-detail-foot")?.textContent || "",
        footCells,
        modelSub: document.querySelector("#model-sub")?.textContent || "",
        freeCost: freeRow?.children[2]?.textContent,
        freeTokens: freeRow?.children[5]?.textContent,
        freeCalls: freeRow?.children[1]?.textContent,
        kpiText: document.querySelector("#kpi-grid")?.textContent || "",
        detailRows,
      };
    })()`);
    expect(snapshot.modelHeaders).toBe(13);
    expect(snapshot.modelBars).toEqual(["claude-sonnet-4-5", "gpt-free"]);
    expect(snapshot.modelNames).toEqual(["claude-sonnet-4-5", "gpt-free"]);
    expect(snapshot.modelFoot).toContain("合计（2 个模型）");
    expect(snapshot.footCells[1]).toBe("3");
    expect(snapshot.footCells[12]).toBe("0");
    expect(snapshot.modelSub).toContain("区间内全部 2 个模型");
    expect(snapshot.freeCost).toBe("¥0.00");
    expect(snapshot.freeTokens).toBe("400");
    expect(snapshot.freeCalls).toBe("1");
    expect(snapshot.kpiText).toContain("调用 6 次 · 错误 3 次");
    expect(snapshot.detailRows).toEqual([
      { name: "Beta", calls: "2", errors: "0" },
      { name: "Alpha", calls: "4", errors: "3" },
    ]);

    await page.evaluate(`document.querySelector('#rank-bars .bar-row[data-key="k1"]').click()`);
    await page.waitFor("document.querySelector('.chip') !== null", { label: "selected zero-token key" });
    const selected = await page.evaluate(`(() => ({
      modelBars: [...document.querySelectorAll("#model-rank-bars .bar-row .bar-name-text")].map((element) => element.textContent),
      modelNames: [...document.querySelectorAll("#model-detail-body .key-name")].map((element) => element.textContent),
      modelFoot: document.querySelector("#model-detail-foot")?.textContent || "",
      footCells: [...document.querySelectorAll("#model-detail-foot td")].map((cell) => cell.textContent),
      modelSub: document.querySelector("#model-sub")?.textContent || "",
    }))()`);
    expect(selected.modelBars).toEqual(["gpt-free"]);
    expect(selected.modelNames).toEqual(["gpt-free"]);
    expect(selected.modelFoot).toContain("合计（1 个模型）");
    expect(selected.footCells[1]).toBe("1");
    expect(selected.footCells[12]).toBe("0");
    expect(selected.modelSub).toContain("已按 Key「Alpha」过滤");

    await page.click(".chip-remove");
    await page.waitFor("document.querySelector('.chip') === null", { label: "cleared zero-token key filter" });
    expect(await page.evaluate("[...document.querySelectorAll('#model-rank-bars .bar-row .bar-name-text')].map((element) => element.textContent)")).toEqual([
      "claude-sonnet-4-5",
      "gpt-free",
    ]);
    expect(await page.evaluate("document.querySelector('#model-sub')?.textContent || ''")).toContain("区间内全部 2 个模型");
    expect(failures).toEqual([]);
  } finally {
    off();
    await page.close();
    await host.close();
    await fixture.service.close();
    await fs.rm(fixture.root, { recursive: true, force: true }).catch(() => {});
  }
}, 120000);

e2eTest("all-zero-token-empty-state: all zero-token models show the dedicated empty state", async () => {
  const fixture = await startFixture(allZeroTokenRecords());
  const host = await startFakeMagpie({ servicePort: fixture.service.port, mode: "desktop" });
  const page = await browser.newPage();
  const failures = [];
  const off = browser.onEvent((method, params, sessionId) => {
    if (sessionId !== page.sessionId) return;
    if (method === "Network.responseReceived" && params.response.status >= 400) {
      failures.push(`${params.response.status} ${params.response.url}`);
    }
    if (method === "Network.loadingFailed") failures.push(`failed ${params.errorText}`);
    if (method === "Runtime.exceptionThrown") {
      failures.push(`exception ${params.exceptionDetails?.exception?.description || params.exceptionDetails?.text}`);
    }
  });
  try {
    await page.viewport(1440, 900);
    await page.goto(host.pageUrl);
    await page.waitFor("document.body?.dataset.state === 'ready'", { timeout: 20000, label: "all-zero-token dashboard ready" });

    const usage = await fetch(`http://127.0.0.1:${fixture.service.port}/api/usage`, {
      headers: { "X-Magpie-Plugin-Token": fixture.service.token },
    }).then((response) => response.json());
    expect(usage.models).toHaveLength(1);
    expect(usage.models[0]).toMatchObject({ model: "broken-model", calls: 3, errors: 3, totalTokens: 0 });
    expect(usage.keyModels.k1).toHaveLength(1);
    expect(usage.keyModels.k1[0]).toMatchObject({ model: "broken-model", totalTokens: 0 });

    const emptyText = "所选筛选条件下暂无有用量的模型";
    const snapshot = await page.evaluate(`(() => {
      const barPlaceholders = [...document.querySelectorAll("#model-rank-bars .placeholder")];
      const bodyPlaceholders = [...document.querySelectorAll("#model-detail-body .placeholder")];
      return {
        bars: document.querySelectorAll("#model-rank-bars .bar-row").length,
        rows: document.querySelectorAll("#model-detail-body tr").length,
        barText: barPlaceholders.map((element) => element.textContent),
        bodyText: bodyPlaceholders.map((element) => element.textContent),
        barIsPlainText: barPlaceholders.every((element) => element.children.length === 0),
        bodyIsPlainText: bodyPlaceholders.every((element) => element.children.length === 0),
        modelFoot: document.querySelector("#model-detail-foot")?.textContent || "",
        footCells: [...document.querySelectorAll("#model-detail-foot td")].map((cell) => cell.textContent),
        modelSub: document.querySelector("#model-sub")?.textContent || "",
        kpiText: document.querySelector("#kpi-grid")?.textContent || "",
        detailRows: document.querySelectorAll("#detail-body tr").length,
      };
    })()`);
    expect(snapshot.bars).toBe(0);
    expect(snapshot.rows).toBe(1);
    expect(snapshot.barText).toEqual([emptyText]);
    expect(snapshot.bodyText).toEqual([emptyText]);
    expect(snapshot.barIsPlainText).toBe(true);
    expect(snapshot.bodyIsPlainText).toBe(true);
    expect(snapshot.modelFoot).toContain("合计（0 个模型）");
    expect(snapshot.footCells[1]).toBe("0");
    expect(snapshot.footCells[12]).toBe("0");
    expect(snapshot.modelSub).toContain("区间内全部 0 个模型 ·");
    expect(snapshot.kpiText).toContain("调用 3 次 · 错误 3 次");
    expect(snapshot.detailRows).toBe(1);

    await page.evaluate(`document.querySelector('#rank-bars .bar-row[data-key="k1"]').click()`);
    await page.waitFor("document.querySelector('.chip') !== null", { label: "selected all-zero key" });
    const selected = await page.evaluate(`(() => ({
      barText: [...document.querySelectorAll("#model-rank-bars .placeholder")].map((element) => element.textContent),
      bodyText: [...document.querySelectorAll("#model-detail-body .placeholder")].map((element) => element.textContent),
      modelFoot: document.querySelector("#model-detail-foot")?.textContent || "",
      modelSub: document.querySelector("#model-sub")?.textContent || "",
    }))()`);
    expect(selected.barText).toEqual([emptyText]);
    expect(selected.bodyText).toEqual([emptyText]);
    expect(selected.modelFoot).toContain("合计（0 个模型）");
    expect(selected.modelSub).toContain("已按 Key「Alpha」过滤");
    expect(failures).toEqual([]);
  } finally {
    off();
    await page.close();
    await host.close();
    await fixture.service.close();
    await fs.rm(fixture.root, { recursive: true, force: true }).catch(() => {});
  }
}, 120000);
