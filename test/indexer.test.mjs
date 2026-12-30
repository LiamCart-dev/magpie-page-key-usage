import { test, expect } from "bun:test";
import fs from "node:fs/promises";
import { gzipSync } from "node:zlib";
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
  expect(meta.version).toBe(3);
  expect(meta.sourcePath).toBe(source);
  expect(meta.byteOffset).toBe(Buffer.byteLength(await fs.readFile(source)));
  expect(totals(restarted.bucketsInRange(...ALL_TIME)).input).toBe(123);
});

async function writeArchive(configDir, name, lines) {
  const dir = path.join(configDir, "usage-archive");
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, name);
  await fs.writeFile(file, gzipSync(Buffer.from(lines.join("\n") + (lines.length ? "\n" : ""), "utf8")));
  return file;
}

test("archive logs merge with usage.jsonl, filter non-model events and expose cache reuse", async () => {
  const { index, configDir, cacheDir, source } = await tempUsageIndex();
  await writeArchive(configDir, "usage-000001.jsonl.gz", [
    record({ t: "2025-01-01T00:10:00Z", in: 100, cache_read: 50, served: "claude-sonnet-4-5-20250929" }),
    record({ t: "2025-01-01T00:12:00Z", in: 999, source: "probe" }),
    record({ t: "2025-01-01T00:12:30Z", in: 888, source: "search" }),
    record({ t: "2025-01-01T00:13:00Z", in: 777, kind: "model_list" }),
    record({ t: "2025-01-01T00:14:00Z", in: 666, rejected: true }),
    record({ t: "2025-01-01T00:15:00Z", in: 555, status: 502, handed_on: true }),
    record({
      t: "2025-01-01T00:16:00Z",
      in: 444,
      status: 499,
      err_type: "agent_canceled",
      err: "the agent canceled the request",
    }),
    record({ t: "2025-01-01T00:16:30Z", in: 333, status: 499, err: "magpie stopped waiting" }),
    record({ t: "2025-01-01T00:17:00Z", in: 50, status: 401 }),
    "{\"broken\":",
  ]);
  await fs.writeFile(
    source,
    `${record({ t: "2025-01-01T00:10:00Z", in: 10, served: "claude-sonnet-4-5-20250929" })}\n`,
  );

  const stats = await index.scan();
  expect(stats.records).toBe(1);
  expect(stats.bytesRead).toBe(Buffer.byteLength(await fs.readFile(source)));
  expect(stats.archives).toMatchObject({ files: 1, failed: 0, records: 4, skipped: 1, decompressed: 1 });
  const sum = totals(index.bucketsInRange(...ALL_TIME));
  expect(sum.calls).toBe(5);
  expect(sum.input).toBe(10 + 100 + 555 + 444 + 333 + 50);
  expect(sum.output).toBe(60);
  const rows = index.bucketsInRange(...ALL_TIME).flatMap(([, bucket]) => Object.values(bucket));
  expect(rows).toHaveLength(2);
  expect(rows.find((row) => row.servedModel === "claude-sonnet-4-5-20250929")).toMatchObject({
    calls: 2,
    input: 110,
    errors: 0,
  });
  expect(rows.find((row) => row.servedModel === "")).toMatchObject({ calls: 3, input: 1382, errors: 2 });

  const second = await index.scan();
  expect(second.rebuilt).toBe(false);
  expect(second.archives.decompressed).toBe(0);
  expect(second.archives.records).toBe(4);
  expect(totals(index.bucketsInRange(...ALL_TIME)).calls).toBe(5);

  const restarted = new UsageIndex({ configDir, cacheDir });
  await restarted.scan();
  expect(restarted.lastScan.archives.decompressed).toBe(0);
  expect(totals(restarted.bucketsInRange(...ALL_TIME)).calls).toBe(5);
});

test("a rotated active log keeps archived history and skips a corrupt archive file", async () => {
  const { index, configDir, source } = await tempUsageIndex();
  await writeArchive(configDir, "usage-000001.jsonl.gz", [record({ t: "2024-12-31T23:50:00Z", in: 1000 })]);
  const dir = path.join(configDir, "usage-archive");
  await fs.writeFile(path.join(dir, "usage-000002.jsonl.gz"), "not a gzip stream");
  await fs.writeFile(source, `${record({ t: "2025-01-02T00:10:00Z", in: 5 })}\n`);
  await index.scan();

  const replacement = path.join(configDir, "usage-rotated.jsonl");
  await fs.writeFile(replacement, `${record({ t: "2025-01-03T00:10:00Z", in: 7 })}\n`);
  await fs.rename(replacement, source);
  const stats = await index.scan();
  expect(stats.rebuilt).toBe(true);
  expect(stats.archives.files).toBe(1);
  expect(stats.archives.failed).toBe(1);
  const sum = totals(index.bucketsInRange(...ALL_TIME));
  expect(sum.calls).toBe(2);
  expect(sum.input).toBe(1007);
});

test("errors follow failed statuses and exclude agent-canceled 499 calls", async () => {
  const { index, source } = await tempUsageIndex();
  await fs.writeFile(
    source,
    [
      record({ t: "2025-01-01T00:10:00Z", status: 0 }),
      record({ t: "2025-01-01T00:11:00Z", status: 200 }),
      record({ t: "2025-01-01T00:12:00Z", status: 302 }),
      record({ t: "2025-01-01T00:13:00Z", status: 401 }),
      record({
        t: "2025-01-01T00:14:00Z",
        status: 499,
        err_type: "agent_canceled",
        err: "the agent canceled the request",
      }),
      record({ t: "2025-01-01T00:14:10Z", status: 499, err: "magpie stopped waiting" }),
      record({ t: "2025-01-01T00:14:20Z", status: 200, err: "reply loop" }),
      record({ t: "2025-01-01T00:14:40Z", status: 400 }),
    ].join("\n") + "\n",
  );
  await index.scan();
  const rows = index.bucketsInRange(...ALL_TIME).flatMap(([, bucket]) => Object.values(bucket));
  expect(rows).toHaveLength(1);
  expect(rows[0].calls).toBe(8);
  expect(rows[0].errors).toBe(4);
});

test("handed-on tries keep tokens and pricing detail without counting calls or errors", async () => {
  const { index, source } = await tempUsageIndex();
  await fs.writeFile(
    source,
    `${record({ t: "2025-01-01T00:10:00Z", in: 1000, out: 100, status: 502, handed_on: true })}\n` +
      `${record({ t: "2025-01-01T00:11:00Z", in: 20, out: 2, status: 200 })}\n`,
  );
  await index.scan();
  const rows = index.bucketsInRange(...ALL_TIME).flatMap(([, bucket]) => Object.values(bucket));
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ calls: 1, errors: 0, input: 1020, output: 102 });
  expect(rows[0].records).toEqual([
    [1000, 100, 0, 0, 0, 0],
    [20, 2, 0, 0, 0, 0],
  ]);
});

test("billed service tier splits rows and keeps per-record pricing detail", async () => {
  const { index, source } = await tempUsageIndex();
  await fs.writeFile(
    source,
    `${record({ t: "2025-01-01T00:10:00Z", in: 100, tier_sent: "priority" })}\n` +
      `${record({ t: "2025-01-01T00:11:00Z", in: 200, tier_sent: "priority", tier_served: "default" })}\n`,
  );
  await index.scan();
  const rows = index.bucketsInRange(...ALL_TIME).flatMap(([, bucket]) => Object.values(bucket));
  expect(rows).toHaveLength(2);
  const priority = rows.find((row) => row.tier === "priority");
  expect(priority).toMatchObject({ calls: 1, input: 100 });
  expect(priority.records).toEqual([[100, 10, 0, 0, 0, 0]]);
  expect(rows.find((row) => row.tier === "")).toMatchObject({ calls: 1, input: 200 });
});

test("legacy index caches are rebuilt as version 3", async () => {
  const { index, cacheDir, source } = await tempUsageIndex();
  await fs.mkdir(cacheDir, { recursive: true });
  await fs.writeFile(
    path.join(cacheDir, "usage-index.json"),
    JSON.stringify({
      version: 1,
      meta: { sourcePath: source, inode: 0, fileSize: 0, byteOffset: 0, updatedAt: "2025-01-01T00:00:00.000Z" },
      skippedLines: 0,
      buckets: {},
    }),
  );
  await fs.writeFile(source, `${record({ in: 31 })}\n`);
  const stats = await index.scan();
  expect(stats.rebuilt).toBe(true);
  expect(index.cacheMeta().version).toBe(3);
  expect(totals(index.bucketsInRange(...ALL_TIME)).input).toBe(31);
});
