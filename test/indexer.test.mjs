import { test, expect } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { UsageIndex } from "../lib/indexer.mjs";

async function tempUsageIndex() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "key-usage-index-"));
  const configDir = path.join(root, "config");
  const cacheDir = path.join(root, "cache");
  await fs.mkdir(configDir, { recursive: true });
  const index = new UsageIndex({ configDir, cacheDir });
  return { root, configDir, cacheDir, index, source: path.join(configDir, "usage.jsonl") };
}

function record(overrides = {}) {
  return JSON.stringify({
    t: "2025-01-01T00:10:00Z",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    in: 100,
    out: 10,
    cache_read: 0,
    cache_write: 0,
    status: 200,
    callerKeyId: "key-1",
    callerKeyName: "Key 1",
    session: "session-1",
    ...overrides,
  });
}

function totals(buckets) {
  const sum = { calls: 0, input: 0, output: 0, cacheWrite: 0, cacheWrite1h: 0 };
  for (const [, rows] of buckets) {
    for (const row of Object.values(rows)) {
      sum.calls += row.calls;
      sum.input += row.input;
      sum.output += row.output;
      sum.cacheWrite += row.cacheWrite;
      sum.cacheWrite1h += row.cacheWrite1h;
    }
  }
  return sum;
}

const ALL_TIME = [0, Date.now() + 86400000];

test("first scan builds full buckets from usage.jsonl", async () => {
  const { index, source } = await tempUsageIndex();
  const line = `${record({ cache_write: 1000, cache_write_1h: 400 })}\n`;
  await fs.writeFile(source, `${line}${record({ t: "2025-01-01T00:20:00Z", in: 200 })}\n`);

  const stats = await index.scan();

  expect(stats.rebuilt).toBe(true);
  expect(stats.bytesRead).toBe(Buffer.byteLength(await fs.readFile(source)));
  expect(stats.records).toBe(2);
  expect(stats.totalSkipped).toBe(0);
  const sum = totals(index.bucketsInRange(...ALL_TIME));
  expect(sum.calls).toBe(2);
  expect(sum.input).toBe(300);
  expect(sum.cacheWrite).toBe(1000);
  expect(sum.cacheWrite1h).toBe(400);
});

test("append reads only new bytes from byteOffset", async () => {
  const { index, source } = await tempUsageIndex();
  await fs.writeFile(source, `${record()}\n`);
  await index.scan();
  const before = index.cacheMeta().byteOffset;

  const appended = `${record({ t: "2025-01-01T00:30:00Z", in: 500 })}\n`;
  await fs.appendFile(source, appended);
  const stats = await index.scan();

  expect(stats.rebuilt).toBe(false);
  expect(stats.bytesRead).toBe(Buffer.byteLength(appended));
  expect(stats.byteOffset).toBe(before + Buffer.byteLength(appended));
  expect(totals(index.bucketsInRange(...ALL_TIME)).calls).toBe(2);
  expect(totals(index.bucketsInRange(...ALL_TIME)).input).toBe(600);
});

test("a line still being written is not consumed until it is complete", async () => {
  const { index, source } = await tempUsageIndex();
  const line = record({ in: 700 });
  await fs.writeFile(source, line.slice(0, 40));

  const first = await index.scan();
  expect(first.bytesRead).toBe(0);
  expect(totals(index.bucketsInRange(...ALL_TIME)).calls).toBe(0);

  await fs.appendFile(source, `${line.slice(40)}\n`);
  const second = await index.scan();
  expect(second.rebuilt).toBe(false);
  expect(totals(index.bucketsInRange(...ALL_TIME)).calls).toBe(1);
  expect(totals(index.bucketsInRange(...ALL_TIME)).input).toBe(700);
});

test("truncated file triggers a full rebuild without duplicate totals", async () => {
  const { index, source } = await tempUsageIndex();
  await fs.writeFile(source, `${record()}\n${record({ in: 200 })}\n`);
  await index.scan();
  expect(totals(index.bucketsInRange(...ALL_TIME)).calls).toBe(2);

  await fs.writeFile(source, `${record({ in: 42 })}\n`);
  const stats = await index.scan();

  expect(stats.rebuilt).toBe(true);
  expect(stats.bytesRead).toBe(Buffer.byteLength(await fs.readFile(source)));
  const sum = totals(index.bucketsInRange(...ALL_TIME));
  expect(sum.calls).toBe(1);
  expect(sum.input).toBe(42);
});

test("inode change triggers a full rebuild", async () => {
  const { index, source, root } = await tempUsageIndex();
  await fs.writeFile(source, `${record()}\n`);
  await index.scan();

  const replacement = path.join(root, "replacement.jsonl");
  await fs.writeFile(replacement, `${record({ in: 77, callerKeyId: "key-2" })}\n`);
  await fs.rename(replacement, source);
  const stats = await index.scan();

  expect(stats.rebuilt).toBe(true);
  const sum = totals(index.bucketsInRange(...ALL_TIME));
  expect(sum.calls).toBe(1);
  expect(sum.input).toBe(77);
});

test("corrupt JSON lines are skipped without interrupting the scan", async () => {
  const { index, source } = await tempUsageIndex();
  await fs.writeFile(source, `{"broken": \n${record({ in: 9 })}\n`);

  const stats = await index.scan();

  expect(stats.skipped).toBe(1);
  expect(stats.totalSkipped).toBe(1);
  expect(stats.records).toBe(1);
  expect(totals(index.bucketsInRange(...ALL_TIME)).input).toBe(9);
});

test("missing usage.jsonl yields an empty index", async () => {
  const { index } = await tempUsageIndex();

  const stats = await index.scan();

  expect(stats.rebuilt).toBe(true);
  expect(stats.bytesRead).toBe(0);
  expect(index.bucketsInRange(...ALL_TIME)).toEqual([]);
});

test("index cache persists metadata for the next process", async () => {
  const { index, source, configDir, cacheDir } = await tempUsageIndex();
  await fs.writeFile(source, `${record({ in: 123 })}\n`);
  await index.scan();

  const restarted = new UsageIndex({ configDir, cacheDir });
  await restarted.scan();
  const meta = restarted.cacheMeta();
  expect(meta.version).toBe(1);
  expect(meta.sourcePath).toBe(source);
  expect(meta.byteOffset).toBe(Buffer.byteLength(await fs.readFile(source)));
  expect(totals(restarted.bucketsInRange(...ALL_TIME)).input).toBe(123);
});
