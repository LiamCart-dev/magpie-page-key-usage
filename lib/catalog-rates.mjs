import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// USD per 1M tokens. The snapshot is the last-resort fallback for hosts whose
// Magpie cache has no matching model.
export const CATALOG_RATES = {
  "claude-opus-4-5": { inputPer1M: 5, outputPer1M: 25, cacheReadPer1M: 0.5, cacheWrite5mPer1M: 6.25, cacheWrite1hPer1M: 10 },
  "claude-opus-4-1": { inputPer1M: 15, outputPer1M: 75, cacheReadPer1M: 1.5, cacheWrite5mPer1M: 18.75, cacheWrite1hPer1M: 30 },
  "claude-sonnet-4-5": { inputPer1M: 3, outputPer1M: 15, cacheReadPer1M: 0.3, cacheWrite5mPer1M: 3.75, cacheWrite1hPer1M: 6 },
  "claude-haiku-4-5": { inputPer1M: 1, outputPer1M: 5, cacheReadPer1M: 0.1, cacheWrite5mPer1M: 1.25, cacheWrite1hPer1M: 2 },
  "gpt-5": { inputPer1M: 1.25, outputPer1M: 10, cacheReadPer1M: 0.125, cacheWrite5mPer1M: 1.25, cacheWrite1hPer1M: 1.25 },
  "gpt-5-mini": { inputPer1M: 0.25, outputPer1M: 2, cacheReadPer1M: 0.025, cacheWrite5mPer1M: 0.25, cacheWrite1hPer1M: 0.25 },
  "gpt-4.1": { inputPer1M: 2, outputPer1M: 8, cacheReadPer1M: 0.5, cacheWrite5mPer1M: 2, cacheWrite1hPer1M: 2 },
  "gemini-2.5-pro": { inputPer1M: 1.25, outputPer1M: 10, cacheReadPer1M: 0.31, cacheWrite5mPer1M: 1.25, cacheWrite1hPer1M: 1.25 },
  "gemini-2.5-flash": { inputPer1M: 0.3, outputPer1M: 2.5, cacheReadPer1M: 0.075, cacheWrite5mPer1M: 0.3, cacheWrite1hPer1M: 0.3 },
  "deepseek-chat": { inputPer1M: 0.27, outputPer1M: 1.1, cacheReadPer1M: 0.07, cacheWrite5mPer1M: 0.27, cacheWrite1hPer1M: 0.27 },
  "deepseek-reasoner": { inputPer1M: 0.55, outputPer1M: 2.19, cacheReadPer1M: 0.14, cacheWrite5mPer1M: 0.55, cacheWrite1hPer1M: 0.55 },
  "qwen3-coder": { inputPer1M: 0.3, outputPer1M: 1.2, cacheReadPer1M: 0.075, cacheWrite5mPer1M: 0.3, cacheWrite1hPer1M: 0.3 },
  "kimi-k2": { inputPer1M: 0.6, outputPer1M: 2.5, cacheReadPer1M: 0.15, cacheWrite5mPer1M: 0.6, cacheWrite1hPer1M: 0.6 },
  "glm-4.6": { inputPer1M: 0.6, outputPer1M: 2.2, cacheReadPer1M: 0.11, cacheWrite5mPer1M: 0.6, cacheWrite1hPer1M: 0.6 },
};

export const OFFICIAL_PROVIDERS = new Set([
  "deepseek",
  "anthropic",
  "openai",
  "google",
  "zhipuai",
  "moonshotai",
  "minimax",
  "alibaba",
  "dashscope",
  "xai",
  "volcengine",
  "byteplus",
  "tencent-tokenhub",
  "mistral",
  "cohere",
]);

export const FALLBACK_USD_CNY = 7.3;

const RATE_FIELDS = [
  "inputPer1M",
  "outputPer1M",
  "cacheReadPer1M",
  "cacheWrite5mPer1M",
  "cacheWrite1hPer1M",
];

function nonNegative(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function positive(value) {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function rateTotal(rate) {
  return RATE_FIELDS.reduce((sum, field) => sum + rate[field], 0);
}

function stripProviderPrefix(text) {
  const slash = text.lastIndexOf("/");
  return slash >= 0 ? text.slice(slash + 1) : text;
}

const RELEASE_SUFFIX_PATTERNS = [
  /-ga-\d{6,8}$/,
  /-preview$/,
  /-fast$/,
  /-\d{4,8}$/,
];

export function normalizeModelName(model) {
  let text = String(model ?? "").trim().toLowerCase();
  if (!text) return null;
  text = stripProviderPrefix(text);
  text = text.replace(/\s+/g, "-").replace(/\./g, "-");
  text = text.replace(/-+/g, "-").replace(/^-+|-+$/g, "");
  for (let pass = 0; pass < 4; pass += 1) {
    const before = text;
    for (const pattern of RELEASE_SUFFIX_PATTERNS) text = text.replace(pattern, "");
    text = text.replace(/-+/g, "-").replace(/^-+|-+$/g, "");
    if (text === before) break;
  }
  return text || null;
}

export function isFreeModelName(model) {
  const name = normalizeModelName(model);
  return Boolean(name) && /(?:-|:)free$/.test(name);
}

function longestPrefixRate(table, name) {
  let cursor = name.length;
  while (cursor > 0) {
    const dash = name.lastIndexOf("-", cursor - 1);
    const colon = name.lastIndexOf(":", cursor - 1);
    const boundary = Math.max(dash, colon);
    if (boundary <= 0) return null;
    const entry = table.get(name.slice(0, boundary));
    if (entry) return entry.rate ?? entry;
    cursor = boundary;
  }
  return null;
}

function staticRateTable() {
  const table = new Map();
  for (const [key, rate] of Object.entries(CATALOG_RATES)) {
    const name = normalizeModelName(key);
    if (name && !table.has(name)) table.set(name, rate);
  }
  return table;
}

const STATIC_RATES = staticRateTable();

export function catalogRate(model) {
  const name = normalizeModelName(model);
  if (!name) return null;
  return STATIC_RATES.get(name) || longestPrefixRate(STATIC_RATES, name);
}

export function resolveMagpieCacheDir(options = {}) {
  if (typeof options.magpieCacheDir === "string" && options.magpieCacheDir.trim()) {
    return options.magpieCacheDir.trim();
  }
  if (process.env.MAGPIE_CACHE_DIR) return process.env.MAGPIE_CACHE_DIR;
  return path.join(os.homedir(), ".cache", "magpie");
}

export function resolveOpencodeCacheDir(options = {}) {
  if (typeof options.opencodeCacheDir === "string" && options.opencodeCacheDir.trim()) {
    return options.opencodeCacheDir.trim();
  }
  return path.join(os.homedir(), ".cache", "opencode");
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function priceOf(entry) {
  if (!entry || typeof entry !== "object") return null;
  for (const key of ["cost", "Price", "price"]) {
    if (entry[key] && typeof entry[key] === "object" && !Array.isArray(entry[key])) {
      return entry[key];
    }
  }
  return null;
}

function rateFromPrice(price) {
  const input = [price.input, price.inputPer1M].find(nonNegative);
  if (input === undefined) return null;
  const output = [price.output, price.outputPer1M].find(nonNegative) ?? input;
  const cacheRead = [price.cache_read, price.cacheReadPer1M].find(nonNegative) ?? input;
  const cacheWrite = [price.cache_write, price.cacheWrite5mPer1M, price.cache_write_5m].find(nonNegative) ?? input;
  const cacheWrite1h = [price.cache_write_1h, price.cacheWrite1hPer1M].find(nonNegative) ?? cacheWrite;
  return {
    inputPer1M: input,
    outputPer1M: output,
    cacheReadPer1M: cacheRead,
    cacheWrite5mPer1M: cacheWrite,
    cacheWrite1hPer1M: cacheWrite1h,
  };
}

function providerPriority(provider) {
  const name = String(provider ?? "").trim().toLowerCase();
  if (OFFICIAL_PROVIDERS.has(name)) return 0;
  if (name === "openrouter") return 1;
  return 2;
}

function modelFiles(dirs) {
  const directory = path.join(dirs.magpieCacheDir, "models");
  try {
    return fs
      .readdirSync(directory)
      .filter((file) => file.endsWith(".json"))
      .sort()
      .map((file) => path.join(directory, file));
  } catch {
    return [];
  }
}

function putBest(index, key, rate, rank) {
  const existing = index.get(key);
  if (!existing || rank < existing.rank) index.set(key, { rate, rank });
}

function addEntry(index, modelId, provider, entry, tier) {
  const rawName = String(modelId ?? "").trim().toLowerCase();
  const name = normalizeModelName(modelId);
  if (!rawName && !name) return;
  const price = priceOf(entry);
  if (!price) return;
  const rate = rateFromPrice(price);
  if (!rate || rateTotal(rate) === 0) return;
  const rank = tier * 10 + providerPriority(provider);

  if (name) putBest(index.byModel, name, rate, rank);

  const providerKey = String(provider ?? "").trim().toLowerCase();
  if (!providerKey) return;
  let providerIndex = index.byProvider.get(providerKey);
  if (!providerIndex) {
    providerIndex = new Map();
    index.byProvider.set(providerKey, providerIndex);
  }
  if (rawName) putBest(providerIndex, rawName, rate, rank);
  if (name && name !== rawName) putBest(providerIndex, name, rate, rank);
}

function addProviderCatalog(index, parsed, tier) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
  for (const [provider, entry] of Object.entries(parsed)) {
    const models = entry?.models;
    if (!models || typeof models !== "object" || Array.isArray(models)) continue;
    for (const [modelId, model] of Object.entries(models)) addEntry(index, modelId, provider, model, tier);
  }
}

function buildIndex(dirs) {
  const index = { byModel: new Map(), byProvider: new Map() };

  for (const file of modelFiles(dirs)) {
    const parsed = readJson(file);
    const models = Array.isArray(parsed?.models) ? parsed.models : [];
    const fallbackProvider = path.basename(file, ".json");
    for (const model of models) {
      addEntry(index, model?.ID ?? model?.id, model?.Provider || fallbackProvider, model, 0);
    }
  }

  addProviderCatalog(index, readJson(path.join(dirs.magpieCacheDir, "models.json")), 1);

  const labs = readJson(path.join(dirs.magpieCacheDir, "labs.json"));
  if (labs && typeof labs === "object" && !Array.isArray(labs)) {
    for (const [key, entry] of Object.entries(labs)) {
      const provider = key.split("/")[0];
      addEntry(index, entry?.id ?? key, provider, entry, 2);
    }
  }

  addProviderCatalog(index, readJson(path.join(dirs.opencodeCacheDir, "models.json")), 3);

  const fx = readJson(path.join(dirs.magpieCacheDir, "fxrate.json"));
  return { index, fxRate: positive(fx?.rate) ? fx.rate : null };
}

function lookupGlobal(index, model) {
  const name = normalizeModelName(model);
  if (!name) return null;
  return index.byModel.get(name)?.rate || longestPrefixRate(index.byModel, name);
}

function lookupProvider(index, provider, model) {
  const providerKey = String(provider ?? "").trim().toLowerCase();
  if (!providerKey) return null;
  const providerIndex = index.byProvider.get(providerKey);
  if (!providerIndex) return null;
  const rawName = String(model ?? "").trim().toLowerCase();
  if (rawName) {
    const direct = providerIndex.get(rawName);
    if (direct) return direct.rate;
  }
  const name = normalizeModelName(model);
  if (name) {
    const normalized = providerIndex.get(name);
    if (normalized) return normalized.rate;
  }
  return null;
}

function lookupRate(index, row) {
  if (!row || typeof row !== "object") return lookupGlobal(index, row);
  return (
    lookupProvider(index, row.provider, row.servedModel) ||
    lookupProvider(index, row.provider, row.model) ||
    lookupGlobal(index, row.servedModel) ||
    lookupGlobal(index, row.model)
  );
}

function fileSignature(file) {
  try {
    const stat = fs.statSync(file);
    return `${file}|${stat.mtimeMs}|${stat.size}`;
  } catch {
    return `${file}|missing`;
  }
}

function catalogSignature(dirs) {
  const parts = modelFiles(dirs).map(fileSignature);
  for (const file of [
    path.join(dirs.magpieCacheDir, "models.json"),
    path.join(dirs.magpieCacheDir, "labs.json"),
    path.join(dirs.magpieCacheDir, "fxrate.json"),
    path.join(dirs.opencodeCacheDir, "models.json"),
  ]) {
    parts.push(fileSignature(file));
  }
  return parts.join("\n");
}

export function createCatalogLoader(options = {}) {
  const dirs = {
    magpieCacheDir: resolveMagpieCacheDir(options),
    opencodeCacheDir: resolveOpencodeCacheDir(options),
  };
  let state = null;

  function current() {
    const signature = catalogSignature(dirs);
    if (state && state.signature === signature) return state;
    state = { signature, ...buildIndex(dirs) };
    return state;
  }

  return {
    dirs,
    rate(model, row) {
      const { index } = current();
      return row && typeof row === "object" ? lookupRate(index, row) : lookupGlobal(index, model);
    },
    rateFor(row) {
      return lookupRate(current().index, row);
    },
    fx() {
      const rate = current().fxRate;
      return rate === null
        ? { rate: FALLBACK_USD_CNY, source: "fallback" }
        : { rate, source: "magpie-fxrate" };
    },
    snapshot() {
      const state = current();
      return {
        dirs,
        rate(model, row) {
          return row && typeof row === "object" ? lookupRate(state.index, row) : lookupGlobal(state.index, model);
        },
        rateFor(row) {
          return lookupRate(state.index, row);
        },
        fx() {
          return state.fxRate === null
            ? { rate: FALLBACK_USD_CNY, source: "fallback" }
            : { rate: state.fxRate, source: "magpie-fxrate" };
        },
      };
    },
  };
}

let sharedLoader = null;
let sharedLoaderKey = "";

export function defaultCatalogLoader() {
  const key = `${resolveMagpieCacheDir()}|${resolveOpencodeCacheDir()}`;
  if (!sharedLoader || sharedLoaderKey !== key) {
    sharedLoader = createCatalogLoader();
    sharedLoaderKey = key;
  }
  return sharedLoader;
}

export function resolveUsdCny(explicitUsdCny, fx) {
  if (positive(explicitUsdCny)) return { rate: explicitUsdCny, source: "option" };
  if (fx?.source === "magpie-fxrate" && positive(fx.rate)) {
    return { rate: fx.rate, source: "magpie-fxrate" };
  }
  return { rate: FALLBACK_USD_CNY, source: "fallback" };
}
