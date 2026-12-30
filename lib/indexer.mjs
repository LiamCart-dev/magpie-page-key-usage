import fsp from "node:fs/promises";
import { createReadStream } from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { createGunzip } from "node:zlib";
import { histBin } from "./diagnostics.mjs";

export const CACHE_VERSION = 3;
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

const IGNORED_SOURCES = new Set(["probe", "mcp", "search"]);
const IGNORED_KINDS = new Set(["model_list", "provider_test", "mcp"]);
const MEDIA_OPERATIONS = new Set(["generate_content", "transcriptions", "translations", "speech"]);
const CANCELED_STATUS = 499;
const CANCELED_ERR_TYPE = "agent_canceled";
const CANCELED_MESSAGE = "the agent canceled the request";

function emptyRow(keyId, keyName, provider, model, servedModel, tier) {
  const row = { keyId, keyName, provider, model, servedModel, tier, hist: {}, records: [] };
  for (const field of ROW_NUMERIC_FIELDS) row[field] = 0;
  return row;
}

function number(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function text(value) {
  return typeof value === "string" ? value.trim() : "";
}

function statusOf(record) {
  return typeof record.status === "number" && Number.isFinite(record.status) ? record.status : 0;
}

function isIgnoredRecord(record) {
  if (IGNORED_SOURCES.has(text(record.source))) return true;
  if (IGNORED_KINDS.has(text(record.kind))) return true;
  if (record.rejected === true) return true;
  return !text(record.provider) && statusOf(record) >= 400;
}

function isCanceledRecord(record) {
  const status = statusOf(record);
  if (status !== CANCELED_STATUS) return false;
  const errType = text(record.err_type);
  const err = text(record.err);
  return errType === CANCELED_ERR_TYPE || err === CANCELED_MESSAGE;
}

function isFailedRecord(record) {
  const status = statusOf(record);
  const err = text(record.err);
  return (status >= 400 || err !== "") && !isCanceledRecord(record);
}

function billedTierOf(record) {
  let tier = text(record.tier_served).toLowerCase();
  if (!tier || tier === "auto") tier = text(record.tier_sent).toLowerCase();
  if (!tier || tier === "default" || tier === "auto" || tier === "standard") return "";
  return tier;
}

function isMediaBillable(record, status) {
  return MEDIA_OPERATIONS.has(text(record.operation)) && status > 0 && status < 400;
}

function rowKeyOf(keyId, keyName, provider, model, servedModel, tier) {
  const identity = keyId || (keyName ? `name:${keyName}` : "");
  return `${identity}\u0000${provider}\u0000${model}\u0000${servedModel}\u0000${tier}`;
}

function cloneRow(row) {
  const copy = {};
  for (const [key, value] of Object.entries(row)) {
    if (key === "hist" && value && typeof value === "object") copy[key] = { ...value };
    else if (key === "records" && Array.isArray(value)) copy[key] = value.map((entry) => [...entry]);
    else copy[key] = value;
  }
  if (!Array.isArray(copy.records)) copy.records = [];
  return copy;
}

function mergeRow(target, source) {
  for (const field of ROW_NUMERIC_FIELDS) {
    target[field] = (target[field] || 0) + (source[field] || 0);
  }
  if (!target.keyId && source.keyId) target.keyId = source.keyId;
  if (!target.keyName && source.keyName) target.keyName = source.keyName;
  if (!target.provider && source.provider) target.provider = source.provider;
  if (!target.model && source.model) target.model = source.model;
  if (!target.servedModel && source.servedModel) target.servedModel = source.servedModel;
  if (!target.tier && source.tier) target.tier = source.tier;
  const records = (target.records ||= []);
  if (Array.isArray(source.records)) {
    for (const entry of source.records) records.push([...entry]);
  }
  const histogram = (target.hist ||= {});
  for (const [bin, count] of Object.entries(source.hist || {})) {
    histogram[bin] = (histogram[bin] || 0) + count;
  }
}

function countRecords(buckets) {
  let records = 0;
  for (const rows of Object.values(buckets || {})) {
    for (const row of Object.values(rows || {})) {
      records += Number.isFinite(row?.calls) ? row.calls : 0;
    }
  }
  return records;
}

function emptyMeta(sourcePath, now) {
  return {
    version: CACHE_VERSION,
    sourcePath,
    inode: 0,
    fileSize: 0,
    byteOffset: 0,
    updatedAt: now().toISOString(),
  };
}

export class UsageIndex {
  constructor({ configDir, cacheDir, now = () => new Date() }) {
    this.sourcePath = path.join(configDir, "usage.jsonl");
    this.archiveDir = path.join(configDir, "usage-archive");
    this.cachePath = path.join(cacheDir, "usage-index.json");
    this.now = now;
    this.loaded = false;
    this.scanQueue = Promise.resolve();
    this.meta = emptyMeta(this.sourcePath, this.now);
    this.archives = {};
    this.buckets = {};
    this.skippedLines = 0;
    this.lastScan = null;
  }

  async #ensureLoaded() {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const parsed = JSON.parse(await fsp.readFile(this.cachePath, "utf8"));
      if (
        parsed &&
        parsed.version === CACHE_VERSION &&
        parsed.meta &&
        parsed.buckets &&
        typeof parsed.buckets === "object"
      ) {
        this.meta = parsed.meta;
        this.buckets = parsed.buckets;
        this.archives =
          parsed.archives && typeof parsed.archives === "object" && !Array.isArray(parsed.archives)
            ? parsed.archives
            : {};
        this.skippedLines = Number.isInteger(parsed.skippedLines) ? parsed.skippedLines : 0;
      }
    } catch {
      this.meta = emptyMeta(this.sourcePath, this.now);
      this.archives = {};
      this.buckets = {};
      this.skippedLines = 0;
    }
  }

  scan() {
    const next = this.scanQueue.then(() => this.#scanOnce());
    this.scanQueue = next.catch(() => {});
    return next;
  }

  async #scanArchives() {
    let names = [];
    try {
      names = (await fsp.readdir(this.archiveDir))
        .filter((name) => name.endsWith(".jsonl.gz"))
        .sort();
    } catch {
      names = [];
    }

    const archives = {};
    const stats = {
      dir: this.archiveDir,
      files: 0,
      failed: 0,
      bytes: 0,
      records: 0,
      skipped: 0,
      decompressed: 0,
    };

    for (const name of names) {
      const file = path.join(this.archiveDir, name);
      let stat;
      try {
        stat = await fsp.stat(file);
      } catch {
        stats.failed += 1;
        continue;
      }
      if (!stat.isFile()) continue;

      const inode = Number(stat.ino);
      const size = stat.size;
      const mtimeMs = stat.mtimeMs;
      const cached = this.archives[name];
      if (
        cached &&
        cached.inode === inode &&
        cached.size === size &&
        cached.mtimeMs === mtimeMs &&
        cached.buckets &&
        typeof cached.buckets === "object"
      ) {
        archives[name] = cached;
      } else {
        try {
          const parsed = await this.#readArchive(file);
          archives[name] = {
            inode,
            size,
            mtimeMs,
            skippedLines: parsed.skipped,
            buckets: parsed.buckets,
          };
          stats.decompressed += 1;
        } catch {
          stats.failed += 1;
          continue;
        }
      }

      const entry = archives[name];
      stats.files += 1;
      stats.bytes += size;
      stats.skipped += Number.isInteger(entry.skippedLines) ? entry.skippedLines : 0;
      stats.records += countRecords(entry.buckets);
    }

    return { archives, stats };
  }

  async #readArchive(file) {
    const buckets = {};
    let skipped = 0;
    const source = createReadStream(file);
    const gunzip = createGunzip();
    source.on("error", (error) => gunzip.destroy(error));
    const decoder = new StringDecoder("utf8");
    let buffered = "";

    const ingest = (line) => {
      if (this.#ingestLine(line, buckets) === "skipped") skipped += 1;
    };

    try {
      for await (const chunk of source.pipe(gunzip)) {
        buffered += decoder.write(chunk);
        let newline = buffered.indexOf("\n");
        while (newline >= 0) {
          ingest(buffered.slice(0, newline));
          buffered = buffered.slice(newline + 1);
          newline = buffered.indexOf("\n");
        }
      }
      buffered += decoder.end();
      if (buffered.trim()) ingest(buffered);
    } finally {
      source.destroy();
      gunzip.destroy();
    }

    return { buckets, skipped };
  }

  async #scanOnce() {
    await this.#ensureLoaded();

    const archiveScan = await this.#scanArchives();
    this.archives = archiveScan.archives;
    const archiveStats = archiveScan.stats;

    let stat = null;
    try {
      stat = await fsp.stat(this.sourcePath);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }

    if (!stat) {
      this.meta = emptyMeta(this.sourcePath, this.now);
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
        archives: archiveStats,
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
      archives: archiveStats,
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

    const time = Date.parse(String(record.t || ""));
    if (!Number.isFinite(time)) return "skipped";
    if (isIgnoredRecord(record)) return "ignored";

    const keyId = text(record.callerKeyId);
    const keyName = text(record.callerKeyName);
    const provider = text(record.provider);
    const model = text(record.model);
    const servedModel = text(record.served) || text(record.servedModel);
    const bucketStart = Math.floor(time / BUCKET_MS) * BUCKET_MS;
    const bucket = (buckets[bucketStart] ||= {});
    const tier = billedTierOf(record);
    const rowKey = rowKeyOf(keyId, keyName, provider, model, servedModel, tier);
    const row = (bucket[rowKey] ||= emptyRow(keyId, keyName, provider, model, servedModel, tier));
    if (!row.keyName && keyName) row.keyName = keyName;
    if (!row.servedModel && servedModel) row.servedModel = servedModel;

    const input = number(record.in);
    const output = number(record.out);
    const cacheRead = number(record.cache_read);
    const cacheWrite = number(record.cache_write);
    const cacheWrite1h = number(record.cache_write_1h);
    const cacheUnknown = record.cache_unknown === true;
    const prompt = input + cacheRead + cacheWrite;
    const status = statusOf(record);
    const handedOn = record.handed_on === true;
    const mediaBillable = isMediaBillable(record, status);

    if (!handedOn) {
      row.calls += 1;
      if (isFailedRecord(record)) row.errors += 1;
    }
    row.input += input;
    row.output += output;
    row.cacheRead += cacheRead;
    row.cacheWrite += cacheWrite;
    row.cacheWrite1h += cacheWrite1h;
    if (input + output > 0 || mediaBillable) {
      const records = (row.records ||= []);
      records.push([input, output, cacheRead, cacheWrite, cacheWrite1h, mediaBillable ? 1 : 0]);
    }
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
      archives: this.archives,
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
    const combined = new Map();
    const addSource = (source) => {
      for (const [key, rows] of Object.entries(source || {})) {
        const start = Number(key);
        if (!(start >= fromMs && start < toMs)) continue;
        let target = combined.get(start);
        if (!target) {
          target = {};
          combined.set(start, target);
        }
        for (const [rowKey, row] of Object.entries(rows || {})) {
          const existing = target[rowKey];
          if (existing) mergeRow(existing, row);
          else target[rowKey] = cloneRow(row);
        }
      }
    };
    for (const archive of Object.values(this.archives)) addSource(archive.buckets);
    addSource(this.buckets);
    return [...combined.entries()].sort((a, b) => a[0] - b[0]);
  }

  cacheMeta() {
    return { ...this.meta };
  }
}
