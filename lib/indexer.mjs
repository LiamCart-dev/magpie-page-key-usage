import fsp from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { histBin } from "./diagnostics.mjs";

export const CACHE_VERSION = 1;
export const BUCKET_MS = 15 * 60 * 1000;

const ROW_NUMERIC_FIELDS = [
  "calls",
  "errors",
  "input",
  "output",
  "cacheRead",
  "cacheWrite",
  "cacheWrite1h",
  "cacheUnknownInput",
  "cacheUnknownCalls",
  "hitNum",
  "hitDen",
  "reasoningCalls",
  "sessionMissing",
  "contextCount",
  "contextSum",
];

function emptyRow(keyId, keyName, provider, model) {
  const row = { keyId, keyName, provider, model, hist: {} };
  for (const field of ROW_NUMERIC_FIELDS) row[field] = 0;
  return row;
}

function number(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

function isProbe(record) {
  return record.kind === "model_list" || record.source === "probe";
}

function rowKeyOf(keyId, keyName, provider, model) {
  const identity = keyId || (keyName ? `name:${keyName}` : "");
  return `${identity}\u0000${provider}\u0000${model}`;
}

export class UsageIndex {
  constructor({ configDir, cacheDir, now = () => new Date() }) {
    this.sourcePath = path.join(configDir, "usage.jsonl");
    this.cachePath = path.join(cacheDir, "usage-index.json");
    this.now = now;
    this.loaded = false;
    this.scanQueue = Promise.resolve();
    this.meta = {
      version: CACHE_VERSION,
      sourcePath: this.sourcePath,
      inode: 0,
      fileSize: 0,
      byteOffset: 0,
      updatedAt: this.now().toISOString(),
    };
    this.buckets = {};
    this.skippedLines = 0;
    this.lastScan = null;
  }

  async #ensureLoaded() {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const parsed = JSON.parse(await fsp.readFile(this.cachePath, "utf8"));
      if (parsed && parsed.version === CACHE_VERSION && parsed.meta && parsed.buckets) {
        this.meta = parsed.meta;
        this.buckets = parsed.buckets;
        this.skippedLines = Number.isInteger(parsed.skippedLines) ? parsed.skippedLines : 0;
      }
    } catch {
      this.meta = {
        version: CACHE_VERSION,
        sourcePath: this.sourcePath,
        inode: 0,
        fileSize: 0,
        byteOffset: 0,
        updatedAt: this.now().toISOString(),
      };
      this.buckets = {};
      this.skippedLines = 0;
    }
  }

  scan() {
    const next = this.scanQueue.then(() => this.#scanOnce());
    this.scanQueue = next.catch(() => {});
    return next;
  }

  async #scanOnce() {
    await this.#ensureLoaded();

    let stat = null;
    try {
      stat = await fsp.stat(this.sourcePath);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }

    if (!stat) {
      this.meta = {
        version: CACHE_VERSION,
        sourcePath: this.sourcePath,
        inode: 0,
        fileSize: 0,
        byteOffset: 0,
        updatedAt: this.now().toISOString(),
      };
      this.buckets = {};
      this.skippedLines = 0;
      this.lastScan = {
        rebuilt: true,
        bytesRead: 0,
        records: 0,
        skipped: 0,
        totalSkipped: 0,
        fileSize: 0,
        byteOffset: 0,
      };
      await this.#writeCache();
      return this.lastScan;
    }

    const inode = Number(stat.ino);
    const rebuild =
      this.meta.sourcePath !== this.sourcePath ||
      this.meta.inode !== inode ||
      stat.size < this.meta.byteOffset;

    const buckets = rebuild ? {} : this.buckets;
    let skipped = rebuild ? 0 : this.skippedLines;
    const start = rebuild ? 0 : this.meta.byteOffset;

    let read;
    try {
      read = await this.#readFrom(start, stat.size, buckets);
    } catch (error) {
      this.loaded = false;
      throw error;
    }
    skipped += read.skipped;

    const byteOffset = start + read.bytesRead;
    this.meta = {
      version: CACHE_VERSION,
      sourcePath: this.sourcePath,
      inode,
      fileSize: stat.size,
      byteOffset,
      updatedAt: this.now().toISOString(),
    };
    this.buckets = buckets;
    this.skippedLines = skipped;
    this.lastScan = {
      rebuilt: rebuild,
      bytesRead: read.bytesRead,
      records: read.records,
      skipped: read.skipped,
      totalSkipped: skipped,
      fileSize: stat.size,
      byteOffset,
    };
    await this.#writeCache();
    return this.lastScan;
  }

  async #readFrom(start, limit, buckets) {
    const handle = await fsp.open(this.sourcePath, "r");
    const decoder = new StringDecoder("utf8");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let position = start;
    let buffered = "";
    let records = 0;
    let skipped = 0;

    try {
      while (position < limit) {
        const want = Math.min(buffer.length, limit - position);
        const { bytesRead } = await handle.read(buffer, 0, want, position);
        if (bytesRead <= 0) break;
        position += bytesRead;
        buffered += decoder.write(buffer.subarray(0, bytesRead));

        let newline = buffered.indexOf("\n");
        while (newline >= 0) {
          const line = buffered.slice(0, newline);
          const outcome = this.#ingestLine(line, buckets);
          if (outcome === "record") records += 1;
          if (outcome === "skipped") skipped += 1;
          buffered = buffered.slice(newline + 1);
          newline = buffered.indexOf("\n");
        }
      }
      buffered += decoder.end();
    } finally {
      await handle.close();
    }

    if (buffered.trim()) {
      const outcome = this.#ingestLine(buffered, buckets);
      if (outcome === "record") {
        records += 1;
        buffered = "";
      } else if (outcome === "ignored") {
        buffered = "";
      }
      // An unparseable tail without a newline may be a line still being
      // written: leave it unconsumed so the next scan reads it whole.
    } else if (buffered) {
      buffered = "";
    }

    const bytesRead = limit - start - Buffer.byteLength(buffered, "utf8");
    return { bytesRead, records, skipped };
  }

  #ingestLine(line, buckets) {
    const trimmed = line.trim();
    if (!trimmed) return "ignored";

    let record;
    try {
      record = JSON.parse(trimmed);
    } catch {
      return "skipped";
    }
    if (!record || typeof record !== "object" || Array.isArray(record)) return "skipped";
    if (isProbe(record)) return "ignored";

    const time = Date.parse(String(record.t || ""));
    if (!Number.isFinite(time)) return "skipped";

    const keyId = text(record.callerKeyId);
    const keyName = text(record.callerKeyName);
    const provider = text(record.provider);
    const model = text(record.model);
    const bucketStart = Math.floor(time / BUCKET_MS) * BUCKET_MS;
    const bucket = (buckets[bucketStart] ||= {});
    const rowKey = rowKeyOf(keyId, keyName, provider, model);
    const row = (bucket[rowKey] ||= emptyRow(keyId, keyName, provider, model));
    if (!row.keyName && keyName) row.keyName = keyName;

    const input = number(record.in);
    const output = number(record.out);
    const cacheRead = number(record.cache_read);
    const cacheWrite = number(record.cache_write);
    const cacheWrite1h = number(record.cache_write_1h);
    const cacheUnknown = record.cache_unknown === true;
    const prompt = input + cacheRead + cacheWrite;
    const status = Number.isFinite(record.status) ? record.status : 0;

    row.calls += 1;
    if (status < 200 || status >= 300) row.errors += 1;
    row.input += input;
    row.output += output;
    row.cacheRead += cacheRead;
    row.cacheWrite += cacheWrite;
    row.cacheWrite1h += cacheWrite1h;
    if (cacheUnknown) {
      row.cacheUnknownInput += prompt;
      row.cacheUnknownCalls += 1;
    } else {
      row.hitNum += cacheRead;
      row.hitDen += prompt;
    }
    if (record.reasoning > 0 || record.reasoning_hidden === true || text(record.effort)) {
      row.reasoningCalls += 1;
    }
    if (!text(record.session)) row.sessionMissing += 1;
    row.contextCount += 1;
    row.contextSum += prompt;
    const bin = histBin(prompt);
    row.hist[bin] = (row.hist[bin] || 0) + 1;

    return "record";
  }

  async #writeCache() {
    const payload = JSON.stringify({
      version: CACHE_VERSION,
      meta: this.meta,
      skippedLines: this.skippedLines,
      buckets: this.buckets,
    });
    const tempPath = `${this.cachePath}.${process.pid}.tmp`;
    try {
      await fsp.mkdir(path.dirname(this.cachePath), { recursive: true });
      await fsp.writeFile(tempPath, payload);
      await fsp.rename(tempPath, this.cachePath);
    } catch {
      await fsp.rm(tempPath, { force: true }).catch(() => {});
    }
  }

  bucketsInRange(fromMs, toMs) {
    const out = [];
    for (const [key, rows] of Object.entries(this.buckets)) {
      const start = Number(key);
      if (start >= fromMs && start < toMs) out.push([start, rows]);
    }
    out.sort((a, b) => a[0] - b[0]);
    return out;
  }

  cacheMeta() {
    return { ...this.meta };
  }
}
