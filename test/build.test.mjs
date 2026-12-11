import { test, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("../", import.meta.url));

async function listFiles(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(full)));
    else files.push(full);
  }
  return files;
}

test("sandbox page and ui assets ship without CDN links or loopback literals", async () => {
  const files = [...(await listFiles(path.join(REPO, "page"))), ...(await listFiles(path.join(REPO, "ui")))];
  expect(files.length).toBeGreaterThanOrEqual(7);
  for (const file of files) {
    const text = await fs.readFile(file, "utf8");
    const relative = path.relative(REPO, file);
    expect(text.includes("127.0.0.1"), `${relative} contains a loopback literal`).toBe(false);
    expect(/<script[^>]+src=["']https?:/i.test(text), `${relative} loads an external script`).toBe(false);
    expect(/<link[^>]+href=["']https?:/i.test(text), `${relative} loads an external stylesheet`).toBe(false);
    expect(/https:\/\//.test(text), `${relative} references an https URL`).toBe(false);
  }
  for (const file of files.filter((item) => item.endsWith(".mjs") || item.endsWith(".js"))) {
    const text = await fs.readFile(file, "utf8");
    expect(text.includes(".innerHTML"), `${path.relative(REPO, file)} writes HTML strings`).toBe(false);
  }
});

test("package declares no runtime dependencies", async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(REPO, "package.json"), "utf8"));
  expect(pkg.dependencies).toEqual({});
  expect(pkg.main).toBe("./index.mjs");
  expect(pkg.magpie.page.service).toEqual({ port: 3496, option: "port" });
  expect(pkg.magpie.page.file).toBe("page/index.html");
});

test("npm pack includes the complete page and ui surface", async () => {
  const result = spawnSync("npm", ["pack", "--dry-run", "--json"], { cwd: REPO, encoding: "utf8" });
  expect(result.status).toBe(0);
  const payload = JSON.parse(result.stdout);
  const packed = new Set(payload[0].files.map((file) => file.path));
  for (const required of [
    "index.mjs",
    "serve.mjs",
    "lib/server.mjs",
    "lib/ui-server.mjs",
    "page/index.html",
    "page/boot.js",
    "page/icon.svg",
    "ui/index.html",
    "ui/app.mjs",
    "ui/state.mjs",
    "ui/styles.css",
    "ui/bridge.js",
  ]) {
    expect(packed.has(required), `${required} is missing from npm pack`).toBe(true);
  }
});
